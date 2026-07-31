/**
 * The program monitor's frame loop: draft-quality frames while the playhead
 * is moving, then one full-quality frame after it settles (300 ms). Requests
 * are single-flight — while one get_frame is in the air, only the LATEST wish
 * is kept, so scrubbing never queues a backlog of stale renders.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '../api.ts';
import { describeError } from './errors.ts';

export interface ProgramFrame {
  /** data: URI ready for an <img src>. */
  src: string;
  widthPx: number;
  heightPx: number;
  atSeconds: number;
  quality: 'draft' | 'full';
}

interface FrameWish {
  at: number;
  width: number;
  quality: 'draft' | 'full';
}

export function useProgramFrame(options: {
  /** Playhead, seconds. */
  at: number;
  /** Rendered frame width in pixels. */
  width: number;
  /** Store revision — bumping it re-renders the frame after mutations. */
  revision: number;
  /** false pauses the loop entirely (e.g. while a preview mp4 is playing). */
  enabled: boolean;
  settleMs?: number;
}): { frame: ProgramFrame | null; error: string | null; loading: boolean } {
  const { at, width, revision, enabled } = options;
  const settleMs = options.settleMs ?? 300;
  const [frame, setFrame] = useState<ProgramFrame | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const busyRef = useRef(false);
  const wishRef = useRef<FrameWish | null>(null);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const pump = useCallback(async (): Promise<void> => {
    if (busyRef.current) return;
    const wish = wishRef.current;
    if (!wish) return;
    wishRef.current = null;
    busyRef.current = true;
    setLoading(true);
    try {
      const res = await invoke('get_frame', {
        at: wish.at,
        width: wish.width,
        quality: wish.quality,
        source: 'ui',
      });
      if (aliveRef.current) {
        setFrame({
          src: `data:image/png;base64,${res.pngBase64}`,
          widthPx: res.widthPx,
          heightPx: res.heightPx,
          atSeconds: res.atSeconds,
          quality: wish.quality,
        });
        setError(null);
      }
    } catch (err) {
      if (aliveRef.current) setError(describeError(err));
    } finally {
      busyRef.current = false;
      if (aliveRef.current) {
        if (wishRef.current) void pump();
        else setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    wishRef.current = { at, width, quality: 'draft' };
    void pump();
    const timer = window.setTimeout(() => {
      wishRef.current = { at, width, quality: 'full' };
      void pump();
    }, settleMs);
    return () => window.clearTimeout(timer);
  }, [at, width, revision, enabled, settleMs, pump]);

  return { frame, error, loading };
}
