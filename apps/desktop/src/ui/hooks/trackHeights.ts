/**
 * Track height presets — small / medium / large per track (Doc 01 §4.12), so
 * a user can open up the audio track they are working on and see its
 * waveform without every other lane eating the window.
 *
 * **View state, not document state, and deliberately so.** The `.sangam` file
 * is the edit; a row height changes nothing about the picture, the sound or
 * the timing, and putting it in the document would mean every drag of a lane
 * edge dirties the project, lands in the undo log, and shows up as a change
 * to anyone else opening the file. That is the same test the marks decision
 * used, run the other way: sequence in/out marks live in the document because
 * an `insert_edit` issued by Claude has to read them, and a reload must not
 * move where the next insert lands. Nothing reads a track height but the
 * panel drawing the row.
 *
 * It is not a user preference either (prefs.ts), because it belongs to a
 * PROJECT's tracks: "A2 is tall" is meaningless in the next project. So it
 * lives in localStorage keyed by project id + track id — the same
 * best-effort, never-fatal storage prefs.ts uses. A locked-down environment
 * loses the memory of the height, not the ability to set one.
 */

import { useCallback, useEffect, useState } from 'react';

export const TRACK_HEIGHTS = ['small', 'medium', 'large'] as const;

export type TrackHeight = (typeof TRACK_HEIGHTS)[number];

/** Row height in px per preset and track kind (audio rows start shorter). */
export const TRACK_HEIGHT_PX: Record<'video' | 'audio', Record<TrackHeight, number>> = {
  video: { small: 30, medium: 48, large: 96 },
  audio: { small: 26, medium: 40, large: 88 },
};

const KEY_PREFIX = 'sangam.trackHeights.';

/** Fired when a height changes, so two timeline instances stay in step. */
export const TRACK_HEIGHTS_EVENT = 'sangam:track-heights-changed';

function keyFor(projectId: string): string {
  return `${KEY_PREFIX}${projectId}`;
}

export function readTrackHeights(projectId: string): Record<string, TrackHeight> {
  try {
    const raw = globalThis.localStorage?.getItem(keyFor(projectId));
    if (raw === null || raw === undefined) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return {};
    const out: Record<string, TrackHeight> = {};
    for (const [trackId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if ((TRACK_HEIGHTS as readonly string[]).includes(value as string)) {
        out[trackId] = value as TrackHeight;
      }
    }
    return out;
  } catch {
    // Unreadable storage means default heights, never a broken timeline.
    return {};
  }
}

function writeTrackHeights(projectId: string, heights: Record<string, TrackHeight>): void {
  try {
    globalThis.localStorage?.setItem(keyFor(projectId), JSON.stringify(heights));
  } catch {
    // Heights just don't persist.
  }
  globalThis.dispatchEvent?.(new CustomEvent(TRACK_HEIGHTS_EVENT));
}

/** The next preset in the small → medium → large → small cycle. */
export function nextTrackHeight(current: TrackHeight): TrackHeight {
  const i = TRACK_HEIGHTS.indexOf(current);
  return TRACK_HEIGHTS[(i + 1) % TRACK_HEIGHTS.length]!;
}

export interface TrackHeightsApi {
  heightOf: (trackId: string) => TrackHeight;
  pxOf: (trackId: string, kind: 'video' | 'audio') => number;
  setHeight: (trackId: string, height: TrackHeight) => void;
  cycle: (trackId: string) => void;
}

export function useTrackHeights(projectId: string | null): TrackHeightsApi {
  const [heights, setHeights] = useState<Record<string, TrackHeight>>({});

  useEffect(() => {
    if (projectId === null) {
      setHeights({});
      return;
    }
    const load = (): void => setHeights(readTrackHeights(projectId));
    load();
    globalThis.addEventListener?.(TRACK_HEIGHTS_EVENT, load);
    return () => globalThis.removeEventListener?.(TRACK_HEIGHTS_EVENT, load);
  }, [projectId]);

  const heightOf = useCallback(
    (trackId: string): TrackHeight => heights[trackId] ?? 'medium',
    [heights],
  );

  const setHeight = useCallback(
    (trackId: string, height: TrackHeight): void => {
      if (projectId === null) return;
      const next = { ...readTrackHeights(projectId), [trackId]: height };
      setHeights(next);
      writeTrackHeights(projectId, next);
    },
    [projectId],
  );

  return {
    heightOf,
    pxOf: (trackId, kind) => TRACK_HEIGHT_PX[kind][heightOf(trackId)],
    setHeight,
    cycle: (trackId) => setHeight(trackId, nextTrackHeight(heightOf(trackId))),
  };
}
