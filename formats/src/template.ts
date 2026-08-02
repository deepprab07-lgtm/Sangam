/**
 * The `.sgt` template format, version 1 — Sangam's .mogrt equivalent
 * (Doc 01 §6: "lock a design, expose text/colors/media slots; the seed of a
 * community marketplace").
 *
 * A template is a FRAGMENT of a document — some clips, their effects, their
 * animations, the transitions between them — with declared SLOTS: named holes
 * an instantiator fills with text, colours, numbers and media.
 *
 * It obeys the same non-negotiables as `.sangam` (Doc 02 §4):
 *
 *  - **Stable immutable ids everywhere.** Template-local ids live in their own
 *    namespace (`tt_` track, `tc_` clip, `tfx_` effect, `tan_` animation,
 *    `ttr_` transition, `sl_` slot) so a template id can never be mistaken for
 *    a document id — which matters, because instantiation REMAPS every one of
 *    them to a freshly minted document id. Nothing is addressed by index.
 *  - **Rational time only.** Clip times are template-relative: the earliest
 *    clip in the design starts at 0, and instantiation adds the requested
 *    timeline offset. Keyframe times stay clip-relative, exactly as in a
 *    document, so a template's motion survives being placed anywhere.
 *  - **Flat, shallow entity maps** keyed by id, with reference lists.
 *  - **Versioned and JSON-Schema validated**, with the same machine-readable
 *    `ValidationIssue` shape the document validator returns.
 *
 * One rule is specific to templates: **a template carries no media files.**
 * Every clip in it is either a source-less virtual layer (`text`, `shape`,
 * `adjustment` — the design itself) or a MEDIA SLOT the instantiator fills
 * with something from their own bin. That is what makes a `.sgt` a design
 * worth ~10 kB and shareable, rather than a project archive.
 */

import { Ajv2020 } from 'ajv/dist/2020.js';
import type { ErrorObject } from 'ajv';
import type { Keyframe } from './animate.js';
import type { RationalTime } from './time.js';
import { add, cmp, lte, toSeconds } from './time.js';
import { BLEND_MODES, TRANSITION_KINDS, isControlEffect, type BlendMode, type CropParams, type MaskParams, type MediaKind, type TrackKind, type TransitionKind } from './types.js';
import type { ValidationIssue, ValidationResult } from './validate.js';

export type TemplateId = `sgt_${string}`;
export type TemplateTrackId = `tt_${string}`;
export type TemplateClipId = `tc_${string}`;
export type TemplateEffectId = `tfx_${string}`;
export type TemplateAnimationId = `tan_${string}`;
export type TemplateTransitionId = `ttr_${string}`;
export type SlotId = `sl_${string}`;

/**
 * What a slot holds.
 *
 *  - `text`   — a string written into effect params (a title's copy).
 *  - `color`  — a "0xRRGGBB" string written into colour params. One slot can
 *               target many params, which is how a two-colour template
 *               re-brands in one value.
 *  - `number` — any numeric param the designer chose to expose (a size, a
 *               corner radius, a stroke width).
 *  - `media`  — a document media id supplying the SOURCE of one or more clips.
 *  - `boolean`— an on/off, carried as the strings "on" and "off" because a
 *               slot value is a string or a number and an effect param that
 *               switches something is a `choice`. It exists so a panel can
 *               draw a CHECKBOX rather than a text field, which is the whole
 *               difference between a template someone can use and a form.
 */
export const SLOT_KINDS = ['text', 'color', 'number', 'media', 'boolean'] as const;

/** The two values a boolean slot may hold. */
export const BOOLEAN_SLOT_VALUES = ['on', 'off'] as const;

export type SlotKind = (typeof SLOT_KINDS)[number];

/** One effect parameter a slot writes into. */
export interface SlotTarget {
  effect: TemplateEffectId;
  param: string;
}

export interface TemplateSlot {
  id: SlotId;
  /**
   * The stable machine name the instantiator supplies a value for. Keys are
   * unique within a template and are what a saved preset, an MCP call or a
   * marketplace listing refers to — never the slot id, which is an internal
   * handle, and never the label, which is display copy that may be translated.
   */
  key: string;
  /** Display copy for the panel. */
  label: string;
  kind: SlotKind;
  /**
   * Value used when the instantiator supplies none — the design's own copy
   * ("Your headline here", the designer's accent colour). Media slots have no
   * default: a template cannot ship someone else's footage.
   */
  default?: string | number;
  /** Effect params this slot writes (text / color / number slots). */
  targets?: SlotTarget[];
  /** Clips whose source media this slot supplies (media slots). */
  clips?: TemplateClipId[];
  /** Media kinds this slot accepts, e.g. ['video','image']. Media slots only. */
  mediaKinds?: MediaKind[];
}

/**
 * Where a template clip's picture comes from: a source-less virtual layer the
 * template owns outright, or a media slot the instantiator fills.
 */
export type TemplateSource =
  | { virtual: 'text' | 'shape' | 'solid' | 'adjustment' }
  | { slot: SlotId };

export interface TemplateClip {
  id: TemplateClipId;
  track: TemplateTrackId;
  source: TemplateSource;
  /** Offset into the slot's media; always zero for a virtual layer. */
  in: RationalTime;
  dur: RationalTime;
  /** TEMPLATE-relative position: the design's earliest clip sits at 0. */
  start: RationalTime;
  fx: TemplateEffectId[];
  crop?: CropParams;
  blend?: BlendMode;
  mask?: MaskParams;
  speed: RationalTime;
  volume: number;
}

export interface TemplateTrack {
  id: TemplateTrackId;
  kind: TrackKind;
  /** Lane name for the panel, e.g. "V1". Instantiation may place it elsewhere. */
  name: string;
  clips: TemplateClipId[];
}

export interface TemplateEffect {
  id: TemplateEffectId;
  type: string;
  params: Record<string, number | string | boolean>;
  /**
   * The rig, travelling with the design.
   *
   * Same shape as a document `ParamLink` (see `types.ts`) except that `effect`
   * names a TEMPLATE effect id, so instantiation remaps it exactly as it
   * remaps everything else. That remap is the entire reason links are carried
   * rather than flattened: a template whose links still pointed at the source
   * project's ids would either dangle or — far worse — wire the new instance
   * to the old one's controls.
   */
  links?: TemplateParamLink[];
}

/** A `ParamLink` in template-local id space. */
export interface TemplateParamLink {
  param: string;
  effect: TemplateEffectId;
  source?: string;
  scale?: number;
  offset?: number;
}

export interface TemplateAnimation {
  id: TemplateAnimationId;
  effect: TemplateEffectId;
  param: string;
  /** CLIP-relative, exactly as in a document. */
  keyframes: Keyframe[];
}

export interface TemplateTransition {
  id: TemplateTransitionId;
  track: TemplateTrackId;
  fromClip: TemplateClipId;
  kind: TransitionKind;
  dur: RationalTime;
}

export interface SangamTemplate {
  version: 1;
  /** Discriminator so a loader can tell a .sgt from a .sangam at a glance. */
  kind: 'sangam.template';
  id: TemplateId;
  name: string;
  description?: string;
  /**
   * What the design was authored at. Instantiation does NOT rescale — pixel
   * params (font sizes, shape geometry, positions) are absolute, so a template
   * built for 1080x1920 placed in a 1920x1080 sequence is reported as a
   * mismatch rather than silently squashed.
   */
  design: { width: number; height: number; fps: RationalTime };
  /** Total length: the end of the last clip. */
  dur: RationalTime;
  tracks: TemplateTrack[];
  clips: Record<string, TemplateClip>;
  effects: Record<string, TemplateEffect>;
  animations?: Record<string, TemplateAnimation>;
  transitions?: Record<string, TemplateTransition>;
  slots: TemplateSlot[];
}

/* ------------------------------------------------------------------------ */
/* JSON Schema                                                              */
/* ------------------------------------------------------------------------ */

const nonNegativeRationalTime = {
  type: 'object',
  properties: { num: { type: 'integer', minimum: 0 }, den: { type: 'integer', minimum: 1 } },
  required: ['num', 'den'],
  additionalProperties: false,
} as const;

const positiveRationalTime = {
  type: 'object',
  properties: { num: { type: 'integer', minimum: 1 }, den: { type: 'integer', minimum: 1 } },
  required: ['num', 'den'],
  additionalProperties: false,
} as const;

export const SGT_SCHEMA_V1 = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://sangam.video/schemas/sgt-v1.json',
  title: 'Sangam template (.sgt) v1',
  type: 'object',
  properties: {
    version: { const: 1 },
    kind: { const: 'sangam.template' },
    id: { type: 'string', pattern: '^sgt_[A-Za-z0-9]+$' },
    name: { type: 'string', minLength: 1 },
    description: { type: 'string' },
    design: {
      type: 'object',
      properties: {
        width: { type: 'integer', minimum: 16, maximum: 16384 },
        height: { type: 'integer', minimum: 16, maximum: 16384 },
        fps: positiveRationalTime,
      },
      required: ['width', 'height', 'fps'],
      additionalProperties: false,
    },
    dur: positiveRationalTime,
    tracks: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', pattern: '^tt_[A-Za-z0-9]+$' },
          kind: { enum: ['video', 'audio'] },
          name: { type: 'string' },
          clips: { type: 'array', items: { type: 'string', pattern: '^tc_[A-Za-z0-9]+$' } },
        },
        required: ['id', 'kind', 'name', 'clips'],
        additionalProperties: false,
      },
    },
    clips: {
      type: 'object',
      propertyNames: { pattern: '^tc_[A-Za-z0-9]+$' },
      additionalProperties: {
        type: 'object',
        properties: {
          id: { type: 'string', pattern: '^tc_[A-Za-z0-9]+$' },
          track: { type: 'string', pattern: '^tt_[A-Za-z0-9]+$' },
          source: {
            oneOf: [
              {
                type: 'object',
                properties: { virtual: { enum: ['text', 'shape', 'solid', 'adjustment'] } },
                required: ['virtual'],
                additionalProperties: false,
              },
              {
                type: 'object',
                properties: { slot: { type: 'string', pattern: '^sl_[A-Za-z0-9]+$' } },
                required: ['slot'],
                additionalProperties: false,
              },
            ],
          },
          in: nonNegativeRationalTime,
          dur: positiveRationalTime,
          start: nonNegativeRationalTime,
          fx: { type: 'array', items: { type: 'string', pattern: '^tfx_[A-Za-z0-9]+$' } },
          crop: {
            type: 'object',
            properties: {
              left: { type: 'number', minimum: 0, maximum: 1 },
              top: { type: 'number', minimum: 0, maximum: 1 },
              right: { type: 'number', minimum: 0, maximum: 1 },
              bottom: { type: 'number', minimum: 0, maximum: 1 },
              radius: { type: 'number', minimum: 0 },
              feather: { type: 'number', minimum: 0 },
              zoom: { type: 'boolean' },
            },
            required: ['left', 'top', 'right', 'bottom', 'radius'],
            additionalProperties: false,
          },
          blend: { enum: [...BLEND_MODES] },
          mask: {
            type: 'object',
            properties: {
              shape: { enum: ['rect', 'ellipse'] },
              x: { type: 'number', minimum: 0, maximum: 1 },
              y: { type: 'number', minimum: 0, maximum: 1 },
              width: { type: 'number', minimum: 0, maximum: 1 },
              height: { type: 'number', minimum: 0, maximum: 1 },
              feather: { type: 'number', minimum: 0 },
              inverted: { type: 'boolean' },
            },
            required: ['shape', 'x', 'y', 'width', 'height'],
            additionalProperties: false,
          },
          speed: positiveRationalTime,
          volume: { type: 'number', minimum: 0, maximum: 2 },
        },
        required: ['id', 'track', 'source', 'in', 'dur', 'start', 'fx', 'speed', 'volume'],
        additionalProperties: false,
      },
    },
    effects: {
      type: 'object',
      propertyNames: { pattern: '^tfx_[A-Za-z0-9]+$' },
      additionalProperties: {
        type: 'object',
        properties: {
          id: { type: 'string', pattern: '^tfx_[A-Za-z0-9]+$' },
          type: { type: 'string', minLength: 1 },
          params: { type: 'object', additionalProperties: { type: ['number', 'string', 'boolean'] } },
          links: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                param: { type: 'string', minLength: 1 },
                effect: { type: 'string', pattern: '^tfx_[A-Za-z0-9]+$' },
                source: { type: 'string', minLength: 1 },
                scale: { type: 'number' },
                offset: { type: 'number' },
              },
              required: ['param', 'effect'],
              additionalProperties: false,
            },
          },
        },
        required: ['id', 'type', 'params'],
        additionalProperties: false,
      },
    },
    animations: {
      type: 'object',
      propertyNames: { pattern: '^tan_[A-Za-z0-9]+$' },
      additionalProperties: {
        type: 'object',
        properties: {
          id: { type: 'string', pattern: '^tan_[A-Za-z0-9]+$' },
          effect: { type: 'string', pattern: '^tfx_[A-Za-z0-9]+$' },
          param: { type: 'string', minLength: 1 },
          keyframes: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              properties: {
                t: nonNegativeRationalTime,
                value: { type: 'number' },
                ease: { enum: ['hold', 'linear', 'ease_in', 'ease_out', 'ease_in_out', 'bezier'] },
                bezier: { type: 'array', minItems: 4, maxItems: 4, items: { type: 'number' } },
              },
              required: ['t', 'value', 'ease'],
              additionalProperties: false,
            },
          },
        },
        required: ['id', 'effect', 'param', 'keyframes'],
        additionalProperties: false,
      },
    },
    transitions: {
      type: 'object',
      propertyNames: { pattern: '^ttr_[A-Za-z0-9]+$' },
      additionalProperties: {
        type: 'object',
        properties: {
          id: { type: 'string', pattern: '^ttr_[A-Za-z0-9]+$' },
          track: { type: 'string', pattern: '^tt_[A-Za-z0-9]+$' },
          fromClip: { type: 'string', pattern: '^tc_[A-Za-z0-9]+$' },
          kind: { enum: [...TRANSITION_KINDS] },
          dur: positiveRationalTime,
        },
        required: ['id', 'track', 'fromClip', 'kind', 'dur'],
        additionalProperties: false,
      },
    },
    slots: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', pattern: '^sl_[A-Za-z0-9]+$' },
          key: { type: 'string', pattern: '^[a-z0-9][a-z0-9_]*$', maxLength: 64 },
          label: { type: 'string', minLength: 1 },
          kind: { enum: [...SLOT_KINDS] },
          default: { type: ['string', 'number'] },
          targets: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                effect: { type: 'string', pattern: '^tfx_[A-Za-z0-9]+$' },
                param: { type: 'string', minLength: 1 },
              },
              required: ['effect', 'param'],
              additionalProperties: false,
            },
          },
          clips: { type: 'array', items: { type: 'string', pattern: '^tc_[A-Za-z0-9]+$' } },
          mediaKinds: {
            type: 'array',
            items: { enum: ['video', 'audio', 'image', 'adjustment', 'text', 'shape', 'solid'] },
          },
        },
        required: ['id', 'key', 'label', 'kind'],
        additionalProperties: false,
      },
    },
  },
  required: ['version', 'kind', 'id', 'name', 'design', 'dur', 'tracks', 'clips', 'effects', 'slots'],
  additionalProperties: false,
} as const;

/* ------------------------------------------------------------------------ */
/* Validation                                                               */
/* ------------------------------------------------------------------------ */

const ajv = new Ajv2020({ allErrors: true, allowUnionTypes: true });
const schemaValidate = ajv.compile(SGT_SCHEMA_V1 as object);

function schemaIssue(e: ErrorObject): ValidationIssue {
  return {
    code: 'template.schema',
    path: e.instancePath === '' ? '/' : e.instancePath,
    message: `${e.instancePath || '/'} ${e.message ?? 'invalid'}`,
  };
}

/**
 * Structure pass (JSON Schema) + referential integrity, returning the same
 * machine-readable issues the document validator does. Every code is prefixed
 * `template.` so a caller can tell a bad template from a bad document without
 * inspecting the path.
 */
export function validateTemplate(template: unknown): ValidationResult {
  const issues: ValidationIssue[] = [];
  if (!schemaValidate(template)) {
    for (const e of schemaValidate.errors ?? []) issues.push(schemaIssue(e));
    return { ok: false, issues };
  }

  const t = template as SangamTemplate;
  const trackIds = new Set(t.tracks.map((tr) => tr.id));
  const slotById = new Map(t.slots.map((s) => [s.id, s]));
  const seenOnTracks = new Set<string>();

  for (const track of t.tracks) {
    for (const cid of track.clips) {
      if (!(cid in t.clips)) {
        issues.push({
          code: 'template.missing_clip',
          path: `/tracks/${track.id}`,
          message: `track ${track.id} references clip ${cid} which does not exist`,
        });
      }
      if (seenOnTracks.has(cid)) {
        issues.push({
          code: 'template.clip_on_multiple_tracks',
          path: `/clips/${cid}`,
          message: `clip ${cid} appears on more than one track`,
        });
      }
      seenOnTracks.add(cid);
    }
    // Lanes must be non-overlapping, exactly like a document track.
    const clips = track.clips
      .map((cid) => t.clips[cid])
      .filter((c): c is TemplateClip => c !== undefined)
      .sort((a, b) => cmp(a.start, b.start));
    for (let i = 0; i + 1 < clips.length; i++) {
      const end = add(clips[i]!.start, clips[i]!.dur);
      if (!lte(end, clips[i + 1]!.start)) {
        issues.push({
          code: 'template.track_overlap',
          path: `/tracks/${track.id}`,
          message:
            `clips ${clips[i]!.id} and ${clips[i + 1]!.id} overlap on track ${track.id}: ` +
            `${clips[i]!.id} ends at ${toSeconds(end).toFixed(3)}s, ` +
            `${clips[i + 1]!.id} starts at ${toSeconds(clips[i + 1]!.start).toFixed(3)}s`,
        });
      }
    }
  }

  for (const clip of Object.values(t.clips)) {
    if (!trackIds.has(clip.track)) {
      issues.push({
        code: 'template.missing_track',
        path: `/clips/${clip.id}`,
        message: `clip ${clip.id} references track ${clip.track} which does not exist`,
      });
    }
    if (!seenOnTracks.has(clip.id)) {
      issues.push({
        code: 'template.orphan_clip',
        path: `/clips/${clip.id}`,
        message: `clip ${clip.id} exists but no track lists it`,
      });
    }
    for (const fxId of clip.fx) {
      if (!(fxId in t.effects)) {
        issues.push({
          code: 'template.missing_effect',
          path: `/clips/${clip.id}`,
          message: `clip ${clip.id} references effect ${fxId} which does not exist`,
        });
      }
    }
    if ('slot' in clip.source) {
      const slot = slotById.get(clip.source.slot);
      if (slot === undefined) {
        issues.push({
          code: 'template.missing_slot',
          path: `/clips/${clip.id}`,
          message: `clip ${clip.id} is filled by slot ${clip.source.slot}, which does not exist`,
        });
      } else if (slot.kind !== 'media') {
        issues.push({
          code: 'template.slot_kind_mismatch',
          path: `/clips/${clip.id}`,
          message: `clip ${clip.id} is filled by slot "${slot.key}", which is a ${slot.kind} slot, not media`,
        });
      } else if (!(slot.clips ?? []).includes(clip.id)) {
        issues.push({
          code: 'template.slot_clip_unlisted',
          path: `/slots/${slot.id}`,
          message: `media slot "${slot.key}" fills clip ${clip.id} but does not list it in .clips`,
        });
      }
    }
  }

  const keys = new Set<string>();
  for (const slot of t.slots) {
    if (keys.has(slot.key)) {
      issues.push({
        code: 'template.duplicate_slot_key',
        path: `/slots/${slot.id}`,
        message: `two slots share the key "${slot.key}"`,
      });
    }
    keys.add(slot.key);

    if (slot.kind === 'media') {
      if ((slot.clips ?? []).length === 0) {
        issues.push({
          code: 'template.empty_slot',
          path: `/slots/${slot.id}`,
          message: `media slot "${slot.key}" fills no clip`,
        });
      }
      for (const cid of slot.clips ?? []) {
        if (!(cid in t.clips)) {
          issues.push({
            code: 'template.missing_clip',
            path: `/slots/${slot.id}`,
            message: `media slot "${slot.key}" lists clip ${cid} which does not exist`,
          });
        }
      }
      if (slot.default !== undefined) {
        issues.push({
          code: 'template.media_slot_default',
          path: `/slots/${slot.id}`,
          message: `media slot "${slot.key}" has a default — a template cannot ship footage`,
        });
      }
      continue;
    }

    if ((slot.targets ?? []).length === 0) {
      issues.push({
        code: 'template.empty_slot',
        path: `/slots/${slot.id}`,
        message: `slot "${slot.key}" writes to no effect parameter`,
      });
    }
    for (const target of slot.targets ?? []) {
      const effect = t.effects[target.effect];
      if (effect === undefined) {
        issues.push({
          code: 'template.missing_effect',
          path: `/slots/${slot.id}`,
          message: `slot "${slot.key}" targets effect ${target.effect} which does not exist`,
        });
        continue;
      }
      if (!(target.param in effect.params)) {
        issues.push({
          code: 'template.missing_param',
          path: `/slots/${slot.id}`,
          message:
            `slot "${slot.key}" targets ${effect.type}.${target.param}, ` +
            `but effect ${effect.id} carries no such parameter`,
        });
      }
    }
    if (slot.kind === 'number' && slot.default !== undefined && typeof slot.default !== 'number') {
      issues.push({
        code: 'template.bad_default',
        path: `/slots/${slot.id}`,
        message: `number slot "${slot.key}" has a non-numeric default`,
      });
    }
    if (
      slot.kind === 'boolean' &&
      slot.default !== undefined &&
      !(BOOLEAN_SLOT_VALUES as readonly unknown[]).includes(slot.default)
    ) {
      issues.push({
        code: 'template.bad_default',
        path: `/slots/${slot.id}`,
        message: `boolean slot "${slot.key}" defaults to ${JSON.stringify(slot.default)}; it must be "on" or "off"`,
      });
    }
    if (slot.kind !== 'number' && slot.default !== undefined && typeof slot.default !== 'string') {
      issues.push({
        code: 'template.bad_default',
        path: `/slots/${slot.id}`,
        message: `${slot.kind} slot "${slot.key}" has a non-string default`,
      });
    }
  }

  // The rig. The same two rules the document op enforces, checked again here
  // because a `.sgt` arrives from outside — downloaded, hand-edited, generated
  // — and is exactly where a link pointing somewhere impossible shows up.
  for (const effect of Object.values(t.effects)) {
    for (const link of effect.links ?? []) {
      const control = t.effects[link.effect];
      if (control === undefined) {
        issues.push({
          code: 'template.missing_effect',
          path: `/effects/${effect.id}`,
          message: `${effect.type}.${link.param} is linked to ${link.effect}, which is not in this template`,
        });
        continue;
      }
      if (!isControlEffect(control.type)) {
        issues.push({
          code: 'template.link_not_a_control',
          path: `/effects/${effect.id}`,
          message:
            `${effect.type}.${link.param} is linked to ${control.id}, which is a ${control.type}; ` +
            'a link may only read a control.* effect',
        });
      }
    }
    if ((effect.links ?? []).length > 0 && isControlEffect(effect.type)) {
      issues.push({
        code: 'template.link_control_target',
        path: `/effects/${effect.id}`,
        message: `${effect.id} is a control and carries links; controls drive params, they are not driven`,
      });
    }
  }

  for (const anim of Object.values(t.animations ?? {})) {
    if (!(anim.effect in t.effects)) {
      issues.push({
        code: 'template.missing_effect',
        path: `/animations/${anim.id}`,
        message: `animation ${anim.id} targets effect ${anim.effect}, which does not exist`,
      });
      continue;
    }
    for (let i = 1; i < anim.keyframes.length; i++) {
      if (cmp(anim.keyframes[i - 1]!.t, anim.keyframes[i]!.t) >= 0) {
        issues.push({
          code: 'template.animation_unsorted',
          path: `/animations/${anim.id}`,
          message: `animation ${anim.id} keyframes must be strictly increasing in time`,
        });
        break;
      }
    }
  }

  for (const tr of Object.values(t.transitions ?? {})) {
    if (!trackIds.has(tr.track) || !(tr.fromClip in t.clips)) {
      issues.push({
        code: 'template.bad_transition',
        path: `/transitions/${tr.id}`,
        message: `transition ${tr.id} must reference an existing clip on an existing track`,
      });
    }
  }

  return { ok: issues.length === 0, issues };
}

/** Pretty JSON, the on-disk form of a `.sgt`. */
export function serializeTemplate(template: SangamTemplate): string {
  return `${JSON.stringify(template, null, 2)}\n`;
}

/**
 * Parse and validate `.sgt` text. Returns the issues rather than throwing so a
 * caller (or an agent) can report exactly what is wrong with a downloaded
 * template.
 */
export function parseTemplate(
  text: string,
): { ok: true; template: SangamTemplate } | { ok: false; issues: ValidationIssue[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return {
      ok: false,
      issues: [{ code: 'template.bad_json', path: '/', message: `not valid JSON: ${String(err)}` }],
    };
  }
  const result = validateTemplate(parsed);
  if (!result.ok) return { ok: false, issues: result.issues };
  return { ok: true, template: parsed as SangamTemplate };
}
