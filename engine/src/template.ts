/**
 * `.sgt` templates — create one from a selection, instantiate one into a
 * document (Doc 01 §6, "our .mogrt-equivalent: lock a design, expose
 * text/colors/media slots").
 *
 * The format itself (types, JSON Schema, validator) lives in
 * `formats/src/template.ts`; this module is the two operations, and both are
 * pure: `createTemplate` reads a document and returns a template, and
 * `applyTemplate` mutates the transactional DRAFT `applyEdits` already made,
 * so the whole instantiation is one op, one undo entry, one validation pass.
 *
 * ## The id-remapping rule
 *
 * A template instantiated twice must not collide with itself. Every
 * template-local id (`tt_`/`tc_`/`tfx_`/`tan_`/`ttr_`) is therefore mapped to a
 * FRESHLY MINTED document id at instantiation, through one `Map` per kind
 * built before anything is written; every reference — a track's clip list, a
 * clip's `track` and `fx`, an animation's `effect`, a transition's `track` and
 * `fromClip` — is then rewritten through those maps rather than copied. No
 * template id ever reaches the document, which is also why the two namespaces
 * are deliberately different prefixes: a leak is a validation error, not a
 * subtle cross-instance link.
 *
 * This is exactly why instantiation is ONE op rather than a batch of
 * `add_clip`/`add_effect`/`set_animation`: an op batch cannot reference an id
 * a previous op in the same batch minted (see `planCutRemoval` in the desktop
 * app for the same constraint), and an animation must name the effect that was
 * created for its own instance, not the one from a previous instantiation.
 */

import {
  activeSequence,
  add,
  BOOLEAN_SLOT_VALUES,
  cmp,
  isControlEffect,
  lte,
  mul,
  newAnimationId,
  newClipId,
  newEffectId,
  newMediaId,
  newSlotId,
  newTemplateAnimationId,
  newTemplateClipId,
  newTemplateEffectId,
  newTemplateId,
  newTemplateTrackId,
  newTemplateTransitionId,
  newTrackId,
  newTransitionId,
  sub,
  toSeconds,
  validateTemplate,
  ZERO,
  type Clip,
  type MediaKind,
  type RationalTime,
  sequenceOfClip,
  sequenceOrActive,
  type SangamDocument,
  type Sequence,
  type SangamTemplate,
  type SlotTarget,
  type TemplateAnimation,
  type TemplateClip,
  type TemplateEffect,
  type TemplateParamLink,
  type TemplateSlot,
  type TemplateTrack,
  type TemplateTransition,
  type Track,
  type ValidationIssue,
} from '@sangam/formats';

/** Machine-readable failure, mirroring the shape edit ops throw. */
export class TemplateError extends Error {
  issues: ValidationIssue[];
  constructor(issues: ValidationIssue[]) {
    super(issues.map((i) => i.message).join('; '));
    this.name = 'TemplateError';
    this.issues = issues;
  }
}

function fail(code: string, path: string, message: string): never {
  throw new TemplateError([{ code, path, message }]);
}

/** Effect params that hold a colour, by effect type — the colour-slot sources. */
const COLOR_PARAMS: Record<string, readonly string[]> = {
  'text.basic': ['color', 'borderColor'],
  'text.animator': ['fillColor'],
  'shape.basic': ['fillColor', 'strokeColor'],
  'key.ultra': ['keyColor'],
};

const VIRTUAL_KINDS = new Set<MediaKind>(['text', 'shape', 'adjustment']);

function slugify(text: string, fallback: string): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  return /^[a-z0-9]/.test(slug) ? slug : fallback;
}

function uniqueKey(base: string, taken: Set<string>): string {
  if (!taken.has(base)) {
    taken.add(base);
    return base;
  }
  for (let n = 2; ; n++) {
    const candidate = `${base}_${n}`;
    if (!taken.has(candidate)) {
      taken.add(candidate);
      return candidate;
    }
  }
}

/* ------------------------------------------------------------------------ */
/* Create                                                                   */
/* ------------------------------------------------------------------------ */

export interface CreateTemplateOptions {
  /** The selection: document clip ids that become the design. */
  clips: string[];
  name: string;
  description?: string;
  /** Expose every `text.basic` layer's copy as a text slot. Default true. */
  textSlots?: boolean;
  /**
   * Expose the palette: one colour slot per DISTINCT colour value found across
   * the design's colour params, so re-branding a template is one value rather
   * than one per layer. Default true.
   */
  colorSlots?: boolean;
  /**
   * Expose every CONTROL effect in the design as a slot — what turns a `.sgt`
   * from a locked look into a PARAMETRIC one. Default true.
   */
  controlSlots?: boolean;
}

export interface CreateTemplateResult {
  template: SangamTemplate;
  /** Things the caller should know that are not errors — see the doc. */
  warnings: string[];
}

/**
 * The sequence a selection of clips belongs to. Every clip must be in the same
 * one: a "design" spread across two timelines has no single frame size, no
 * single lane order and no meaningful rebase.
 */
function sequenceOfSelection(doc: SangamDocument, clipIds: readonly string[]): Sequence {
  const seqs = new Set<string>();
  for (const id of clipIds) {
    const clip = doc.clips[id];
    if (!clip) continue;
    const owner = sequenceOfClip(doc, clip);
    if (owner) seqs.add(owner.id);
  }
  if (seqs.size > 1) {
    fail(
      'template.cross_sequence',
      '/clips',
      `a template must come from ONE sequence; this selection spans ${[...seqs].join(', ')}`,
    );
  }
  const only = [...seqs][0];
  return only !== undefined ? doc.sequences[only]! : activeSequence(doc);
}

/**
 * Build a `.sgt` from a selection of clips.
 *
 * Times are rebased so the earliest selected clip sits at 0; lanes are the
 * tracks the selection touches, in document order; effects, animations and
 * transitions that belong entirely to the selection come along. Media does
 * NOT: every clip over real footage becomes a media slot, because a template
 * is a design, not an archive.
 */
export function createTemplate(doc: SangamDocument, opts: CreateTemplateOptions): CreateTemplateResult {
  // A template is cut from ONE timeline: its lanes, its frame size, its
  // captions warning. Which one comes from the clips being templated, so a
  // selection made in the Short cannot silently be measured against the master.
  const seq = sequenceOfSelection(doc, opts.clips);
  const warnings: string[] = [];
  const ids = [...new Set(opts.clips)];
  if (ids.length === 0) {
    fail('template.empty_selection', '/clips', 'a template needs at least one clip');
  }
  const selected: Clip[] = [];
  for (const id of ids) {
    const clip = doc.clips[id];
    if (!clip) fail('ref.missing_clip', `/clips/${id}`, `clip ${id} does not exist`);
    selected.push(clip);
  }
  if (opts.name.trim().length === 0) {
    fail('template.no_name', '/name', 'a template needs a name');
  }

  // Rebase: the earliest clip in the design starts at 0.
  let origin = selected[0]!.start;
  for (const clip of selected) if (cmp(clip.start, origin) < 0) origin = clip.start;

  // Lanes, in document order, restricted to the tracks the selection touches.
  const trackIdMap = new Map<string, string>();
  const tracks: TemplateTrack[] = [];
  let videoLanes = 0;
  let audioLanes = 0;
  for (const track of seq.tracks) {
    if (!selected.some((c) => c.track === track.id)) continue;
    const id = newTemplateTrackId();
    trackIdMap.set(track.id, id);
    const name = track.kind === 'video' ? `V${++videoLanes}` : `A${++audioLanes}`;
    tracks.push({ id, kind: track.kind, name, clips: [] });
  }

  const slots: TemplateSlot[] = [];
  const takenKeys = new Set<string>();

  // One media slot per distinct source media. Grouping by media (not by clip)
  // is what makes a two-shot template ask for two files, not four.
  const mediaSlotByMediaId = new Map<string, TemplateSlot>();
  for (const clip of selected) {
    const media = doc.media[clip.media];
    if (!media) fail('ref.missing_media', `/clips/${clip.id}`, `clip ${clip.id} has no media`);
    if (VIRTUAL_KINDS.has(media.kind)) continue;
    if (mediaSlotByMediaId.has(media.id)) continue;
    const base = media.path.split(/[\\/]/).pop() ?? 'media';
    const slot: TemplateSlot = {
      id: newSlotId(),
      key: uniqueKey(slugify(base.replace(/\.[^.]+$/, ''), 'media'), takenKeys),
      label: base,
      kind: 'media',
      clips: [],
      mediaKinds: [media.kind],
    };
    mediaSlotByMediaId.set(media.id, slot);
    slots.push(slot);
  }

  // Effects and animations. Copy first (so ids exist), derive slots after.
  const effectIdMap = new Map<string, string>();
  const effects: Record<string, TemplateEffect> = {};
  for (const clip of selected) {
    for (const fxId of clip.fx) {
      const effect = doc.effects[fxId];
      if (!effect) {
        fail('ref.missing_effect', `/clips/${clip.id}`, `clip ${clip.id} references missing effect ${fxId}`);
      }
      const id = newTemplateEffectId();
      effectIdMap.set(fxId, id);
      effects[id] = { id, type: effect.type, params: { ...effect.params } };
    }
  }

  // The rig travels with the design — REMAPPED, in a second pass, because a
  // link may point at a control on another clip in the same selection whose
  // template id did not exist yet on the first. A link whose control was left
  // out of the selection is dropped and named: the driven param keeps its own
  // stored value, so the design still renders, and silently shipping a
  // half-rig is exactly the "report what you cannot do" failure.
  const droppedLinks: string[] = [];
  for (const clip of selected) {
    for (const fxId of clip.fx) {
      const source = doc.effects[fxId]!;
      const links = (source.links ?? [])
        .map((link) => {
          const mapped = effectIdMap.get(link.effect);
          if (mapped === undefined) {
            droppedLinks.push(`${source.type}.${link.param}`);
            return undefined;
          }
          return {
            param: link.param,
            effect: mapped as `tfx_${string}`,
            ...(link.source !== undefined ? { source: link.source } : {}),
            ...(link.scale !== undefined ? { scale: link.scale } : {}),
            ...(link.offset !== undefined ? { offset: link.offset } : {}),
          };
        })
        .filter((l): l is TemplateParamLink => l !== undefined);
      if (links.length > 0) effects[effectIdMap.get(fxId)!]!.links = links;
    }
  }
  if (droppedLinks.length > 0) {
    warnings.push(
      `${droppedLinks.length} control link(s) dropped — the control effect is not on a selected clip ` +
        `(${[...new Set(droppedLinks)].join(', ')}). Those params keep their own stored value.`,
    );
  }

  const clips: Record<string, TemplateClip> = {};
  const clipIdMap = new Map<string, string>();
  for (const clip of selected) {
    const media = doc.media[clip.media]!;
    const id = newTemplateClipId();
    clipIdMap.set(clip.id, id);
    const virtual = VIRTUAL_KINDS.has(media.kind);
    const slot = mediaSlotByMediaId.get(media.id);
    if (!virtual && slot) slot.clips!.push(id);
    clips[id] = {
      id,
      track: trackIdMap.get(clip.track) as `tt_${string}`,
      source: virtual
        ? { virtual: media.kind as 'text' | 'shape' | 'adjustment' }
        : { slot: slot!.id },
      in: virtual ? ZERO : clip.in,
      dur: clip.dur,
      start: sub(clip.start, origin),
      fx: clip.fx.map((fxId) => effectIdMap.get(fxId) as `tfx_${string}`),
      ...(clip.crop !== undefined ? { crop: structuredClone(clip.crop) } : {}),
      ...(clip.blend !== undefined ? { blend: clip.blend } : {}),
      ...(clip.mask !== undefined ? { mask: structuredClone(clip.mask) } : {}),
      speed: clip.speed,
      volume: clip.volume,
    };
    const lane = tracks.find((t) => t.id === clips[id]!.track)!;
    lane.clips.push(id);
  }
  for (const lane of tracks) {
    lane.clips.sort((a, b) => cmp(clips[a]!.start, clips[b]!.start));
  }

  const animations: Record<string, TemplateAnimation> = {};
  for (const anim of Object.values(doc.animations ?? {})) {
    const effect = effectIdMap.get(anim.effect);
    if (effect === undefined) continue;
    const id = newTemplateAnimationId();
    animations[id] = {
      id,
      effect: effect as `tfx_${string}`,
      param: anim.param,
      keyframes: structuredClone(anim.keyframes),
    };
  }

  // A transition only travels when BOTH sides of its cut are in the selection —
  // half a dissolve is not a design, it is a dangling reference.
  const transitions: Record<string, TemplateTransition> = {};
  let droppedTransitions = 0;
  for (const tr of Object.values(doc.transitions ?? {})) {
    const from = doc.clips[tr.fromClip];
    const track = seq.tracks.find((t) => t.id === tr.track);
    if (!from || !track) continue;
    const sorted = track.clips
      .map((cid) => doc.clips[cid])
      .filter((c): c is Clip => c !== undefined)
      .sort((a, b) => cmp(a.start, b.start));
    const next = sorted[sorted.findIndex((c) => c.id === from.id) + 1];
    if (!clipIdMap.has(tr.fromClip) || next === undefined || !clipIdMap.has(next.id)) {
      if (clipIdMap.has(tr.fromClip)) droppedTransitions++;
      continue;
    }
    const id = newTemplateTransitionId();
    transitions[id] = {
      id,
      track: trackIdMap.get(tr.track) as `tt_${string}`,
      fromClip: clipIdMap.get(tr.fromClip) as `tc_${string}`,
      kind: tr.kind,
      dur: tr.dur,
    };
  }
  if (droppedTransitions > 0) {
    warnings.push(
      `${droppedTransitions} transition(s) dropped: the clip on the other side of the cut is not in the selection`,
    );
  }

  // Text slots: one per text.basic layer, defaulting to the design's own copy.
  if (opts.textSlots !== false) {
    for (const effect of Object.values(effects)) {
      if (effect.type !== 'text.basic') continue;
      const text = typeof effect.params['text'] === 'string' ? effect.params['text'] : '';
      slots.push({
        id: newSlotId(),
        key: uniqueKey(slugify(text, 'text'), takenKeys),
        label: text.length > 24 ? `${text.slice(0, 24)}…` : text || 'Text',
        kind: 'text',
        default: text,
        targets: [{ effect: effect.id, param: 'text' }],
      });
    }
  }

  // Colour slots: grouped by VALUE, so one slot re-brands every layer using it.
  if (opts.colorSlots !== false) {
    const byValue = new Map<string, SlotTarget[]>();
    for (const effect of Object.values(effects)) {
      for (const param of COLOR_PARAMS[effect.type] ?? []) {
        const value = effect.params[param];
        if (typeof value !== 'string' || value.length === 0) continue;
        const list = byValue.get(value) ?? [];
        list.push({ effect: effect.id, param });
        byValue.set(value, list);
      }
    }
    let n = 0;
    for (const [value, targets] of byValue) {
      n++;
      slots.push({
        id: newSlotId(),
        key: uniqueKey(`color${n}`, takenKeys),
        label: `Colour ${n} (${value})`,
        kind: 'color',
        default: value,
        targets,
      });
    }
  }

  /*
   * CONTROL SLOTS — what makes a template PARAMETRIC.
   *
   * Text and colour slots swap the design's content. A control slot exposes
   * the design's BEHAVIOUR: one "Speed" number driving three animations, one
   * brand swatch driving five layers, one checkbox turning a look on. The
   * designer already did the wiring with `set_param_link`; all this does is
   * carry the knob out to the panel, which is the entire point of putting a
   * control on a layer in the first place.
   *
   * Every exposed slot writes the control's OWN value param, never the driven
   * params — so a template with one control and eight links asks for one
   * value, and the eight follow at render time.
   */
  if (opts.controlSlots !== false) {
    for (const effect of Object.values(effects)) {
      if (!isControlEffect(effect.type)) continue;
      const label = typeof effect.params['label'] === 'string' ? effect.params['label'].trim() : '';
      const base = slugify(label, 'control');
      const named = label !== '' ? label : effect.type.replace('control.', '');
      const expose = (
        param: string,
        kind: 'number' | 'color' | 'boolean',
        suffix: string,
      ): void => {
        const raw = effect.params[param];
        if (typeof raw !== (kind === 'number' ? 'number' : 'string')) return;
        const value = raw as string | number;
        slots.push({
          id: newSlotId(),
          key: uniqueKey(suffix === '' ? base : `${base}_${suffix}`, takenKeys),
          label: suffix === '' ? named : `${named} ${suffix.toUpperCase()}`,
          kind,
          default: value,
          targets: [{ effect: effect.id, param }],
        });
      };
      switch (effect.type) {
        case 'control.number':
          expose('value', 'number', '');
          break;
        case 'control.color':
          expose('value', 'color', '');
          break;
        case 'control.checkbox':
          expose('value', 'boolean', '');
          break;
        case 'control.point':
          // Two slots, because a panel has no 2-up field and a template that
          // asked for "80,120" as a string would be parsing coordinates.
          expose('x', 'number', 'x');
          expose('y', 'number', 'y');
          break;
      }
    }
  }

  let dur: RationalTime = ZERO;
  for (const clip of Object.values(clips)) {
    const end = add(clip.start, clip.dur);
    if (cmp(dur, end) < 0) dur = end;
  }

  const template: SangamTemplate = {
    version: 1,
    kind: 'sangam.template',
    id: newTemplateId(),
    name: opts.name,
    ...(opts.description !== undefined ? { description: opts.description } : {}),
    design: {
      width: seq.settings.width,
      height: seq.settings.height,
      fps: seq.settings.fps,
    },
    dur,
    tracks,
    clips,
    effects,
    ...(Object.keys(animations).length > 0 ? { animations } : {}),
    ...(Object.keys(transitions).length > 0 ? { transitions } : {}),
    slots,
  };

  const validation = validateTemplate(template);
  if (!validation.ok) throw new TemplateError(validation.issues);

  if (seq.captionTracks.length > 0) {
    warnings.push(
      'caption tracks are not part of a template: they belong to a sequence, not to a design fragment',
    );
  }
  if (Object.keys(doc.markers ?? {}).length > 0) {
    warnings.push('sequence markers are not part of a template');
  }

  return { template, warnings };
}

/* ------------------------------------------------------------------------ */
/* Instantiate                                                              */
/* ------------------------------------------------------------------------ */

export interface InstantiateTemplateRequest {
  template: SangamTemplate;
  /** Which timeline the new lanes land in (id or name); default: the active one. */
  sequence?: string;
  /** Timeline time the template's zero lands at. */
  at: RationalTime;
  /**
   * Slot key → value. Text/colour slots take a string, number slots a number,
   * media slots a document media id. A slot with a default may be omitted.
   */
  values?: Record<string, string | number>;
  /**
   * Template track id → an EXISTING document track. Lanes left unmapped get a
   * new track each, which is the safe default: a lower third dropped onto a
   * busy V1 would otherwise be an overlap error.
   */
  tracks?: Record<string, string>;
}

/** What an instantiation produced, in the shape an OpResult wants. */
export interface TemplateApplyResult {
  created: string[];
  warnings: string[];
}

/** The document's singleton virtual media for a source-less layer kind. */
function ensureVirtualMedia(
  doc: SangamDocument,
  kind: 'adjustment' | 'text' | 'shape' | 'solid',
  created: string[],
): string {
  const existing = Object.values(doc.media).find((m) => m.kind === kind)?.id;
  if (existing !== undefined) return existing;
  const id = newMediaId();
  doc.media[id] = {
    id,
    path: kind,
    kind,
    dur: { num: 86400, den: 1 },
    hasAudio: false,
  };
  created.push(id);
  return id;
}

function addTrack(
  doc: SangamDocument,
  seq: Sequence,
  kind: 'video' | 'audio',
  created: string[],
): Track {
  const id = newTrackId();
  const count = seq.tracks.filter((t) => t.kind === kind).length + 1;
  const track: Track = {
    id,
    kind,
    name: kind === 'video' ? `V${count}` : `A${count}`,
    clips: [],
    muted: false,
    locked: false,
  };
  if (kind === 'video') {
    const firstAudio = seq.tracks.findIndex((t) => t.kind === 'audio');
    if (firstAudio === -1) seq.tracks.push(track);
    else seq.tracks.splice(firstAudio, 0, track);
  } else {
    seq.tracks.push(track);
  }
  created.push(id);
  return track;
}

/**
 * Instantiate a template into `doc` (a transactional draft) at `req.at`.
 *
 * Mutates the draft and returns the ids it created plus honest warnings.
 * Throws `TemplateError` with machine-readable issues on anything it refuses.
 */
export function applyTemplate(doc: SangamDocument, req: InstantiateTemplateRequest): TemplateApplyResult {
  const target = sequenceOrActive(doc, req.sequence);
  const created: string[] = [];
  const warnings: string[] = [];
  const t = req.template;

  const validation = validateTemplate(t);
  if (!validation.ok) throw new TemplateError(validation.issues);
  if (req.at.num < 0 || req.at.den <= 0) {
    fail('template.bad_time', '/at', 'instantiation time must be a non-negative rational');
  }

  /* --- 1. Resolve slot values ------------------------------------------- */

  const slotByKey = new Map(t.slots.map((s) => [s.key, s]));
  for (const key of Object.keys(req.values ?? {})) {
    if (!slotByKey.has(key)) {
      fail(
        'template.unknown_slot',
        '/values',
        `template "${t.name}" has no slot "${key}" — its slots are ${
          t.slots.map((s) => s.key).join(', ') || '(none)'
        }`,
      );
    }
  }

  /** Slot id → resolved value. */
  const valueBySlot = new Map<string, string | number>();
  for (const slot of t.slots) {
    const supplied = req.values?.[slot.key];
    const value = supplied ?? slot.default;
    if (value === undefined) {
      fail(
        'template.missing_slot_value',
        `/slots/${slot.id}`,
        `slot "${slot.key}" (${slot.kind}: ${slot.label}) has no value and no default`,
      );
    }
    if (slot.kind === 'number' && typeof value !== 'number') {
      fail('template.bad_slot_value', `/slots/${slot.id}`, `slot "${slot.key}" needs a number`);
    }
    if (slot.kind !== 'number' && typeof value !== 'string') {
      fail('template.bad_slot_value', `/slots/${slot.id}`, `slot "${slot.key}" needs a string`);
    }
    if (slot.kind === 'boolean' && !(BOOLEAN_SLOT_VALUES as readonly unknown[]).includes(value)) {
      // A checkbox that accepted "yes" would write "yes" into a choice param
      // and render as if it were off, which is the silent-approximation
      // failure: refuse and say what the two values are.
      fail(
        'template.bad_slot_value',
        `/slots/${slot.id}`,
        `slot "${slot.key}" is a switch: it takes "on" or "off", not ${JSON.stringify(value)}`,
      );
    }
    if (slot.kind === 'media') {
      const media = doc.media[value as string];
      if (!media) {
        fail(
          'template.missing_media',
          `/slots/${slot.id}`,
          `slot "${slot.key}" was given media ${String(value)}, which is not in this project`,
        );
      }
      const allowed = slot.mediaKinds ?? [];
      if (allowed.length > 0 && !allowed.includes(media.kind)) {
        fail(
          'template.bad_media_kind',
          `/slots/${slot.id}`,
          `slot "${slot.key}" accepts ${allowed.join('/')} but media ${media.id} is ${media.kind}`,
        );
      }
    }
    valueBySlot.set(slot.id, value);
  }

  if (t.design.width !== target.settings.width || t.design.height !== target.settings.height) {
    warnings.push(
      `template was designed at ${t.design.width}x${t.design.height} but this sequence is ` +
        `${target.settings.width}x${target.settings.height}: pixel positions and font sizes are absolute and are NOT rescaled`,
    );
  }

  /* --- 2. Mint the id maps (nothing is written until every id exists) ---- */

  const trackMap = new Map<string, Track>();
  for (const lane of t.tracks) {
    const mapped = req.tracks?.[lane.id];
    if (mapped !== undefined) {
      const track = target.tracks.find((tr) => tr.id === mapped);
      if (!track) fail('ref.missing_track', `/tracks/${mapped}`, `track ${mapped} does not exist`);
      if (track.kind !== lane.kind) {
        fail(
          'template.track_kind_mismatch',
          `/tracks/${track.id}`,
          `template lane ${lane.name} is ${lane.kind} but ${track.id} is a ${track.kind} track`,
        );
      }
      if (track.locked) fail('track.locked', `/tracks/${track.id}`, `track ${track.id} is locked`);
      trackMap.set(lane.id, track);
    } else {
      trackMap.set(lane.id, addTrack(doc, target, lane.kind, created));
    }
  }

  const clipMap = new Map<string, `c_${string}`>();
  for (const id of Object.keys(t.clips)) clipMap.set(id, newClipId());
  const effectMap = new Map<string, `fx_${string}`>();
  for (const id of Object.keys(t.effects)) effectMap.set(id, newEffectId());

  /* --- 3. Effects, with slot values substituted -------------------------- */

  /** Effect id → param → value written by a slot. */
  const overrides = new Map<string, Record<string, string | number>>();
  for (const slot of t.slots) {
    if (slot.kind === 'media') continue;
    const value = valueBySlot.get(slot.id)!;
    for (const target of slot.targets ?? []) {
      const params = overrides.get(target.effect) ?? {};
      params[target.param] = value;
      overrides.set(target.effect, params);
    }
  }

  for (const effect of Object.values(t.effects)) {
    const id = effectMap.get(effect.id)!;
    doc.effects[id] = {
      id,
      type: effect.type,
      params: { ...effect.params, ...(overrides.get(effect.id) ?? {}) },
      // Links are remapped like every other reference. Instantiate a template
      // twice and each instance's rig drives its OWN layers — the whole reason
      // the two id namespaces are separate.
      ...((effect.links ?? []).length > 0
        ? {
            links: effect.links!.map((link) => ({
              param: link.param,
              effect: effectMap.get(link.effect)!,
              ...(link.source !== undefined ? { source: link.source } : {}),
              ...(link.scale !== undefined ? { scale: link.scale } : {}),
              ...(link.offset !== undefined ? { offset: link.offset } : {}),
            })),
          }
        : {}),
    };
    created.push(id);
  }

  /* --- 4. Clips ---------------------------------------------------------- */

  let clamped = 0;
  for (const lane of t.tracks) {
    const track = trackMap.get(lane.id)!;
    for (const templateClipId of lane.clips) {
      const tc = t.clips[templateClipId]!;
      const id = clipMap.get(tc.id)!;
      let mediaId: string;
      let inPoint = tc.in;
      let dur = tc.dur;

      if ('virtual' in tc.source) {
        // Every virtual layer kind (text / shape / solid / adjustment) is picture.
        if (track.kind !== 'video') {
          fail(
            'template.track_kind_mismatch',
            `/tracks/${track.id}`,
            `${tc.source.virtual} layers live on video tracks, not ${track.id}`,
          );
        }
        mediaId = ensureVirtualMedia(doc, tc.source.virtual, created);
      } else {
        mediaId = valueBySlot.get(tc.source.slot) as string;
        const media = doc.media[mediaId]!;
        if (track.kind !== (media.kind === 'audio' ? 'audio' : 'video')) {
          fail(
            'template.track_kind_mismatch',
            `/tracks/${track.id}`,
            `${media.kind} media cannot be edited onto ${track.kind} track ${track.id}`,
          );
        }
        if (media.kind !== 'image') {
          // A supplied file can be shorter than the design assumed. Clamping
          // with a warning beats refusing the whole instantiation over a clip
          // that is 200 ms short.
          const sourceEnd = add(inPoint, mul(dur, tc.speed));
          if (!lte(sourceEnd, media.dur)) {
            if (!lte(inPoint, media.dur)) inPoint = ZERO;
            const room = sub(media.dur, inPoint);
            dur = mul(room, { num: tc.speed.den, den: tc.speed.num });
            clamped++;
          }
        }
      }
      if (dur.num <= 0) {
        fail(
          'template.media_too_short',
          `/clips/${tc.id}`,
          `media supplied for clip ${tc.id} is too short to fill it`,
        );
      }

      const start = add(req.at, tc.start);
      const end = add(start, dur);
      for (const otherId of track.clips) {
        const other = doc.clips[otherId];
        if (!other) continue;
        const otherEnd = add(other.start, other.dur);
        if (cmp(start, otherEnd) < 0 && cmp(other.start, end) < 0) {
          fail(
            'template.overlap',
            `/tracks/${track.id}`,
            `instantiating "${t.name}" at ${toSeconds(req.at).toFixed(3)}s would overlap clip ` +
              `${other.id} on ${track.id} — move the playhead, or map lane ${lane.name} to an empty track`,
          );
        }
      }

      doc.clips[id] = {
        id,
        track: track.id,
        media: mediaId as `m_${string}`,
        in: inPoint,
        dur,
        start,
        fx: tc.fx.map((fxId) => effectMap.get(fxId)!),
        ...(tc.crop !== undefined ? { crop: structuredClone(tc.crop) } : {}),
        ...(tc.blend !== undefined ? { blend: tc.blend } : {}),
        ...(tc.mask !== undefined ? { mask: structuredClone(tc.mask) } : {}),
        speed: tc.speed,
        volume: tc.volume,
      };
      track.clips.push(id);
      created.push(id);
    }
    track.clips.sort((a, b) => {
      const ca = doc.clips[a];
      const cb = doc.clips[b];
      if (!ca || !cb) return 0;
      return cmp(ca.start, cb.start);
    });
  }
  if (clamped > 0) {
    warnings.push(`${clamped} clip(s) shortened: the media supplied is shorter than the design assumed`);
  }

  /* --- 5. Animations and transitions, rewritten through the maps --------- */

  for (const anim of Object.values(t.animations ?? {})) {
    doc.animations ??= {};
    const id = newAnimationId();
    doc.animations[id] = {
      id,
      effect: effectMap.get(anim.effect)!,
      param: anim.param,
      keyframes: structuredClone(anim.keyframes),
    };
    created.push(id);
  }

  for (const tr of Object.values(t.transitions ?? {})) {
    doc.transitions ??= {};
    const id = newTransitionId();
    doc.transitions[id] = {
      id,
      track: trackMap.get(tr.track)!.id,
      fromClip: clipMap.get(tr.fromClip)!,
      kind: tr.kind,
      dur: tr.dur,
    };
    created.push(id);
  }

  return { created, warnings };
}
