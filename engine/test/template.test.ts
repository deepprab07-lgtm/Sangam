/**
 * `.sgt` templates end to end: create one from a selection, instantiate it
 * through the real `applyEdits` path, and prove the id remapping — the whole
 * reason instantiation is one op.
 */

import { describe, expect, it } from 'vitest';
import {
  emptyDocument,
  rt,
  toSeconds,
  validateDocument,
  validateTemplate,
  type SangamDocument,
  type SangamTemplate,
  activeSequence,
} from '@sangam/formats';
import { applyEdits, type ApplyResult, type EditOp } from '../src/ops.js';
import { createTemplate, TemplateError } from '../src/template.js';

function baseDoc(): SangamDocument {
  const doc = emptyDocument('proj_t', 'T', { width: 1920, height: 1080, fps: rt(30, 1), sampleRate: 48000 });
  doc.media['m_a'] = { id: 'm_a', path: '/media/hero shot.mp4', kind: 'video', dur: rt(60, 1), hasAudio: true };
  doc.media['m_b'] = { id: 'm_b', path: '/media/b.mp4', kind: 'video', dur: rt(20, 1), hasAudio: false };
  doc.media['m_short'] = { id: 'm_short', path: '/media/short.mp4', kind: 'video', dur: rt(2, 1), hasAudio: false };
  return doc;
}

function mustApply(doc: SangamDocument, ops: EditOp[]): ApplyResult {
  const out = applyEdits(doc, ops);
  if (!out.ok) throw new Error(`apply failed: ${JSON.stringify(out.issues)}`);
  return out;
}

function failCode(doc: SangamDocument, ops: EditOp[]): string {
  const out = applyEdits(doc, ops);
  expect(out.ok).toBe(false);
  if (out.ok) throw new Error('expected failure');
  return out.issues[0]!.code;
}

/**
 * A "podcast lower third": a footage clip on V1 with a colour grade, a shape
 * card and an animated title on V2 — i.e. every ingredient a template has to
 * carry (real media, virtual layers, effects, animations).
 */
function designed(): { doc: SangamDocument; clips: string[]; v1: string; v2: string } {
  const r1 = mustApply(baseDoc(), [
    { op: 'add_track', kind: 'video' },
    { op: 'add_track', kind: 'video' },
  ]);
  const v1 = r1.results[0]!.created[0]!;
  const v2 = r1.results[1]!.created[0]!;

  const r2 = mustApply(r1.doc, [
    { op: 'add_clip', track: v1, media: 'm_a', start: rt(10, 1), in: rt(4, 1), dur: rt(5, 1) },
    {
      op: 'add_shape_clip',
      track: v2,
      start: rt(10, 1),
      shape: 'rectangle',
      dur: rt(5, 1),
      fillColor: '0xE5484D',
      strokeColor: '0xFFFFFF',
    },
    { op: 'add_text_clip', track: v2, start: rt(16, 1), text: 'Prabhdeep', dur: rt(4, 1), color: '0xE5484D' },
  ]);
  const footage = r2.results[0]!.created[0]!;
  const shape = r2.results[1]!.created.find((id) => id.startsWith('c_'))!;
  const shapeFx = r2.results[1]!.created.find((id) => id.startsWith('fx_'))!;
  const text = r2.results[2]!.created.find((id) => id.startsWith('c_'))!;
  const textFx = r2.results[2]!.created.find((id) => id.startsWith('fx_'))!;

  const r3 = mustApply(r2.doc, [
    { op: 'add_effect', clip: footage, type: 'color.basic', params: { saturation: 20, contrast: 10 } },
    {
      op: 'set_animation',
      effect: textFx,
      param: 'opacity',
      keyframes: [
        { t: rt(0, 1), value: 0, ease: 'ease_out' },
        { t: rt(1, 2), value: 100, ease: 'linear' },
      ],
    },
    {
      op: 'set_animation',
      effect: shapeFx,
      param: 'opacity',
      keyframes: [
        { t: rt(0, 1), value: 0, ease: 'linear' },
        { t: rt(1, 4), value: 100, ease: 'linear' },
      ],
    },
  ]);

  return { doc: r3.doc, clips: [footage, shape, text], v1, v2 };
}

describe('createTemplate', () => {
  it('rebases time so the design starts at zero, and keeps the internal offsets', () => {
    const { doc, clips } = designed();
    const { template } = createTemplate(doc, { clips, name: 'Podcast lower third' });
    const starts = Object.values(template.clips)
      .map((c) => toSeconds(c.start))
      .sort((a, b) => a - b);
    expect(starts).toEqual([0, 0, 6]); // 10, 10, 16 → 0, 0, 6
    expect(toSeconds(template.dur)).toBe(10);
    expect(validateTemplate(template).ok).toBe(true);
  });

  it('carries no media: real footage becomes a media slot, virtual layers do not', () => {
    const { doc, clips } = designed();
    const { template } = createTemplate(doc, { clips, name: 'T' });
    const mediaSlots = template.slots.filter((s) => s.kind === 'media');
    expect(mediaSlots).toHaveLength(1);
    expect(mediaSlots[0]!.key).toBe('hero_shot');
    expect(mediaSlots[0]!.mediaKinds).toEqual(['video']);
    expect(mediaSlots[0]!.default).toBeUndefined();
    // The .sgt text mentions no file path anywhere.
    expect(JSON.stringify(template)).not.toContain('/media/hero shot.mp4');

    const sources = Object.values(template.clips).map((c) => c.source);
    expect(sources).toContainEqual({ virtual: 'text' });
    expect(sources).toContainEqual({ virtual: 'shape' });
  });

  it('exposes the copy as a text slot defaulting to the design own words', () => {
    const { doc, clips } = designed();
    const { template } = createTemplate(doc, { clips, name: 'T' });
    const text = template.slots.find((s) => s.kind === 'text')!;
    expect(text.key).toBe('prabhdeep');
    expect(text.default).toBe('Prabhdeep');
    expect(text.targets).toHaveLength(1);
  });

  it('groups colour slots by VALUE so one slot re-brands every layer using it', () => {
    const { doc, clips } = designed();
    const { template } = createTemplate(doc, { clips, name: 'T' });
    const red = template.slots.find((s) => s.kind === 'color' && String(s.default) === '0xE5484D')!;
    // The shape fill AND the title colour are both 0xE5484D — one slot, two targets.
    expect(red.targets!.length).toBe(2);
    const params = red.targets!.map((t) => t.param).sort();
    expect(params).toEqual(['color', 'fillColor']);
  });

  it('can be asked for a design with no text or colour slots', () => {
    const { doc, clips } = designed();
    const { template } = createTemplate(doc, { clips, name: 'T', textSlots: false, colorSlots: false });
    expect(template.slots.every((s) => s.kind === 'media')).toBe(true);
  });

  it('carries the animations of the effects it copied, remapped to template ids', () => {
    const { doc, clips } = designed();
    const { template } = createTemplate(doc, { clips, name: 'T' });
    const anims = Object.values(template.animations ?? {});
    expect(anims).toHaveLength(2);
    for (const anim of anims) {
      expect(anim.effect.startsWith('tfx_')).toBe(true);
      expect(template.effects[anim.effect]).toBeDefined();
    }
  });

  it('refuses an empty selection and a clip that does not exist', () => {
    const { doc } = designed();
    expect(() => createTemplate(doc, { clips: [], name: 'T' })).toThrow(TemplateError);
    try {
      createTemplate(doc, { clips: ['c_nope'], name: 'T' });
      throw new Error('expected a throw');
    } catch (err) {
      expect((err as TemplateError).issues[0]!.code).toBe('ref.missing_clip');
    }
  });

  it('drops a transition whose other side is outside the selection', () => {
    const r1 = mustApply(baseDoc(), [{ op: 'add_track', kind: 'video' }]);
    const track = r1.results[0]!.created[0]!;
    const r2 = mustApply(r1.doc, [
      { op: 'add_clip', track, media: 'm_a', start: rt(0, 1), in: rt(2, 1), dur: rt(4, 1) },
      { op: 'add_clip', track, media: 'm_a', start: rt(4, 1), in: rt(20, 1), dur: rt(4, 1) },
    ]);
    const [a, b] = [r2.results[0]!.created[0]!, r2.results[1]!.created[0]!];
    const r3 = mustApply(r2.doc, [{ op: 'add_transition', fromClip: a, kind: 'crossfade', dur: rt(1, 1) }]);

    const both = createTemplate(r3.doc, { clips: [a, b], name: 'both' });
    expect(Object.keys(both.template.transitions ?? {})).toHaveLength(1);

    const half = createTemplate(r3.doc, { clips: [a], name: 'half' });
    expect(half.template.transitions).toBeUndefined();
    expect(half.warnings.join(' ')).toContain('other side of the cut');
  });
});

describe('instantiate_template', () => {
  function template(): { doc: SangamDocument; template: SangamTemplate } {
    const { doc, clips } = designed();
    return { doc, template: createTemplate(doc, { clips, name: 'Lower third' }).template };
  }

  /** A fresh, empty project — the marketplace case: someone else's document. */
  function emptyProject(): SangamDocument {
    const doc = emptyDocument('proj_o', 'Other', {
      width: 1920,
      height: 1080,
      fps: rt(30, 1),
      sampleRate: 48000,
    });
    doc.media['m_theirs'] = {
      id: 'm_theirs',
      path: '/other/clip.mp4',
      kind: 'video',
      dur: rt(30, 1),
      hasAudio: true,
    };
    return doc;
  }

  function slotValues(t: SangamTemplate, media: string): Record<string, string | number> {
    const key = t.slots.find((s) => s.kind === 'media')!.key;
    return { [key]: media };
  }

  it('lands the design at the requested time and validates', () => {
    const { template: t } = template();
    const out = mustApply(emptyProject(), [
      { op: 'instantiate_template', template: t, at: rt(5, 1), values: slotValues(t, 'm_theirs') },
    ]);
    expect(validateDocument(out.doc).ok).toBe(true);
    const starts = Object.values(out.doc.clips)
      .map((c) => toSeconds(c.start))
      .sort((a, b) => a - b);
    expect(starts).toEqual([5, 5, 11]);
    // Three lanes' worth of clips, three tracks created (none existed).
    expect(activeSequence(out.doc).tracks).toHaveLength(2);
  });

  it('REMAPS every id: two instantiations share nothing', () => {
    const { template: t } = template();
    const values = slotValues(t, 'm_theirs');
    const first = mustApply(emptyProject(), [
      { op: 'instantiate_template', template: t, at: rt(0, 1), values },
    ]);
    const second = mustApply(first.doc, [
      { op: 'instantiate_template', template: t, at: rt(20, 1), values },
    ]);

    const a = new Set(first.results[0]!.created);
    const b = new Set(second.results[0]!.created);
    expect([...a].some((id) => b.has(id))).toBe(false);
    expect(a.size).toBeGreaterThan(5);

    // Everything doubled, and the document is still consistent.
    expect(Object.keys(second.doc.clips)).toHaveLength(6);
    expect(Object.keys(second.doc.animations ?? {})).toHaveLength(4);
    expect(validateDocument(second.doc).ok).toBe(true);

    // The decisive check: each instance's animations drive ITS OWN effects,
    // on ITS OWN clips. A stale map would cross-link the two instances.
    for (const anim of Object.values(second.doc.animations ?? {})) {
      const carrier = Object.values(second.doc.clips).find((c) => (c.fx as string[]).includes(anim.effect));
      expect(carrier).toBeDefined();
      const sameInstance = a.has(anim.id) === a.has(carrier!.id);
      expect(sameInstance).toBe(true);
    }
  });

  it('never leaks a template-local id into the document', () => {
    const { template: t } = template();
    const out = mustApply(emptyProject(), [
      { op: 'instantiate_template', template: t, at: rt(0, 1), values: slotValues(t, 'm_theirs') },
    ]);
    const text = JSON.stringify(out.doc);
    for (const prefix of ['"tt_', '"tc_', '"tfx_', '"tan_', '"ttr_', '"sl_']) {
      expect(text).not.toContain(prefix);
    }
  });

  it('writes slot values into the effect params they target', () => {
    const { template: t } = template();
    const textKey = t.slots.find((s) => s.kind === 'text')!.key;
    const colorKey = t.slots.find((s) => s.kind === 'color' && s.default === '0xE5484D')!.key;
    const out = mustApply(emptyProject(), [
      {
        op: 'instantiate_template',
        template: t,
        at: rt(0, 1),
        values: { ...slotValues(t, 'm_theirs'), [textKey]: 'Sangam', [colorKey]: '0x00AAFF' },
      },
    ]);
    const effects = Object.values(out.doc.effects);
    expect(effects.find((e) => e.type === 'text.basic')!.params['text']).toBe('Sangam');
    expect(effects.find((e) => e.type === 'text.basic')!.params['color']).toBe('0x00AAFF');
    expect(effects.find((e) => e.type === 'shape.basic')!.params['fillColor']).toBe('0x00AAFF');
  });

  it('falls back to the designed defaults when a value is not supplied', () => {
    const { template: t } = template();
    const out = mustApply(emptyProject(), [
      { op: 'instantiate_template', template: t, at: rt(0, 1), values: slotValues(t, 'm_theirs') },
    ]);
    const text = Object.values(out.doc.effects).find((e) => e.type === 'text.basic')!;
    expect(text.params['text']).toBe('Prabhdeep');
  });

  it('refuses a media slot with no value, an unknown key and the wrong media kind', () => {
    const { template: t } = template();
    expect(failCode(emptyProject(), [{ op: 'instantiate_template', template: t, at: rt(0, 1) }])).toBe(
      'template.missing_slot_value',
    );
    expect(
      failCode(emptyProject(), [
        {
          op: 'instantiate_template',
          template: t,
          at: rt(0, 1),
          values: { ...slotValues(t, 'm_theirs'), nope: 'x' },
        },
      ]),
    ).toBe('template.unknown_slot');

    const doc = emptyProject();
    doc.media['m_song'] = { id: 'm_song', path: 's.wav', kind: 'audio', dur: rt(30, 1), hasAudio: true };
    expect(
      failCode(doc, [
        { op: 'instantiate_template', template: t, at: rt(0, 1), values: slotValues(t, 'm_song') },
      ]),
    ).toBe('template.bad_media_kind');

    expect(
      failCode(emptyProject(), [
        { op: 'instantiate_template', template: t, at: rt(0, 1), values: slotValues(t, 'm_nope') },
      ]),
    ).toBe('template.missing_media');
  });

  it('clamps a clip when the supplied media is shorter than the design assumed', () => {
    const { template: t } = template();
    const doc = emptyProject();
    doc.media['m_tiny'] = { id: 'm_tiny', path: 't.mp4', kind: 'video', dur: rt(2, 1), hasAudio: false };
    const out = mustApply(doc, [
      { op: 'instantiate_template', template: t, at: rt(0, 1), values: slotValues(t, 'm_tiny') },
    ]);
    const clip = Object.values(out.doc.clips).find((c) => c.media === 'm_tiny')!;
    expect(toSeconds(clip.dur)).toBe(2);
    expect(out.results[0]!.warnings.join(' ')).toContain('shorter than the design');
  });

  it('places lanes on existing tracks when asked, and refuses a kind mismatch', () => {
    const { template: t } = template();
    const doc = emptyProject();
    const r = mustApply(doc, [
      { op: 'add_track', kind: 'video' },
      { op: 'add_track', kind: 'audio' },
    ]);
    const video = r.results[0]!.created[0]!;
    const audio = r.results[1]!.created[0]!;
    const lane = t.tracks[0]!.id;

    const out = mustApply(r.doc, [
      {
        op: 'instantiate_template',
        template: t,
        at: rt(0, 1),
        values: slotValues(t, 'm_theirs'),
        tracks: { [lane]: video },
      },
    ]);
    // Lane 1 reused the existing V1; the second lane still got a new track.
    expect(activeSequence(out.doc).tracks.filter((x) => x.kind === 'video')).toHaveLength(2);
    expect(activeSequence(out.doc).tracks.find((x) => x.id === video)!.clips.length).toBe(1);

    expect(
      failCode(r.doc, [
        {
          op: 'instantiate_template',
          template: t,
          at: rt(0, 1),
          values: slotValues(t, 'm_theirs'),
          tracks: { [lane]: audio },
        },
      ]),
    ).toBe('template.track_kind_mismatch');
  });

  it('refuses to land on top of an existing clip, naming the way out', () => {
    const { template: t } = template();
    const r = mustApply(emptyProject(), [{ op: 'add_track', kind: 'video' }]);
    const track = r.results[0]!.created[0]!;
    const r2 = mustApply(r.doc, [
      { op: 'add_clip', track, media: 'm_theirs', start: rt(0, 1), in: rt(0, 1), dur: rt(10, 1) },
    ]);
    const out = applyEdits(r2.doc, [
      {
        op: 'instantiate_template',
        template: t,
        at: rt(2, 1),
        values: slotValues(t, 'm_theirs'),
        tracks: { [t.tracks[0]!.id]: track },
      },
    ]);
    expect(out.ok).toBe(false);
    if (out.ok) throw new Error('unreachable');
    expect(out.issues[0]!.code).toBe('template.overlap');
    expect(out.issues[0]!.message).toContain('empty track');
  });

  it('refuses a locked target track', () => {
    const { template: t } = template();
    const r = mustApply(emptyProject(), [{ op: 'add_track', kind: 'video' }]);
    const track = r.results[0]!.created[0]!;
    const r2 = mustApply(r.doc, [{ op: 'set_track_props', track, locked: true }]);
    expect(
      failCode(r2.doc, [
        {
          op: 'instantiate_template',
          template: t,
          at: rt(0, 1),
          values: slotValues(t, 'm_theirs'),
          tracks: { [t.tracks[0]!.id]: track },
        },
      ]),
    ).toBe('track.locked');
  });

  it('warns when the sequence size differs from the design (nothing is rescaled)', () => {
    const { template: t } = template();
    const doc = emptyProject();
    activeSequence(doc).settings.width = 1080;
    activeSequence(doc).settings.height = 1920;
    const out = mustApply(doc, [
      { op: 'instantiate_template', template: t, at: rt(0, 1), values: slotValues(t, 'm_theirs') },
    ]);
    expect(out.results[0]!.warnings.join(' ')).toContain('NOT rescaled');
  });

  it('rejects a structurally broken template with the format validator issues', () => {
    const { template: t } = template();
    const broken = structuredClone(t);
    broken.tracks[0]!.clips = ['tc_zzzz'];
    const out = applyEdits(emptyProject(), [
      { op: 'instantiate_template', template: broken, at: rt(0, 1), values: slotValues(t, 'm_theirs') },
    ]);
    expect(out.ok).toBe(false);
    if (out.ok) throw new Error('unreachable');
    expect(out.issues.some((i) => i.code.startsWith('template.'))).toBe(true);
  });

  it('is a full round trip: create → serialize → parse → instantiate', () => {
    const { doc, clips } = designed();
    const { template: t } = createTemplate(doc, { clips, name: 'Round trip' });
    const reparsed = JSON.parse(JSON.stringify(t)) as SangamTemplate;
    const out = mustApply(emptyProject(), [
      { op: 'instantiate_template', template: reparsed, at: rt(1, 2), values: slotValues(t, 'm_theirs') },
    ]);
    expect(validateDocument(out.doc).ok).toBe(true);
    expect(Object.keys(out.doc.clips)).toHaveLength(3);
  });
});
