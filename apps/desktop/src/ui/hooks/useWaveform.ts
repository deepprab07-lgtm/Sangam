/**
 * Timeline waveform strips: get_waveform is cached host-side per media+size
 * (cache/waveforms/<mediaId>_<w>x<h>_<from>-<to>.png), and this hook adds a
 * module-level cache on top so repeated ClipChip mounts (re-renders, drag,
 * zoom) never re-issue the same request. Errors (e.g. "no_audio" for media
 * with no audio stream) resolve to `null` — a silent fallback, not a thrown
 * error the chip has to handle.
 */

import { useEffect, useState } from 'react';
import { invoke } from '../api.ts';

const WIDTH = 1024;
const HEIGHT = 48;

/** mediaId -> data URL, or null if the media has no audio / the fetch failed. */
const cache = new Map<string, string | null>();
/** mediaId -> in-flight fetch, so concurrent mounts share one invoke() call. */
const inflight = new Map<string, Promise<string | null>>();

function fetchWaveform(mediaId: string): Promise<string | null> {
  const existing = inflight.get(mediaId);
  if (existing) return existing;
  const promise = invoke('get_waveform', { mediaId, width: WIDTH, height: HEIGHT })
    .then((res) => `data:image/png;base64,${res.pngBase64}`)
    .catch(() => null)
    .then((result) => {
      cache.set(mediaId, result);
      inflight.delete(mediaId);
      return result;
    });
  inflight.set(mediaId, promise);
  return promise;
}

/**
 * Returns a data: URL for the media's waveform strip, or null while loading /
 * when there is nothing to show (no mediaId, no audio, or a failed fetch).
 */
export function useWaveform(mediaId: string | null): string | null {
  const [url, setUrl] = useState<string | null>(
    mediaId !== null && cache.has(mediaId) ? (cache.get(mediaId) ?? null) : null,
  );

  useEffect(() => {
    if (mediaId === null) {
      setUrl(null);
      return;
    }
    if (cache.has(mediaId)) {
      setUrl(cache.get(mediaId) ?? null);
      return;
    }
    let cancelled = false;
    void fetchWaveform(mediaId).then((result) => {
      if (!cancelled) setUrl(result);
    });
    return () => {
      cancelled = true;
    };
  }, [mediaId]);

  return url;
}
