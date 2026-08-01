/**
 * App-level state: the active project's timeline summary, selection, playhead,
 * and refresh plumbing. Deliberately small — the document of record lives in
 * the engine host; the UI holds only a summary + view state, and re-fetches
 * after every mutation (matching how the Claude panel and MCP clients see the
 * project).
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { TimelineSummary } from '@sangam/engine';
import { ApiError, invoke } from './api.ts';

export interface ProjectState {
  summary: TimelineSummary | null;
  /** Playhead in seconds. */
  playhead: number;
  /**
   * Every selected clip, in click order. Real trimming, moving and deleting
   * work on a SET, and `get_selection` has always reported an array for
   * exactly this reason (HostSelection in host/handlers.ts).
   */
  selectedClipIds: string[];
  /**
   * The PRIMARY selection: the last clip clicked, or null. Kept alongside the
   * array because the single-clip panels (Color, Motion, Templates) are asking
   * a genuinely singular question — "which clip am I grading?" — and a
   * `selectedClipIds[0]` in each of them would be the same answer written
   * five times, with five chances to pick a different member of the set.
   */
  selectedClipId: string | null;
  tool: 'select' | 'razor' | 'slip' | 'slide';
  snap: boolean;
  /** Timeline zoom, in pixels per second. */
  zoom: number;
  /**
   * The bin item acting as the SOURCE for three-point edits (Premiere's
   * source monitor clip). View state, unlike the sequence in/out marks, which
   * live in the document (summary.marks) because they are part of the edit.
   */
  sourceMediaId: string | null;
  /** Monotonic counter bumped after every mutation; viewers re-render frames off it. */
  revision: number;
  /**
   * True when the engine host itself is unreachable (fetch/proxy failure) —
   * distinct from "host up, no project open" (summary null, hostDown false).
   * The app shell shows a setup banner off this.
   */
  hostDown: boolean;
}

interface ProjectApi extends ProjectState {
  refresh: () => Promise<void>;
  mutate: <T>(fn: () => Promise<T>) => Promise<T>;
  setPlayhead: (seconds: number) => void;
  /** Replace the whole selection with one clip (or clear it). */
  setSelectedClipId: (id: string | null) => void;
  setSelectedClipIds: (ids: string[]) => void;
  /** Cmd/Ctrl-click: add or remove one clip, keeping the rest. */
  toggleSelectedClipId: (id: string) => void;
  setTool: (tool: 'select' | 'razor' | 'slip' | 'slide') => void;
  setSnap: (snap: boolean) => void;
  setZoom: (pxPerSec: number) => void;
  setSourceMediaId: (id: string | null) => void;
}

const ProjectContext = createContext<ProjectApi | null>(null);

export function ProjectProvider({ children }: { children: ReactNode }) {
  const [summary, setSummary] = useState<TimelineSummary | null>(null);
  const [playhead, setPlayhead] = useState(0);
  const [selectedClipIds, setSelectedClipIds] = useState<string[]>([]);
  const [tool, setTool] = useState<'select' | 'razor' | 'slip' | 'slide'>('select');
  const [snap, setSnap] = useState(true);
  const [zoom, setZoom] = useState(80);
  const [sourceMediaId, setSourceMediaId] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [hostDown, setHostDown] = useState(false);
  const refreshing = useRef(false);
  const hostDownRef = useRef(false);

  // The primary is the LAST clip clicked: shift-extending a range and then
  // opening the Color workspace should grade the clip you just touched.
  const selectedClipId = selectedClipIds.at(-1) ?? null;

  const setSelectedClipId = useCallback((id: string | null) => {
    setSelectedClipIds(id === null ? [] : [id]);
  }, []);

  const toggleSelectedClipId = useCallback((id: string) => {
    setSelectedClipIds((cur) => (cur.includes(id) ? cur.filter((c) => c !== id) : [...cur, id]));
  }, []);

  const markHost = useCallback((down: boolean) => {
    hostDownRef.current = down;
    setHostDown(down);
  }, []);

  const refresh = useCallback(async () => {
    if (refreshing.current) return;
    refreshing.current = true;
    try {
      const next = await invoke('get_summary', {});
      setSummary(next);
      setRevision((r) => r + 1);
      markHost(false);
    } catch (err) {
      // An ApiError means the host answered (e.g. no project open yet — the
      // empty states handle it); anything else is a transport failure, i.e.
      // the host process itself isn't reachable.
      setSummary(null);
      markHost(!(err instanceof ApiError));
    } finally {
      refreshing.current = false;
    }
  }, [markHost]);

  const mutate = useCallback(
    async <T,>(fn: () => Promise<T>): Promise<T> => {
      const out = await fn();
      await refresh();
      return out;
    },
    [refresh],
  );

  useEffect(() => {
    void refresh();
  }, [refresh]);

  /**
   * Report what the user has selected to the host, so `get_selection` can
   * answer "make THIS clip brighter" (see HostSelection in host/handlers.ts
   * for why selection lives there rather than in the document or here).
   *
   * Debounced because the playhead moves on every frame of a scrub, and the
   * report is best-effort: a host that is down or has no project open must
   * never turn a click into a visible error.
   */
  useEffect(() => {
    const timer = window.setTimeout(() => {
      void invoke('set_selection', {
        selectedClipIds,
        playheadSeconds: playhead,
        sourceMediaId,
      }).catch(() => {
        /* best-effort: get_selection truthfully reports "not reported yet" */
      });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [selectedClipIds, playhead, sourceMediaId]);

  // Watch for changes made by OTHER clients of the engine host — Claude
  // Desktop over MCP, scripts, a second window. seq bumps mean the document
  // changed (refresh the summary); visionSeq bumps mean someone rendered a
  // frame (surface the "Claude is viewing this frame" chip).
  const lastSeq = useRef<number | null>(null);
  const lastVisionSeq = useRef<number | null>(null);
  useEffect(() => {
    let cancelled = false;
    const tick = async () => {
      try {
        const s = await invoke('poll_state', {});
        if (cancelled) return;
        if (hostDownRef.current) {
          // Host just came (back) up — resync the summary and drop the banner.
          markHost(false);
          void refresh();
        }
        if (lastSeq.current !== null && s.seq !== lastSeq.current) {
          void refresh();
        }
        if (lastVisionSeq.current !== null && s.visionSeq !== lastVisionSeq.current) {
          window.dispatchEvent(new CustomEvent('sangam:claude-viewed-frame', { detail: { external: true } }));
        }
        lastSeq.current = s.seq;
        lastVisionSeq.current = s.visionSeq;
      } catch (err) {
        if (cancelled) return;
        // ApiError = host answered (e.g. no project open); a host answering
        // while the banner is up means it recovered — resync. Transport
        // failures keep (or raise) the banner; polling continues quietly.
        const down = !(err instanceof ApiError);
        if (hostDownRef.current && !down) void refresh();
        markHost(down);
      }
    };
    const interval = window.setInterval(() => void tick(), 2000);
    void tick();
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [refresh, markHost]);

  const value = useMemo<ProjectApi>(
    () => ({
      summary,
      playhead,
      selectedClipIds,
      selectedClipId,
      tool,
      snap,
      zoom,
      sourceMediaId,
      revision,
      hostDown,
      refresh,
      mutate,
      setPlayhead,
      setSelectedClipId,
      setSelectedClipIds,
      toggleSelectedClipId,
      setTool,
      setSnap,
      setZoom,
      setSourceMediaId,
    }),
    [
      summary,
      playhead,
      selectedClipIds,
      selectedClipId,
      tool,
      snap,
      zoom,
      sourceMediaId,
      revision,
      hostDown,
      refresh,
      mutate,
      setSelectedClipId,
      toggleSelectedClipId,
    ],
  );

  return <ProjectContext.Provider value={value}>{children}</ProjectContext.Provider>;
}

export function useProject(): ProjectApi {
  const ctx = useContext(ProjectContext);
  if (!ctx) throw new Error('useProject outside ProjectProvider');
  return ctx;
}
