/**
 * The project's media pool, re-fetched after every mutation (keyed off the
 * store revision). Shared by the bin (list + import) and the timeline (clip
 * chips label themselves with the media file's basename).
 */

import { useEffect, useMemo, useState } from 'react';
import { invoke } from '../api.ts';
import { useProject } from '../store.tsx';
import { describeError } from './errors.ts';

export interface MediaListItem {
  id: string;
  path: string;
  /** Basename of path — the display name. */
  name: string;
  kind: string;
  durationSeconds: number;
  hasAudio: boolean;
  /** True when a 720p scrubbing proxy has been generated (make_proxy). */
  hasProxy: boolean;
  /**
   * False when the file is GONE — a renamed folder, a new drive letter, a
   * project handed over without its footage. Checked at call time rather than
   * stored, so plugging the drive back in fixes it without an edit.
   */
  online: boolean;
  sizeBytes?: number;
  width?: number;
  height?: number;
}

export function baseName(path: string): string {
  const parts = path.split(/[\\/]/);
  const last = parts.pop();
  return last === undefined || last === '' ? path : last;
}

export function useMediaList(): {
  items: MediaListItem[];
  byId: Map<string, MediaListItem>;
  error: string | null;
} {
  const { summary, revision } = useProject();
  const [items, setItems] = useState<MediaListItem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const hasProject = summary !== null;

  useEffect(() => {
    let cancelled = false;
    if (!hasProject) {
      setItems([]);
      return;
    }
    invoke('list_media', {})
      .then((res) => {
        if (cancelled) return;
        setItems(
          res.media.map((m) => ({
            id: m.id,
            path: m.path,
            name: baseName(m.path),
            kind: m.kind,
            durationSeconds: m.durationSeconds,
            hasAudio: m.hasAudio,
            hasProxy: m.hasProxy,
            // `?? true` so a host that predates the field does not paint the
            // whole bin red.
            online: m.online ?? true,
            ...(m.sizeBytes !== undefined ? { sizeBytes: m.sizeBytes } : {}),
            ...(m.width !== undefined ? { width: m.width } : {}),
            ...(m.height !== undefined ? { height: m.height } : {}),
          })),
        );
        setError(null);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(describeError(err));
      });
    return () => {
      cancelled = true;
    };
  }, [hasProject, revision]);

  const byId = useMemo(() => new Map(items.map((item) => [item.id, item])), [items]);
  return { items, byId, error };
}
