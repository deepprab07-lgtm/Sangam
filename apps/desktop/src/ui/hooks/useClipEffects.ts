/**
 * Reads and writes the per-clip effects managed by the Color and Motion
 * workspaces — one effect per managed type (a Lumetri-style section each):
 *
 *   color.basic · color.lut · color.creative · color.curves ·
 *   color.hue_curves · color.wheels · color.hsl_secondary · color.vignette ·
 *   key.ultra · transform (Motion's animation target)
 *
 * Reading: the summary only carries fxCount (Doc 02 §6.1 — never dump the
 * whole document to a token-cheap surface), so the actual effect params are
 * read by parsing project.sangam via read_preview_file, same pattern as
 * CaptionsWorkspace.
 *
 * Writing, per managed type (AT MOST ONE effect of each type per clip —
 * whichever is first in the clip's fx list):
 *   - first commit  → apply_edits add_effect (creates the effect)
 *   - later commits → set_effect_params (the small additive host command, so
 *     this panel never stacks duplicate effects)
 *   - remove()      → apply_edits remove_effect (in the engine since Phase 2
 *     wave 2), then the cached id is cleared so the next commit re-creates.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { SangamDocument } from '@sangam/formats';
import { invoke } from '../api.ts';
import { useProject } from '../store.tsx';
import { describeError } from './errors.ts';
import type { WireEditOp } from '../../shared/commands.ts';

/* ------------------------------------------------------------------ */
/* Param models — mirror engine/src/render/effects.ts exactly.         */
/* Type aliases (not interfaces) so they satisfy Record<string, ...>   */
/* via the implicit index signature.                                   */
/* ------------------------------------------------------------------ */

export type BasicParams = {
  temperature: number;
  tint: number;
  exposure: number;
  contrast: number;
  saturation: number;
};

export type LutParams = {
  path: string;
};

export type CreativeParams = {
  fadedFilm: number;
  sharpen: number;
  vibrance: number;
};

export type CurvesParams = {
  blacks: number;
  shadows: number;
  mids: number;
  highlights: number;
  whites: number;
};

export type WheelsParams = {
  shadowR: number;
  shadowG: number;
  shadowB: number;
  midR: number;
  midG: number;
  midB: number;
  highR: number;
  highG: number;
  highB: number;
};

export type VignetteParams = {
  amount: number;
};

/**
 * The Lumetri Curves section's second half: Hue vs Sat, Hue vs Hue and Hue vs
 * Luma, each as six control points on the hue wheel (Red 0°, Yellow 60°,
 * Green 120°, Cyan 180°, Blue 240°, Magenta 300°) interpolated periodically.
 */
export type HueCurvesParams = {
  satR: number; satY: number; satG: number; satC: number; satB: number; satM: number;
  hueR: number; hueY: number; hueG: number; hueC: number; hueB: number; hueM: number;
  lumaR: number; lumaY: number; lumaG: number; lumaC: number; lumaB: number; lumaM: number;
};

/**
 * HSL Secondary: Key (hue band + saturation/lightness windows + softness),
 * Refine (denoise/blur on the matte), Correction (applied to the keyed region
 * only). `showMask` renders the matte itself, Premiere's Show Mask.
 */
export type HslSecondaryParams = {
  hue: number;
  hueRange: number;
  satMin: number;
  satMax: number;
  lumaMin: number;
  lumaMax: number;
  softness: number;
  denoise: number;
  blur: number;
  temperature: number;
  tint: number;
  contrast: number;
  saturation: number;
  sharpen: number;
  /** Premiere's Show Mask: render the matte instead of the composite. */
  showMask: boolean;
};

/**
 * Ultra Key. The v1 fields (keyColor/tolerance/softness/spill) still drive the
 * v1 render path on documents that carry only those; the moment any v2 field
 * is present the engine switches to the full Premiere parameter model, which
 * is why this panel writes the whole set at once.
 */
export type KeyParams = {
  keyColor: string;
  // Matte Generation
  transparency: number;
  highlight: number;
  shadow: number;
  tolerance: number;
  pedestal: number;
  // Matte Cleanup
  choke: number;
  soften: number;
  contrast: number;
  midPoint: number;
  // Spill Suppression
  desaturate: number;
  range: number;
  spill: number;
  luma: number;
  // v1 compatibility (chromakey edge blend) + output view
  softness: number;
  output: string;
};

/**
 * The AE-style animation core's target (Doc 01 §4.10) — x/y are output pixels
 * from centre, scale and opacity percentages, rotation degrees. Every field is
 * created up front because set_animation refuses a param the effect does not
 * already carry (`animation.unknown_param`).
 */
export type TransformParams = {
  x: number;
  y: number;
  scale: number;
  /**
   * Per-axis MULTIPLIERS on `scale`, in percent — 100 means "no change on this
   * axis". Squash and stretch is scaleY alone while scale holds.
   */
  scaleX: number;
  scaleY: number;
  rotation: number;
  opacity: number;
  /**
   * The point scale, rotation and position are measured from, in FRACTIONS of
   * the layer — 0,0 top-left, 1,1 bottom-right, 0.5,0.5 the centre.
   *
   * The default is the centre, which is what every project written before this
   * existed means, and the renderer skips the anchor filter entirely there —
   * so the default costs nothing. Position moves the ANCHOR, exactly as in
   * After Effects: putting the anchor on the left edge and leaving x at 0 puts
   * that edge at the frame centre.
   */
  anchorX: number;
  anchorY: number;
};

export const DEFAULT_BASIC: BasicParams = {
  temperature: 0,
  tint: 0,
  exposure: 0,
  contrast: 0,
  saturation: 0,
};

export const DEFAULT_LUT: LutParams = { path: '' };

export const DEFAULT_CREATIVE: CreativeParams = { fadedFilm: 0, sharpen: 0, vibrance: 0 };

export const DEFAULT_CURVES: CurvesParams = {
  blacks: 0,
  shadows: 0,
  mids: 0,
  highlights: 0,
  whites: 0,
};

export const DEFAULT_WHEELS: WheelsParams = {
  shadowR: 0,
  shadowG: 0,
  shadowB: 0,
  midR: 0,
  midG: 0,
  midB: 0,
  highR: 0,
  highG: 0,
  highB: 0,
};

export const DEFAULT_VIGNETTE: VignetteParams = { amount: 0 };

export const DEFAULT_HUE_CURVES: HueCurvesParams = {
  satR: 0, satY: 0, satG: 0, satC: 0, satB: 0, satM: 0,
  hueR: 0, hueY: 0, hueG: 0, hueC: 0, hueB: 0, hueM: 0,
  lumaR: 0, lumaY: 0, lumaG: 0, lumaC: 0, lumaB: 0, lumaM: 0,
};

export const DEFAULT_HSL_SECONDARY: HslSecondaryParams = {
  hue: 120,
  hueRange: 30,
  satMin: 20,
  satMax: 100,
  lumaMin: 0,
  lumaMax: 100,
  softness: 20,
  denoise: 0,
  blur: 0,
  temperature: 0,
  tint: 0,
  contrast: 0,
  saturation: 0,
  sharpen: 0,
  showMask: false,
};

/** Premiere's Ultra Key defaults (Transparency 50, Tolerance 50, Mid Point 50). */
export const DEFAULT_KEY: KeyParams = {
  keyColor: '#00ff00',
  transparency: 50,
  highlight: 0,
  shadow: 0,
  tolerance: 50,
  pedestal: 0,
  choke: 0,
  soften: 0,
  contrast: 0,
  midPoint: 50,
  desaturate: 0,
  range: 0,
  spill: 0,
  luma: 0,
  softness: 10,
  output: 'composite',
};

/**
 * Ultra Key presets, Premiere's three. They set the matte-generation and
 * cleanup groups; the key colour is whatever the clip already has.
 */
export const KEY_PRESETS: Record<string, Partial<KeyParams>> = {
  Default: { transparency: 50, highlight: 0, shadow: 0, tolerance: 50, pedestal: 0, choke: 0, soften: 0, contrast: 0, midPoint: 50 },
  Relaxed: { transparency: 40, highlight: 10, shadow: 5, tolerance: 65, pedestal: 5, choke: 0, soften: 25, contrast: 10, midPoint: 50 },
  Aggressive: { transparency: 60, highlight: 0, shadow: 0, tolerance: 35, pedestal: 25, choke: 35, soften: 10, contrast: 60, midPoint: 55 },
};

export const DEFAULT_TRANSFORM: TransformParams = {
  x: 0,
  y: 0,
  scale: 100,
  scaleX: 100,
  scaleY: 100,
  rotation: 0,
  opacity: 100,
  anchorX: 0.5,
  anchorY: 0.5,
};

/**
 * A shape layer's geometry and paint (Doc 01 §4.10). Mirrors
 * engine/src/render/effects.ts' `shape.basic`; the effect is created by
 * add_shape_clip with every field present, so the Motion workspace only ever
 * updates it in place.
 */
export type ShapeParams = {
  shape: string;
  width: number;
  height: number;
  x: number;
  y: number;
  rotation: number;
  opacity: number;
  fillColor: string;
  fillOpacity: number;
  strokeColor: string;
  strokeWidth: number;
  radiusTopLeft: number;
  radiusTopRight: number;
  radiusBottomRight: number;
  radiusBottomLeft: number;
  points: number;
  innerRadius: number;
};

export const DEFAULT_SHAPE: ShapeParams = {
  shape: 'rectangle',
  width: 320,
  height: 200,
  x: 0,
  y: 0,
  rotation: 0,
  opacity: 100,
  fillColor: '0xE5484D',
  fillOpacity: 100,
  strokeColor: '0xFFFFFF',
  strokeWidth: 0,
  radiusTopLeft: 0,
  radiusTopRight: 0,
  radiusBottomRight: 0,
  radiusBottomLeft: 0,
  points: 5,
  innerRadius: 45,
};

/** A text layer's own values, before any animator (`text.basic`). */
export type TextParams = {
  text: string;
  fontSize: number;
  color: string;
  x: number;
  y: number;
  opacity: number;
  borderWidth: number;
  borderColor: string;
};

export const DEFAULT_TEXT: TextParams = {
  text: '',
  fontSize: 72,
  color: '0xFFFFFF',
  x: 0,
  y: 0,
  opacity: 100,
  borderWidth: 0,
  borderColor: '0x000000',
};

/* ------------------------------------------------------------------ */
/* Managed-slot config table                                           */
/* ------------------------------------------------------------------ */

const SLOT_NAMES = [
  'basic',
  'lut',
  'creative',
  'curves',
  'hueCurves',
  'wheels',
  'hslSecondary',
  'vignette',
  'key',
  'transform',
  'shape',
  'text',
] as const;
export type SlotName = (typeof SLOT_NAMES)[number];

const SLOTS: Record<SlotName, { type: string; commitLabel: string; removeLabel: string }> = {
  basic: {
    type: 'color.basic',
    commitLabel: 'adjust basic color correction',
    removeLabel: 'remove basic color correction',
  },
  lut: { type: 'color.lut', commitLabel: 'apply LUT', removeLabel: 'remove LUT' },
  creative: {
    type: 'color.creative',
    commitLabel: 'adjust creative color',
    removeLabel: 'remove creative color',
  },
  curves: { type: 'color.curves', commitLabel: 'adjust luma curve', removeLabel: 'remove luma curve' },
  hueCurves: {
    type: 'color.hue_curves',
    commitLabel: 'adjust hue curves',
    removeLabel: 'remove hue curves',
  },
  wheels: { type: 'color.wheels', commitLabel: 'adjust color wheels', removeLabel: 'remove color wheels' },
  hslSecondary: {
    type: 'color.hsl_secondary',
    commitLabel: 'adjust HSL secondary',
    removeLabel: 'remove HSL secondary',
  },
  vignette: { type: 'color.vignette', commitLabel: 'adjust vignette', removeLabel: 'remove vignette' },
  key: { type: 'key.ultra', commitLabel: 'adjust Ultra Key', removeLabel: 'remove Ultra Key' },
  transform: { type: 'transform', commitLabel: 'adjust transform', removeLabel: 'remove transform' },
  shape: { type: 'shape.basic', commitLabel: 'adjust shape', removeLabel: 'remove shape' },
  text: { type: 'text.basic', commitLabel: 'adjust text', removeLabel: 'remove text' },
};

function decodeBase64Utf8(base64: string): string {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

type EffectParams = Record<string, number | string | boolean>;
/** One effect straight from the document. Exported: the Motion panel needs
 *  it for the rig rows and the link picker. */
export type DocEffect = SangamDocument['effects'][string];

function num(params: EffectParams, key: string, fallback: number): number {
  const v = params[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function str(params: EffectParams, key: string, fallback: string): string {
  const v = params[key];
  return typeof v === 'string' && v.length > 0 ? v : fallback;
}

function bool(params: EffectParams, key: string, fallback: boolean): boolean {
  const v = params[key];
  return typeof v === 'boolean' ? v : fallback;
}

/** Typed read: every field in `defaults` pulled from the effect (or default). */
function readParams<T extends Record<string, number | string | boolean>>(
  effect: DocEffect | null,
  defaults: T,
): T {
  if (!effect) return defaults;
  const out: Record<string, number | string | boolean> = {};
  for (const [key, fallback] of Object.entries(defaults)) {
    out[key] =
      typeof fallback === 'number'
        ? num(effect.params, key, fallback)
        : typeof fallback === 'boolean'
          ? bool(effect.params, key, fallback)
          : str(effect.params, key, fallback);
  }
  return out as T;
}

function emptyIds(): Record<SlotName, string | null> {
  return Object.fromEntries(SLOT_NAMES.map((name) => [name, null])) as Record<SlotName, string | null>;
}

/** One managed effect type on the selected clip. */
export interface EffectSlot<T extends Record<string, number | string | boolean>> {
  params: T;
  hasEffect: boolean;
  /**
   * The effect's stable id, or null when the clip has none yet. Needed by
   * anything that addresses the effect directly — e.g. the Motion workspace's
   * set_animation ops, which key on (effect, param).
   */
  effectId: string | null;
  /** Full params object — commit sends every field, the engine has no partial update. */
  commit: (params: T) => Promise<void>;
  /**
   * The effect id, creating it (with the slot defaults) if the clip has none.
   * Returns null when the create failed — the caller must not proceed.
   */
  ensure: () => Promise<string | null>;
  /** apply_edits remove_effect + clears the cached id (no-op when absent). */
  remove: () => Promise<void>;
}

export interface UseClipEffects {
  /** True until the first project.sangam read for the current clip settles. */
  loading: boolean;
  error: string | null;
  basic: EffectSlot<BasicParams>;
  lut: EffectSlot<LutParams>;
  creative: EffectSlot<CreativeParams>;
  curves: EffectSlot<CurvesParams>;
  hueCurves: EffectSlot<HueCurvesParams>;
  wheels: EffectSlot<WheelsParams>;
  hslSecondary: EffectSlot<HslSecondaryParams>;
  vignette: EffectSlot<VignetteParams>;
  key: EffectSlot<KeyParams>;
  transform: EffectSlot<TransformParams>;
  shape: EffectSlot<ShapeParams>;
  text: EffectSlot<TextParams>;
  /**
   * The selected clip's effects in fx order, straight from project.sangam.
   * Text ANIMATORS break the one-effect-per-type slot model — a layer carries
   * as many as the motion wants — so the Motion workspace reads them from
   * here and addresses each by id.
   */
  effects: DocEffect[];
  /**
   * Every CONTROL effect in the DOCUMENT, not just on this clip.
   *
   * A rig lives on its own layer — After Effects' null, here an invisible
   * shape — and drives params on clips elsewhere in the sequence. Listing
   * only the selected clip's controls would make the commonest rig there is
   * unreachable from the panel that has to wire it.
   */
  controls: DocEffect[];
}

/** Mirrors formats/src/types.ts CONTROL_EFFECT_TYPES. */
export const CONTROL_TYPES = [
  'control.number',
  'control.color',
  'control.checkbox',
  'control.point',
] as const;

/** The label a control shows, or its id — never a generated "Control 3". */
export function controlName(effect: DocEffect): string {
  const label = effect.params['label'];
  return typeof label === 'string' && label.trim() !== '' ? label.trim() : effect.id;
}

export function useClipEffects(clipId: string | null): UseClipEffects {
  const { revision, mutate } = useProject();
  const [doc, setDoc] = useState<SangamDocument | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const idsRef = useRef<Record<SlotName, string | null>>(emptyIds());

  useEffect(() => {
    if (clipId === null) {
      setDoc(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void (async () => {
      try {
        const res = await invoke('read_preview_file', { path: 'project.sangam' });
        const parsed = JSON.parse(decodeBase64Utf8(res.base64)) as SangamDocument;
        if (!cancelled) {
          setDoc(parsed);
          setError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setDoc(null);
          setError(describeError(err));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // revision bumps after every mutation (ours and everyone else's) — that's
    // the re-fetch trigger, same as CaptionsWorkspace.
  }, [clipId, revision]);

  // Forget the managed effect ids only when the SELECTED CLIP changes —
  // never on a bare re-render, so a commit that is still in flight (before
  // its post-mutate doc re-read lands) does not race itself into an
  // add_effect + add_effect duplicate.
  useEffect(() => {
    idsRef.current = emptyIds();
  }, [clipId]);

  const clip = clipId !== null && doc !== null ? doc.clips[clipId] : undefined;
  const found = {} as Record<SlotName, DocEffect | null>;
  for (const name of SLOT_NAMES) {
    found[name] = clip
      ? (clip.fx.map((id) => doc?.effects[id]).find((e) => e?.type === SLOTS[name].type) ?? null)
      : null;
  }

  useEffect(() => {
    for (const name of SLOT_NAMES) {
      const effect = found[name];
      if (effect) idsRef.current[name] = effect.id;
    }
    // Keyed on the found effect objects (stable per parsed doc), so the ids
    // resync as soon as either the clip or the committed document changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, SLOT_NAMES.map((name) => found[name]));

  const commitSlot = useCallback(
    async (name: SlotName, params: EffectParams): Promise<void> => {
      if (clipId === null) return;
      setError(null);
      const cfg = SLOTS[name];
      try {
        const effectId = idsRef.current[name];
        if (effectId !== null) {
          const res = await mutate(() => invoke('set_effect_params', { effectId, params }));
          if (!res.ok) throw new Error('set_effect_params failed');
        } else {
          const ops: WireEditOp[] = [{ op: 'add_effect', clip: clipId, type: cfg.type, params }];
          const res = await mutate(() => invoke('apply_edits', { ops, description: cfg.commitLabel }));
          if (!res.ok) throw new Error('add_effect failed');
          const newId = res.results?.[0]?.created[0];
          if (newId !== undefined) idsRef.current[name] = newId;
        }
      } catch (err) {
        setError(describeError(err));
      }
    },
    [clipId, mutate],
  );

  /**
   * Like commitSlot's create branch, but it hands the new id back: the Motion
   * workspace has to name the effect in the very next op (set_animation), so
   * "create it if missing, then tell me its id" is one call, not a race
   * against the post-mutate document re-read.
   */
  const ensureSlot = useCallback(
    async (name: SlotName, params: EffectParams): Promise<string | null> => {
      if (clipId === null) return null;
      const cached = idsRef.current[name];
      if (cached !== null) return cached;
      setError(null);
      const cfg = SLOTS[name];
      try {
        const ops: WireEditOp[] = [{ op: 'add_effect', clip: clipId, type: cfg.type, params }];
        const res = await mutate(() => invoke('apply_edits', { ops, description: cfg.commitLabel }));
        if (!res.ok) throw new Error('add_effect failed');
        const newId = res.results?.[0]?.created[0] ?? null;
        idsRef.current[name] = newId;
        return newId;
      } catch (err) {
        setError(describeError(err));
        return null;
      }
    },
    [clipId, mutate],
  );

  const removeSlot = useCallback(
    async (name: SlotName): Promise<void> => {
      const effectId = idsRef.current[name];
      if (effectId === null) return;
      setError(null);
      try {
        const ops: WireEditOp[] = [{ op: 'remove_effect', effect: effectId }];
        const res = await mutate(() => invoke('apply_edits', { ops, description: SLOTS[name].removeLabel }));
        if (!res.ok) throw new Error('remove_effect failed');
        idsRef.current[name] = null;
      } catch (err) {
        setError(describeError(err));
      }
    },
    [mutate],
  );

  // Spread into a fresh object literal on commit: the param aliases have
  // concrete property types, and TS wants the literal's exact types when
  // assigning to Record<string, number | string | boolean>.
  const slot = <T extends Record<string, number | string | boolean>>(name: SlotName, defaults: T): EffectSlot<T> => {
    const params = readParams(found[name], defaults);
    return {
      params,
      hasEffect: found[name] !== null,
      effectId: found[name]?.id ?? null,
      commit: (next: T) => commitSlot(name, { ...next }),
      ensure: () => ensureSlot(name, { ...params }),
      remove: () => removeSlot(name),
    };
  };

  return {
    loading,
    error,
    basic: slot('basic', DEFAULT_BASIC),
    lut: slot('lut', DEFAULT_LUT),
    creative: slot('creative', DEFAULT_CREATIVE),
    curves: slot('curves', DEFAULT_CURVES),
    hueCurves: slot('hueCurves', DEFAULT_HUE_CURVES),
    wheels: slot('wheels', DEFAULT_WHEELS),
    hslSecondary: slot('hslSecondary', DEFAULT_HSL_SECONDARY),
    vignette: slot('vignette', DEFAULT_VIGNETTE),
    key: slot('key', DEFAULT_KEY),
    transform: slot('transform', DEFAULT_TRANSFORM),
    shape: slot('shape', DEFAULT_SHAPE),
    text: slot('text', DEFAULT_TEXT),
    effects: clip
      ? clip.fx.map((id) => doc?.effects[id]).filter((e): e is DocEffect => e !== undefined)
      : [],
    controls: Object.values(doc?.effects ?? {}).filter((e) =>
      (CONTROL_TYPES as readonly string[]).includes(e.type),
    ),
  };
}
