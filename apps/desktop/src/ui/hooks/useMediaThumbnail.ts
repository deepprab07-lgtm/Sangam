/**
 * Poster frames for the media browser.
 *
 * Thumbnails are cached on disk host-side, but a 60-item grid would still
 * fire 60 requests at once, so this hook shares one in-memory cache and one
 * FIFO queue across every mounted card: at most CONCURRENCY renders are in
 * flight, and a media id already fetched resolves instantly on re-mount
 * (switching workspaces, filtering, resorting).
 */

import { useEffect, useState } from 'react';
import { invoke } from '../api.ts';

const CONCURRENCY = 3;

const cache = new Map<string, string>();
const inFlight = new Map<string, Promise<string>>();
const queue: Array<() => void> = [];
let active = 0;

function pump(): void {
  while (active < CONCURRENCY && queue.length > 0) {
    const next = queue.shift();
    if (next === undefined) return;
    active += 1;
    next();
  }
}

/** Test seam: the grid tests assert on request ordering, not on stale state. */
export function clearThumbnailCache(): void {
  cache.clear();
  inFlight.clear();
  queue.length = 0;
  active = 0;
}

export function fetchThumbnail(mediaId: string, width: number): Promise<string> {
  const key = `${mediaId}@${width}`;
  const hit = cache.get(key);
  if (hit !== undefined) return Promise.resolve(hit);
  const pending = inFlight.get(key);
  if (pending !== undefined) return pending;

  const promise = new Promise<string>((resolve, reject) => {
    queue.push(() => {
      invoke('get_media_thumbnail', { mediaId, width })
        .then((res) => {
          const url = `data:image/png;base64,${res.pngBase64}`;
          cache.set(key, url);
          resolve(url);
        })
        .catch(reject)
        .finally(() => {
          active -= 1;
          inFlight.delete(key);
          pump();
        });
    });
    pump();
  });
  inFlight.set(key, promise);
  return promise;
}

/**
 * `null` while loading or unavailable — callers show the kind icon instead.
 * Audio and virtual media never have a poster frame, so skip the round trip.
 */
export function useMediaThumbnail(mediaId: string, kind: string, width = 320): string | null {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    if (kind === 'audio' || kind === 'adjustment' || kind === 'text') {
      setSrc(null);
      return;
    }
    let cancelled = false;
    fetchThumbnail(mediaId, width)
      .then((url) => {
        if (!cancelled) setSrc(url);
      })
      .catch(() => {
        if (!cancelled) setSrc(null);
      });
    return () => {
      cancelled = true;
    };
  }, [mediaId, kind, width]);
  return src;
}
