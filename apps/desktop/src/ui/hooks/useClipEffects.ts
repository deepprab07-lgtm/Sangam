/**
 * Reads and writes the per-clip effects managed by the Color and Motion
 * workspaces — one effect per managed type (a Lumetri-style section each):
 *
 *   color.basic · color.lut · color.creative · color.curves · color.wheels ·
 *   color.vignette · key.ultra · transform (Motion's animation target)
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

export type KeyParams = {
  keyColor: string;
  tolerance: number;
  softness: number;
  spill: number;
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
  rotation: number;
  opacity: number;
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

export const DEFAULT_KEY: KeyParams = {
  keyColor: '#00ff00',
  tolerance: 35,
  softness: 10,
  spill: 0,
};

export const DEFAULT_TRANSFORM: TransformParams = {
  x: 0,
  y: 0,
  scale: 100,
  rotation: 0,
  opacity: 100,
};

/* ------------------------------------------------------------------ */
/* Managed-slot config table                                           */
/* ------------------------------------------------------------------ */

const SLOT_NAMES = ['basic', 'lut', 'creative', 'curves', 'wheels', 'vignette', 'key', 'transform'] as const;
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
  wheels: { type: 'color.wheels', commitLabel: 'adjust color wheels', removeLabel: 'remove color wheels' },
  vignette: { type: 'color.vignette', commitLabel: 'adjust vignette', removeLabel: 'remove vignette' },
  key: { type: 'key.ultra', commitLabel: 'adjust Ultra Key', removeLabel: 'remove Ultra Key' },
  transform: { type: 'transform', commitLabel: 'adjust transform', removeLabel: 'remove transform' },
};

function decodeBase64Utf8(base64: string): string {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

type EffectParams = Record<string, number | string | boolean>;
type DocEffect = SangamDocument['effects'][string];

function num(params: EffectParams, key: string, fallback: number): number {
  const v = params[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function str(params: EffectParams, key: string, fallback: string): string {
  const v = params[key];
  return typeof v === 'string' && v.length > 0 ? v : fallback;
}

/** Typed read: every field in `defaults` pulled from the effect (or default). */
function readParams<T extends Record<string, number | string>>(
  effect: DocEffect | null,
  defaults: T,
): T {
  if (!effect) return defaults;
  const out: Record<string, number | string> = {};
  for (const [key, fallback] of Object.entries(defaults)) {
    out[key] =
      typeof fallback === 'number' ? num(effect.params, key, fallback) : str(effect.params, key, fallback);
  }
  return out as T;
}

function emptyIds(): Record<SlotName, string | null> {
  return {
    basic: null,
    lut: null,
    creative: null,
    curves: null,
    wheels: null,
    vignette: null,
    key: null,
    transform: null,
  };
}

/** One managed effect type on the selected clip. */
export interface EffectSlot<T extends Record<string, number | string>> {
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
  wheels: EffectSlot<WheelsParams>;
  vignette: EffectSlot<VignetteParams>;
  key: EffectSlot<KeyParams>;
  transform: EffectSlot<TransformParams>;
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
  const slot = <T extends Record<string, number | string>>(name: SlotName, defaults: T): EffectSlot<T> => {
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
    wheels: slot('wheels', DEFAULT_WHEELS),
    vignette: slot('vignette', DEFAULT_VIGNETTE),
    key: slot('key', DEFAULT_KEY),
    transform: slot('transform', DEFAULT_TRANSFORM),
  };
}
