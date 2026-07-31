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
import { invoke } from './api.ts';

export interface ProjectState {
  summary: TimelineSummary | null;
  /** Playhead in seconds. */
  playhead: number;
  selectedClipId: string | null;
  tool: 'select' | 'razor';
  snap: boolean;
  /** Timeline zoom, in pixels per second. */
  zoom: number;
  /** In/out marks on the timeline ruler, seconds (null = unset). */
  markIn: number | null;
  markOut: number | null;
  /** Monotonic counter bumped after every mutation; viewers re-render frames off it. */
  revision: number;
}

interface ProjectApi extends ProjectState {
  refresh: () => Promise<void>;
  mutate: <T>(fn: () => Promise<T>) => Promise<T>;
  setPlayhead: (seconds: number) => void;
  setSelectedClipId: (id: string | null) => void;
  setTool: (tool: 'select' | 'razor') => void;
  setSnap: (snap: boolean) => void;
  setZoom: (pxPerSec: number) => void;
  setMarkIn: (seconds: number | null) => void;
  setMarkOut: (seconds: number | null) => void;
}

const ProjectContext = createContext<ProjectApi | null>(null);

export function ProjectProvider({ children }: { children: ReactNode }) {
  const [summary, setSummary] = useState<TimelineSummary | null>(null);
  const [playhead, setPlayhead] = useState(0);
  const [selectedClipId, setSelectedClipId] = useState<string | null>(null);
  const [tool, setTool] = useState<'select' | 'razor'>('select');
  const [snap, setSnap] = useState(true);
  const [zoom, setZoom] = useState(80);
  const [markIn, setMarkIn] = useState<number | null>(null);
  const [markOut, setMarkOut] = useState<number | null>(null);
  const [revision, setRevision] = useState(0);
  const refreshing = useRef(false);

  const refresh = useCallback(async () => {
    if (refreshing.current) return;
    refreshing.current = true;
    try {
      const next = await invoke('get_summary', {});
      setSummary(next);
      setRevision((r) => r + 1);
    } catch {
      // No project open yet — the empty state handles it.
      setSummary(null);
    } finally {
      refreshing.current = false;
    }
  }, []);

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

  const value = useMemo<ProjectApi>(
    () => ({
      summary,
      playhead,
      selectedClipId,
      tool,
      snap,
      zoom,
      markIn,
      markOut,
      revision,
      refresh,
      mutate,
      setPlayhead,
      setSelectedClipId,
      setTool,
      setSnap,
      setZoom,
      setMarkIn,
      setMarkOut,
    }),
    [summary, playhead, selectedClipId, tool, snap, zoom, markIn, markOut, revision, refresh, mutate],
  );

  return <ProjectContext.Provider value={value}>{children}</ProjectContext.Provider>;
}

export function useProject(): ProjectApi {
  const ctx = useContext(ProjectContext);
  if (!ctx) throw new Error('useProject outside ProjectProvider');
  return ctx;
}
