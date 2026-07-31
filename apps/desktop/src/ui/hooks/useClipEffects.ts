/**
 * Reads and writes the two Color-workspace-managed effects — color.basic and
 * key.ultra — for one selected clip.
 *
 * Reading: the summary only carries fxCount (Doc 02 §6.1 — never dump the
 * whole document to a token-cheap surface), so the actual effect params are
 * read by parsing project.sangam via read_preview_file, same pattern as
 * CaptionsWorkspace.
 *
 * Writing: apply_edits' add_effect covers first-create only — there is no
 * "replace effect params" edit op and no remove_effect in the engine. This
 * hook manages AT MOST ONE color.basic and ONE key.ultra effect per clip
 * (whichever is first in that clip's fx list): the first commit adds it,
 * every commit after that goes through the small additive set_effect_params
 * host command so this panel never stacks duplicate effects.
 *
 * Known limitation (accepted, not worked around): the engine cannot remove
 * an effect. Once an Ultra Key effect exists on a clip, this panel can only
 * change its params — it cannot be un-applied short of Undo/restore_snapshot.
 */

import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import type { SangamDocument } from '@sangam/formats';
import { invoke } from '../api.ts';
import { useProject } from '../store.tsx';
import { describeError } from './errors.ts';
import type { WireEditOp } from '../../shared/commands.ts';

export interface BasicParams {
  temperature: number;
  tint: number;
  exposure: number;
  contrast: number;
  saturation: number;
}

export interface KeyParams {
  keyColor: string;
  tolerance: number;
  softness: number;
  spill: number;
}

export const DEFAULT_BASIC: BasicParams = {
  temperature: 0,
  tint: 0,
  exposure: 0,
  contrast: 0,
  saturation: 0,
};

export const DEFAULT_KEY: KeyParams = {
  keyColor: '#00ff00',
  tolerance: 35,
  softness: 10,
  spill: 0,
};

function decodeBase64Utf8(base64: string): string {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

type EffectParams = Record<string, number | string | boolean>;

function num(params: EffectParams, key: string, fallback: number): number {
  const v = params[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function str(params: EffectParams, key: string, fallback: string): string {
  const v = params[key];
  return typeof v === 'string' && v.length > 0 ? v : fallback;
}

export interface UseClipEffects {
  /** True until the first project.sangam read for the current clip settles. */
  loading: boolean;
  error: string | null;
  basicParams: BasicParams;
  hasBasicEffect: boolean;
  keyParams: KeyParams;
  hasKeyEffect: boolean;
  /** Full params object — commit sends every field, the engine has no partial update. */
  commitBasic: (params: BasicParams) => Promise<void>;
  commitKey: (params: KeyParams) => Promise<void>;
}

export function useClipEffects(clipId: string | null): UseClipEffects {
  const { revision, mutate } = useProject();
  const [doc, setDoc] = useState<SangamDocument | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const basicEffectIdRef = useRef<string | null>(null);
  const keyEffectIdRef = useRef<string | null>(null);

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
    basicEffectIdRef.current = null;
    keyEffectIdRef.current = null;
  }, [clipId]);

  const clip = clipId !== null && doc !== null ? doc.clips[clipId] : undefined;
  const basicEffect = clip
    ? (clip.fx.map((id) => doc?.effects[id]).find((e) => e?.type === 'color.basic') ?? null)
    : null;
  const keyEffect = clip
    ? (clip.fx.map((id) => doc?.effects[id]).find((e) => e?.type === 'key.ultra') ?? null)
    : null;

  useEffect(() => {
    if (basicEffect) basicEffectIdRef.current = basicEffect.id;
    if (keyEffect) keyEffectIdRef.current = keyEffect.id;
  }, [basicEffect, keyEffect]);

  const basicParams: BasicParams = basicEffect
    ? {
        temperature: num(basicEffect.params, 'temperature', 0),
        tint: num(basicEffect.params, 'tint', 0),
        exposure: num(basicEffect.params, 'exposure', 0),
        contrast: num(basicEffect.params, 'contrast', 0),
        saturation: num(basicEffect.params, 'saturation', 0),
      }
    : DEFAULT_BASIC;

  const keyParams: KeyParams = keyEffect
    ? {
        keyColor: str(keyEffect.params, 'keyColor', DEFAULT_KEY.keyColor),
        tolerance: num(keyEffect.params, 'tolerance', DEFAULT_KEY.tolerance),
        softness: num(keyEffect.params, 'softness', DEFAULT_KEY.softness),
        spill: num(keyEffect.params, 'spill', DEFAULT_KEY.spill),
      }
    : DEFAULT_KEY;

  const commitEffect = useCallback(
    async (
      type: 'color.basic' | 'key.ultra',
      idRef: MutableRefObject<string | null>,
      params: EffectParams,
      description: string,
    ): Promise<void> => {
      if (clipId === null) return;
      setError(null);
      try {
        if (idRef.current !== null) {
          const effectId = idRef.current;
          const res = await mutate(() => invoke('set_effect_params', { effectId, params }));
          if (!res.ok) throw new Error('set_effect_params failed');
        } else {
          const ops: WireEditOp[] = [{ op: 'add_effect', clip: clipId, type, params }];
          const res = await mutate(() => invoke('apply_edits', { ops, description }));
          if (!res.ok) throw new Error('add_effect failed');
          const newId = res.results?.[0]?.created[0];
          if (newId !== undefined) idRef.current = newId;
        }
      } catch (err) {
        setError(describeError(err));
      }
    },
    [clipId, mutate],
  );

  // Spread into a fresh object literal: BasicParams/KeyParams are concrete
  // interfaces (no index signature), and TS only allows assigning a value to
  // Record<string, ...> when it can see the literal's exact property types.
  const commitBasic = useCallback(
    (params: BasicParams) =>
      commitEffect('color.basic', basicEffectIdRef, { ...params }, 'adjust basic color correction'),
    [commitEffect],
  );
  const commitKey = useCallback(
    (params: KeyParams) => commitEffect('key.ultra', keyEffectIdRef, { ...params }, 'adjust Ultra Key'),
    [commitEffect],
  );

  return {
    loading,
    error,
    basicParams,
    hasBasicEffect: basicEffect !== null,
    keyParams,
    hasKeyEffect: keyEffect !== null,
    commitBasic,
    commitKey,
  };
}
