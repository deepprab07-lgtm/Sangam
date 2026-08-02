/**
 * The Premiere-grammar timeline (Doc 04 §3.1 + §5): ruler with fps-derived
 * ticks, sticky track headers, clip chips, red playhead. Every interaction
 * commits a REAL apply_edits op and re-fetches the summary — the UI drives
 * the engine through the same command API Claude uses. Zero animation on the
 * timeline; positions update instantly.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  ArrowLeftToLine,
  ArrowRightToLine,
  BetweenVerticalStart,
  ChevronsLeftRight,
  Flag,
  Layers,
  Link2,
  Link2Off,
  LocateFixed,
  Magnet,
  MousePointer2,
  MoveHorizontal,
  Plus,
  Replace,
  Scissors,
  Tag,
  Trash2,
  Undo2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { TimelineSummary } from '@sangam/engine';
import { invoke } from '../api.ts';
import type { WireEditOp } from '../../shared/commands.ts';
import { useProject } from '../store.tsx';
import { useMediaList } from '../hooks/useMediaList.ts';
import { useEditorKeys } from '../hooks/useEditorKeys.ts';
import { useShortcutsEnabled } from '../keyboardShortcuts.ts';
import { snapClipStart, snapPoint, type SnapContext } from '../hooks/snapping.ts';
import {
  clipsInMarquee,
  marqueeRect,
  marqueeSelection,
  type MarqueeRect,
  type MarqueeRow,
} from '../hooks/marquee.ts';
import { planMultiTrim, trimDeltaBounds, type TrimTarget } from '../hooks/trimOps.ts';
import { useTrackHeights } from '../hooks/trackHeights.ts';
import { describeError, describeIssues } from '../hooks/errors.ts';
import { useT, type StringKey, type Translator } from '../i18n.ts';
import { formatPosition, formatTimecode, parseFps } from '../components/Timecode.tsx';
import { ClipChip } from '../components/ClipChip.tsx';
import { TrackHeader, type TrackMixerProps } from '../components/TrackHeader.tsx';
import { TransitionControls, TRANSITION_KIND_LABELS } from '../components/TransitionControls.tsx';
import { CropControls } from '../components/CropControls.tsx';
import { MatteControls, type MatteMode } from '../components/MatteControls.tsx';
import { SpeedControls } from '../components/SpeedControls.tsx';
import './panels.css';

type SummaryTrack = TimelineSummary['tracks'][number];
type SummaryClip = SummaryTrack['clips'][number];
type SummaryTransition = TimelineSummary['transitions'][number];
type SummaryMarker = NonNullable<TimelineSummary['markers']>[number];

const HEADER_W = 132;
const RULER_H = 26;
const MIN_ZOOM = 4;
const MAX_ZOOM = 800;
const SNAP_PX = 8;
const DRAG_START_PX = 3;
const MARKERS_H = 18;

/**
 * Marker swatches. Red is absent on purpose: Doc 04 gives red to the
 * playhead, primary actions and Claude presence, so a marker never wears it
 * (the document's MARKER_COLORS enum draws the same line).
 */
const MARKER_HEX: Record<string, string> = {
  white: '#E8EAED',
  cyan: '#5AC8D8',
  green: '#7BC67E',
  yellow: '#E5C05A',
  orange: '#E08B4A',
  purple: '#A78BD0',
  blue: '#5A8FE5',
};

const round3 = (n: number): number => Math.round(n * 1000) / 1000;

/** A drag delta as it reads in the toolbar: always signed, two decimals. */
const signed = (n: number): string => `${n >= 0 ? '+' : ''}${n.toFixed(2)}`;

/**
 * Where a marker sits on the RULER. A sequence marker stores sequence time; a
 * clip marker stores clip-relative time and the summary derives the sequence
 * position, so a ripple upstream moves the flag without touching the marker.
 */
const markerAt = (marker: SummaryMarker): number => marker.sequenceSeconds ?? marker.atSeconds;

/**
 * Source-less layer kinds get a name on the chip instead of the virtual
 * media's path, which is just the word "text"/"shape"/"adjustment".
 */
const VIRTUAL_CLIP_LABEL_KEYS: Record<string, StringKey> = {
  adjustment: 'timeline.layer.adjustment',
  text: 'timeline.layer.text',
  shape: 'timeline.layer.shape',
};

/** Track-height sizes the header cycles through, as catalogue keys. */
const HEIGHT_KEYS: Record<string, StringKey> = {
  small: 'track.height.small',
  medium: 'track.height.medium',
  large: 'track.height.large',
};

type DragMode = 'move' | 'trim-in' | 'trim-out' | 'slip' | 'slide';

interface DragState {
  mode: DragMode;
  clipId: string;
  trackId: string;
  startSec: number;
  durSec: number;
  originX: number;
  ghostStart: number;
  ghostDur: number;
  moved: boolean;
  /** Signed drag delta in seconds (slip/slide feedback + commit payload). */
  deltaSec: number;
  /** Delta clamp computed at drag start (slip: source handles; slide: neighbor room). */
  minDelta: number;
  maxDelta: number;
  /**
   * Every clip whose matching edge travels with the one being dragged (a trim
   * of a multi-selection). One entry — the grabbed clip — for an ordinary
   * single-clip trim; empty for the other modes.
   */
  trimTargets: TrimTarget[];
  /** The drag asked for more delta than the whole set could take. */
  limited: boolean;
  /** Break linked A/V for this gesture only (Alt), captured at drag start. */
  unlinked: boolean;
}

interface RulerTick {
  t: number;
  major: boolean;
  label?: string;
}

/**
 * A ruler label.
 *
 * With no sequence start timecode this stays the compact elapsed form
 * (`2:30`), which is what a creator cutting a Short wants to read. With one,
 * it becomes real timecode minus the frames — a ruler saying `0:05` while the
 * playhead says `01:00:05:00` is two different clocks on one screen, and the
 * frames would double the label's width for a tick that always lands on `:00`.
 */
function formatRulerLabel(t: number, fps: number, start?: string | undefined): string {
  if (start !== undefined) return formatPosition(t, fps, start).replace(/[:;]\d+$/, '');
  const total = Math.round(t);
  const s = total % 60;
  const m = Math.floor(total / 60) % 60;
  const h = Math.floor(total / 3600);
  const p = (n: number): string => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${p(m)}:${p(s)}` : `${m}:${p(s)}`;
}

/** Major ticks labelled every >=64px; minor ticks (frames when zoomed in) every >=6px. */
function buildTicks(
  contentSec: number,
  pxPerSec: number,
  fps: number,
  startTimecode?: string | undefined,
): RulerTick[] {
  const majorSteps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
  const major = majorSteps.find((s) => s * pxPerSec >= 64) ?? 600;
  const minorCandidates = [1 / fps, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60];
  const minor = minorCandidates.find((s) => s * pxPerSec >= 6 && s < major);

  const ticks: RulerTick[] = [];
  for (let i = 0; i * major <= contentSec + 1e-9 && ticks.length < 2000; i++) {
    const t = i * major;
    ticks.push({ t, major: true, label: formatRulerLabel(t, fps, startTimecode) });
  }
  if (minor !== undefined) {
    for (let i = 0; i * minor <= contentSec && ticks.length < 6000; i++) {
      const t = i * minor;
      const nearestMajor = Math.round(t / major) * major;
      if (Math.abs(t - nearestMajor) < 1e-6) continue;
      ticks.push({ t, major: false });
    }
  }
  return ticks;
}

export function Timeline() {
  const t = useT();
  const shortcutsEnabled = useShortcutsEnabled();
  const {
    summary,
    playhead,
    setPlayhead,
    selectedClipId,
    selectedClipIds,
    setSelectedClipId,
    setSelectedClipIds,
    toggleSelectedClipId,
    tool,
    setTool,
    snap,
    setSnap,
    zoom,
    setZoom,
    sourceMediaId,
    mutate,
  } = useProject();
  const { byId: mediaById } = useMediaList();
  const trackHeights = useTrackHeights(summary?.projectId ?? null);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  /** Row elements, for the marquee's vertical hit test (measured at drag start). */
  const rowRefs = useRef(new Map<string, HTMLDivElement>());
  const [marquee, setMarquee] = useState<MarqueeRect | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const suppressClickRef = useRef(false);
  const [drag, setDrag] = useState<DragState | null>(null);
  const [issue, setIssue] = useState<string | null>(null);
  /** Marker being renamed inline (double-click), and its draft text. */
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [selectedTransitionId, setSelectedTransitionId] = useState<string | null>(null);
  /** Media being dragged out of the bin (broadcast on 'sangam:media-drag'). */
  const dragMediaRef = useRef<{ mediaId: string; kind: string; name: string; durationSeconds: number } | null>(null);
  const [mediaDrop, setMediaDrop] = useState<{ trackId: string; start: number; dur: number } | null>(null);

  const fps = parseFps(summary?.settings.fps);
  const frameSec = 1 / fps;
  const duration = summary?.durationSeconds ?? 0;
  const contentSec = Math.max(duration + 4, 12);
  const lanesWidth = Math.ceil(contentSec * zoom);
  const contentWidth = HEADER_W + lanesWidth;

  const displayTracks = useMemo<SummaryTrack[]>(() => {
    if (summary === null) return [];
    const video = summary.tracks.filter((track) => track.kind === 'video');
    const audio = summary.tracks.filter((track) => track.kind === 'audio');
    // Premiere stacking: topmost video track first, then audio going down.
    return [...video].reverse().concat(audio);
  }, [summary]);

  const startTimecode = summary?.settings.startTimecode;
  const [editingStart, setEditingStart] = useState(false);
  const [startDraft, setStartDraft] = useState('00:00:00:00');
  const [startError, setStartError] = useState<string | null>(null);

  /**
   * Set the sequence's start timecode, or clear it back to zero.
   *
   * The engine validates against THIS sequence's rate — at 29.97 drop frame,
   * `00:01:00;00` is a label that does not exist — so the refusal is shown
   * here rather than guessed at. An empty box means "no offset", which is what
   * a creator cutting a Short wants and is not the same as 00:00:00:00 being
   * unset in the document.
   */
  const commitStartTimecode = async (): Promise<void> => {
    const value = startDraft.trim();
    setStartError(null);
    const seqId = summary?.sequenceId;
    if (seqId === undefined) return;
    const ok = await applyOps(
      [
        {
          op: 'set_sequence_props',
          sequence: seqId,
          startTimecode: value === '' || value === '00:00:00:00' ? null : value,
        },
      ],
      'set sequence start timecode',
    );
    if (ok) setEditingStart(false);
    else setStartError(t('timeline.startTimecode.bad'));
  };
  const ticks = useMemo(
    () => buildTicks(contentSec, zoom, fps, startTimecode),
    [contentSec, zoom, fps, startTimecode],
  );

  // Markers and in/out marks are DOCUMENT state (formats' doc.markers /
  // doc.marks), so they survive a reload and every client — the app, the
  // Claude panel, Claude Desktop over MCP — sees the same ones.
  const markers = useMemo<SummaryMarker[]>(() => summary?.markers ?? [], [summary]);
  const markIn = summary?.marks?.inSeconds ?? null;
  const markOut = summary?.marks?.outSeconds ?? null;

  const isLocked = useCallback(
    (trackId: string): boolean => summary?.tracks.find((tr) => tr.id === trackId)?.locked === true,
    [summary],
  );

  /** The selected clip touches a next clip on its track exactly (a valid cut for add_transition). */
  const adjacentForSelectedClip = useMemo(() => {
    if (summary === null || selectedClipId === null) return null;
    for (const track of summary.tracks) {
      const idx = track.clips.findIndex((c) => c.id === selectedClipId);
      if (idx === -1) continue;
      const clip = track.clips[idx];
      const next = track.clips[idx + 1];
      if (clip && next && Math.abs(next.startSeconds - (clip.startSeconds + clip.durationSeconds)) < 1e-6) {
        return { fromClip: clip.id };
      }
      return null;
    }
    return null;
  }, [summary, selectedClipId]);

  const selectedTransition = useMemo<SummaryTransition | null>(() => {
    if (summary === null || selectedTransitionId === null) return null;
    return summary.transitions.find((tr) => tr.id === selectedTransitionId) ?? null;
  }, [summary, selectedTransitionId]);

  const selectedClip = useMemo<SummaryClip | null>(() => {
    if (summary === null || selectedClipId === null) return null;
    for (const track of summary.tracks) {
      const clip = track.clips.find((c) => c.id === selectedClipId);
      if (clip) return clip;
    }
    return null;
  }, [summary, selectedClipId]);

  /** Every selected clip with the track it sits on, in timeline order. */
  const selectedClips = useMemo<Array<{ clip: SummaryClip; trackId: string }>>(() => {
    if (summary === null || selectedClipIds.length === 0) return [];
    const out: Array<{ clip: SummaryClip; trackId: string }> = [];
    for (const track of summary.tracks) {
      for (const clip of track.clips) {
        if (selectedClipIds.includes(clip.id)) out.push({ clip, trackId: track.id });
      }
    }
    return out.sort((a, b) => a.clip.startSeconds - b.clip.startSeconds);
  }, [summary, selectedClipIds]);

  /** The link group of the primary selection, if it is in one. */
  const selectedLink = selectedClip?.link ?? null;

  /**
   * Layers the selection may be CUT BY (see MatteControls).
   *
   * Overlapping in time and on another video track, and not already matted
   * themselves — the engine refuses a chain, and a menu that offers a choice
   * the engine will reject is a menu that lies. Labelled with the track, since
   * "the layer above" is how everyone names a matte.
   */
  const matteCandidates = useMemo(() => {
    if (summary === null || selectedClip === null) return [];
    const start = selectedClip.startSeconds;
    const end = start + selectedClip.durationSeconds;
    const out: Array<{ id: string; label: string }> = [];
    for (const track of summary.tracks) {
      if (track.kind !== 'video') continue;
      for (const clip of track.clips) {
        if (clip.id === selectedClip.id) continue;
        if (clip.trackMatte !== undefined) continue;
        const cEnd = clip.startSeconds + clip.durationSeconds;
        if (cEnd <= start + 1e-6 || clip.startSeconds >= end - 1e-6) continue;
        const media = mediaById.get(clip.media);
        const name = media?.path.split(/[\\/]/).pop() ?? clip.media;
        out.push({ id: clip.id, label: `${track.name} · ${name}` });
      }
    }
    return out;
  }, [summary, selectedClip, mediaById]);

  /* ---------- command plumbing ---------- */

  const applyOps = useCallback(
    async (ops: WireEditOp[], description: string): Promise<boolean> => {
      setIssue(null);
      try {
        const res = await mutate(() => invoke('apply_edits', { ops, description }));
        if (!res.ok) {
          setIssue(describeIssues(res.issues));
          return false;
        }
        return true;
      } catch (err) {
        setIssue(describeError(err));
        return false;
      }
    },
    [mutate],
  );

  /* ---------- sequences (Doc 01 §4.12 nesting) ---------- */

  /**
   * Every timeline in this project. The summary describes ONE in full and
   * indexes the rest, so the strip is built from the index and the open one is
   * whichever the summary says it is — there is no second copy of "which
   * sequence am I in" in the UI to drift from the document.
   */
  const sequences = useMemo(() => summary?.sequences ?? [], [summary]);
  const sequenceNameById = useMemo(
    () => new Map(sequences.map((s) => [s.id, s.name])),
    [sequences],
  );

  const openSequence = useCallback(
    (id: string): void => {
      if (id === summary?.sequenceId) return;
      // The playhead and the selection are positions in the timeline you are
      // leaving; carrying them into another one would point at nothing.
      setSelectedClipIds([]);
      setSelectedTransitionId(null);
      setPlayhead(0);
      void applyOps([{ op: 'set_active_sequence', sequence: id }], `open sequence ${id}`);
    },
    [summary, applyOps, setSelectedClipIds, setPlayhead],
  );

  const newSequence = useCallback((): void => {
    const base = 'Sequence';
    const taken = new Set(sequences.map((s) => s.name.toLowerCase()));
    let name = base;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base} ${n}`;
    void applyOps([{ op: 'create_sequence', name }], `create sequence ${name}`);
  }, [sequences, applyOps]);

  const undoLast = useCallback(async (): Promise<void> => {
    setIssue(null);
    try {
      await mutate(() => invoke('undo', {}));
    } catch (err) {
      setIssue(describeError(err));
    }
  }, [mutate]);

  const deleteSelected = useCallback(
    async (ripple: boolean): Promise<void> => {
      if (selectedClips.length === 0) return;
      // Right to left: a ripple delete moves what follows, and deleting the
      // later clip first means every earlier op still names a live clip at a
      // position nothing has shifted yet.
      const ops: WireEditOp[] = [...selectedClips]
        .reverse()
        .map(({ clip }) => ({ op: 'delete_clip', clip: clip.id, ripple }));
      const ok = await applyOps(
        ops,
        `${ripple ? 'ripple delete' : 'delete'} ${ops.length} clip${ops.length === 1 ? '' : 's'}`,
      );
      if (ok) setSelectedClipId(null);
    },
    [selectedClips, applyOps, setSelectedClipId],
  );

  /** Link / unlink the selected set as one A/V unit. */
  const linkSelected = useCallback(
    (link: boolean): void => {
      const clips = selectedClipIds;
      if (link && clips.length < 2) {
        setIssue(t('timeline.err.linkNeedsTwo'));
        return;
      }
      if (clips.length === 0) return;
      void applyOps(
        [link ? { op: 'link_clips', clips } : { op: 'unlink_clips', clips }],
        link ? 'link clips' : 'unlink clips',
      );
    },
    [selectedClipIds, applyOps, t],
  );

  const razorAtPlayhead = useCallback((): void => {
    if (summary === null || selectedClipId === null) return;
    for (const track of summary.tracks) {
      const clip = track.clips.find((c) => c.id === selectedClipId);
      if (!clip) continue;
      const end = clip.startSeconds + clip.durationSeconds;
      if (playhead > clip.startSeconds && playhead < end) {
        void applyOps([{ op: 'split_clip', clip: clip.id, at: round3(playhead) }], 'razor at playhead');
      } else {
        setIssue(t('timeline.err.playheadNotInClip'));
      }
      return;
    }
  }, [summary, selectedClipId, playhead, applyOps, t]);

  /* ---------- markers, marks, three-point editing ---------- */

  const addMarkerAtPlayhead = useCallback((): void => {
    const at = round3(playhead);
    if (markers.some((m) => m.clip === undefined && Math.abs(m.atSeconds - at) < 1e-6)) {
      setIssue(t('timeline.err.markerHere'));
      return;
    }
    // The op DESCRIPTION stays English: it lands in the document history that
    // get_history serves to agents. The marker NAME is a label the user reads
    // on their own timeline and can rename, and nothing addresses a marker by
    // name (set_marker/remove_marker take ids), so it follows the UI language.
    void applyOps(
      [{ op: 'add_marker', time: at, name: t('timeline.markerName', { n: markers.length + 1 }) }],
      'add marker',
    );
  }, [playhead, markers, applyOps, t]);

  /**
   * A CLIP marker on the selected clip, stored clip-relative so a ripple
   * upstream leaves the note on the frame it describes.
   */
  const addClipMarkerAtPlayhead = useCallback((): void => {
    if (selectedClip === null) {
      setIssue(t('timeline.err.selectClipFirst'));
      return;
    }
    const rel = round3(playhead - selectedClip.startSeconds);
    if (rel < 0 || rel >= round3(selectedClip.durationSeconds)) {
      setIssue(t('timeline.err.playheadInsideClip'));
      return;
    }
    if (markers.some((m) => m.clip === selectedClip.id && Math.abs(m.atSeconds - rel) < 1e-6)) {
      setIssue(t('timeline.err.clipMarkerHere'));
      return;
    }
    void applyOps(
      [
        {
          op: 'add_marker',
          clip: selectedClip.id,
          time: rel,
          name: t('timeline.clipMarkerName', { n: markers.length + 1 }),
        },
      ],
      'add clip marker',
    );
  }, [selectedClip, playhead, markers, applyOps, t]);

  const removeMarker = useCallback(
    (id: string): void => {
      setRenaming((cur) => (cur?.id === id ? null : cur));
      void applyOps([{ op: 'remove_marker', marker: id }], 'remove marker');
    },
    [applyOps],
  );

  const commitRename = useCallback((): void => {
    const draft = renaming;
    setRenaming(null);
    if (draft === null) return;
    const name = draft.name.trim();
    const before = markers.find((m) => m.id === draft.id);
    if (name === '' || before === undefined || before.name === name) return;
    void applyOps([{ op: 'set_marker', marker: draft.id, name }], 'rename marker');
  }, [renaming, markers, applyOps]);

  const setMark = useCallback(
    (edge: 'in' | 'out'): void => {
      const at = round3(playhead);
      // An out mark that lands on or before the in mark is not a range; drop
      // the stale in mark rather than have the engine reject the whole op.
      const ops: WireEditOp[] =
        edge === 'in'
          ? [{ op: 'set_marks', in: at, ...(markOut !== null && markOut <= at ? { out: null } : {}) }]
          : [{ op: 'set_marks', out: at, ...(markIn !== null && markIn >= at ? { in: null } : {}) }];
      void applyOps(ops, `set mark ${edge}`);
    },
    [playhead, markIn, markOut, applyOps],
  );

  const clearMarks = useCallback((): void => {
    void applyOps([{ op: 'set_marks', in: null, out: null }], 'clear marks');
  }, [applyOps]);

  /** Media the three-point edits pull from: whatever is selected in the bin. */
  const sourceMedia = sourceMediaId === null ? undefined : mediaById.get(sourceMediaId);

  /**
   * Target track for a three-point edit. There is no track-targeting UI yet
   * (Doc 01 §4.12's V1..Vn targets), so the rule is: the selected clip's
   * track when its kind matches the source, otherwise the first track of the
   * matching kind.
   */
  const threePointTarget = useMemo<SummaryTrack | undefined>(() => {
    if (summary === null || sourceMedia === undefined) return undefined;
    const kind = sourceMedia.kind === 'audio' ? 'audio' : 'video';
    const selectedTrack = summary.tracks.find((tr) => tr.clips.some((c) => c.id === selectedClipId));
    if (selectedTrack && selectedTrack.kind === kind && selectedTrack.locked !== true) return selectedTrack;
    return summary.tracks.find((tr) => tr.kind === kind && tr.locked !== true);
  }, [summary, sourceMedia, selectedClipId]);

  const threePointEdit = useCallback(
    (op: 'insert_edit' | 'overwrite_edit'): void => {
      if (sourceMediaId === null) {
        setIssue(t('timeline.err.noSource'));
        return;
      }
      if (markIn === null) {
        setIssue(t('timeline.err.noIn'));
        return;
      }
      if (threePointTarget === undefined) {
        setIssue(t('timeline.err.noTrack'));
        return;
      }
      void applyOps(
        [{ op, track: threePointTarget.id, media: sourceMediaId }],
        op === 'insert_edit' ? 'insert edit' : 'overwrite edit',
      );
    },
    [sourceMediaId, markIn, threePointTarget, applyOps, t],
  );

  /* ---------- view helpers ---------- */

  const zoomBy = useCallback(
    (factor: number): void => {
      setZoom(Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom * factor)));
    },
    [zoom, setZoom],
  );

  const zoomFit = useCallback((): void => {
    const el = scrollRef.current;
    const viewport = el ? el.clientWidth : 0;
    if (duration <= 0 || viewport <= HEADER_W + 60) {
      setZoom(80);
      return;
    }
    setZoom(Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, (viewport - HEADER_W - 48) / duration)));
    if (el) el.scrollLeft = 0;
  }, [duration, setZoom]);

  const scrollToPlayhead = useCallback((): void => {
    const el = scrollRef.current;
    if (!el) return;
    const x = HEADER_W + playhead * zoom;
    el.scrollLeft = Math.max(0, x - el.clientWidth / 2);
  }, [playhead, zoom]);

  const timeAtClientX = useCallback(
    (clientX: number): number => {
      const canvas = canvasRef.current;
      if (!canvas) return 0;
      const rect = canvas.getBoundingClientRect();
      return Math.max(0, (clientX - rect.left - HEADER_W) / zoom);
    },
    [zoom],
  );

  const snapCtxFor = useCallback(
    (excludeClipId: string): SnapContext => {
      const edges: number[] = [];
      if (summary !== null) {
        for (const track of summary.tracks) {
          for (const clip of track.clips) {
            if (clip.id === excludeClipId) continue;
            edges.push(round3(clip.startSeconds), round3(clip.startSeconds + clip.durationSeconds));
          }
        }
      }
      return {
        edges,
        markers: markers.map((m) => round3(markerAt(m))),
        playhead,
        pxPerSec: zoom,
        thresholdPx: SNAP_PX,
      };
    },
    [summary, markers, playhead, zoom],
  );

  /* ---------- bin → timeline drop ---------- */

  useEffect(() => {
    const onMediaDrag = (e: Event): void => {
      dragMediaRef.current = (e as CustomEvent).detail;
      if (dragMediaRef.current === null) setMediaDrop(null);
    };
    window.addEventListener('sangam:media-drag', onMediaDrag);
    return () => window.removeEventListener('sangam:media-drag', onMediaDrag);
  }, []);

  /** Audio media wants an audio lane; video and stills want a video lane. */
  const laneKindFor = (mediaKind: string): 'video' | 'audio' => (mediaKind === 'audio' ? 'audio' : 'video');

  const dropStartAt = useCallback(
    (clientX: number): number => {
      const raw = timeAtClientX(clientX);
      if (!snap) return round3(raw);
      const res = snapPoint(raw, snapCtxFor(''));
      return round3(res.time);
    },
    [timeAtClientX, snap, snapCtxFor],
  );

  const laneDragOver = (track: SummaryTrack) => (e: ReactDragEvent<HTMLDivElement>): void => {
    const payload = dragMediaRef.current;
    if (payload === null || track.kind !== laneKindFor(payload.kind)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    setMediaDrop({ trackId: track.id, start: dropStartAt(e.clientX), dur: payload.durationSeconds });
  };

  /**
   * Dragging a file out of the bin is the "import into the timeline" gesture,
   * so a source with BOTH streams arrives as a linked pair — picture on the
   * video lane you dropped on, sound on an audio lane (created if there is
   * none). `linkAudio` is an ordinary op parameter, not a UI-only behaviour:
   * `apply_edits { op: 'add_clip', linkAudio: true }` does exactly this from
   * Claude, from a script and from the MCP server. Placing an already-audio
   * source, or one with no audio, ignores it (and says so in the warnings).
   */
  const laneDrop = (track: SummaryTrack) => (e: ReactDragEvent<HTMLDivElement>): void => {
    const raw = e.dataTransfer.getData('application/x-sangam-media');
    setMediaDrop(null);
    if (raw === '') return;
    e.preventDefault();
    const payload = JSON.parse(raw) as { mediaId: string; kind: string; name: string };
    if (track.kind !== laneKindFor(payload.kind)) return;
    const start = dropStartAt(e.clientX);
    void applyOps(
      [
        {
          op: 'add_clip',
          track: track.id,
          media: payload.mediaId,
          start,
          ...(track.kind === 'video' ? { linkAudio: true } : {}),
        },
      ],
      `drop ${payload.name} at ${start}s`,
    );
  };

  /**
   * Add an adjustment layer at the playhead on a NEW top video track (its fx
   * — added via the Color workspace — apply to everything below it).
   */
  const addAdjustmentLayer = async (): Promise<void> => {
    try {
      const created = await mutate(() =>
        invoke('apply_edits', { ops: [{ op: 'add_track', kind: 'video' }], description: 'adjustment track' }),
      );
      if (!created.ok) {
        setIssue(describeIssues(created.issues));
        return;
      }
      const trackId = created.results?.[0]?.created[0];
      if (trackId === undefined) {
        setIssue(t('error.noTrackId'));
        return;
      }
      await applyOps(
        [{ op: 'add_adjustment_clip', track: trackId, start: round3(playhead) }],
        'add adjustment layer',
      );
    } catch (err) {
      setIssue(describeError(err));
    }
  };

  /** Empty timeline: a drop creates the matching track first, then the clip. */
  const emptyDrop = async (e: ReactDragEvent<HTMLDivElement>): Promise<void> => {
    const raw = e.dataTransfer.getData('application/x-sangam-media');
    setMediaDrop(null);
    if (raw === '') return;
    e.preventDefault();
    const payload = JSON.parse(raw) as { mediaId: string; kind: string; name: string };
    const kind = laneKindFor(payload.kind);
    try {
      // IDs are minted engine-side, so track-then-clip is two batches.
      const created = await mutate(() => invoke('apply_edits', { ops: [{ op: 'add_track', kind }], description: `add ${kind} track` }));
      if (!created.ok) {
        setIssue(describeIssues(created.issues));
        return;
      }
      const trackId = created.results?.[0]?.created[0];
      if (trackId === undefined) {
        setIssue(t('error.noTrackId'));
        return;
      }
      await applyOps(
        [
          {
            op: 'add_clip',
            track: trackId,
            media: payload.mediaId,
            start: 0,
            // Same rule as a drop onto an existing lane: the sound gets its
            // own (freshly created) audio track, linked to the picture.
            ...(kind === 'video' ? { linkAudio: true } : {}),
          },
        ],
        `drop ${payload.name}`,
      );
    } catch (err) {
      setIssue(describeError(err));
    }
  };

  /* ---------- interactions ---------- */

  const beginSeek = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return;
    e.preventDefault();
    const seekTo = (clientX: number): void => setPlayhead(round3(timeAtClientX(clientX)));
    seekTo(e.clientX);
    const onMove = (ev: PointerEvent): void => seekTo(ev.clientX);
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  /** Signed room the slip gesture has in the source, timeline-seconds. */
  const slipBounds = (clip: SummaryClip): { min: number; max: number } => {
    const media = mediaById.get(clip.media);
    if (!media || media.kind === 'image') return { min: -Infinity, max: Infinity };
    const [num, den] = clip.speed.split('/').map(Number);
    const speedF = num !== undefined && den !== undefined && den !== 0 ? num / den : 1;
    return {
      min: -clip.inSeconds / speedF,
      max: (media.durationSeconds - clip.inSeconds - clip.durationSeconds * speedF) / speedF,
    };
  };

  /** Room the slide gesture has before a touching neighbor collapses. */
  const slideBounds = (clip: SummaryClip, trackId: string, minDur: number): { min: number; max: number } => {
    const track = summary?.tracks.find((tr) => tr.id === trackId);
    if (!track) return { min: -clip.startSeconds, max: Infinity };
    const ordered = [...track.clips].sort((a, b) => a.startSeconds - b.startSeconds);
    const idx = ordered.findIndex((c) => c.id === clip.id);
    const prev = idx > 0 ? ordered[idx - 1] : undefined;
    const next = ordered[idx + 1];
    const clipEnd = clip.startSeconds + clip.durationSeconds;
    const prevTouches = prev !== undefined && Math.abs(prev.startSeconds + prev.durationSeconds - clip.startSeconds) < 1e-6;
    const nextTouches = next !== undefined && Math.abs(next.startSeconds - clipEnd) < 1e-6;
    const min = prevTouches
      ? -(prev.durationSeconds - minDur)
      : -(clip.startSeconds - (prev ? prev.startSeconds + prev.durationSeconds : 0));
    const max = nextTouches ? next.durationSeconds - minDur : next ? next.startSeconds - clipEnd : Infinity;
    return { min, max };
  };

  /**
   * What a trim gesture will move: the whole selection when the grabbed clip
   * is part of it, otherwise just the clip whose edge was grabbed. Neighbour
   * edges and source lengths come from the summary + the media list — the same
   * numbers the slip and slide gestures clamp against.
   */
  const trimTargetsFor = useCallback(
    (clipIds: string[]): TrimTarget[] => {
      if (summary === null) return [];
      const wanted = new Set(clipIds);
      const targets: TrimTarget[] = [];
      for (const track of summary.tracks) {
        const ordered = [...track.clips].sort((a, b) => a.startSeconds - b.startSeconds);
        ordered.forEach((clip, i) => {
          if (!wanted.has(clip.id)) return;
          const prev = i > 0 ? ordered[i - 1] : undefined;
          const next = ordered[i + 1];
          const media = mediaById.get(clip.media);
          const [num, den] = clip.speed.split('/').map(Number);
          const speed = num !== undefined && den !== undefined && den !== 0 ? num / den : 1;
          targets.push({
            clipId: clip.id,
            trackId: track.id,
            startSeconds: clip.startSeconds,
            durationSeconds: clip.durationSeconds,
            inSeconds: clip.inSeconds,
            speed,
            // Stills and the virtual layer kinds stretch freely, and a media
            // item the bin has not listed is one we cannot bound — the engine
            // stays the authority either way.
            mediaDurationSeconds:
              media === undefined || media.kind === 'image' ? null : media.durationSeconds,
            prevEndSeconds: prev ? prev.startSeconds + prev.durationSeconds : null,
            nextStartSeconds: next ? next.startSeconds : null,
            ...(clip.link !== undefined ? { link: clip.link } : {}),
          });
        });
      }
      return targets;
    },
    [summary, mediaById],
  );

  /* ---------- marquee selection ---------- */

  /**
   * Rubber-band selection. It lives on EMPTY LANE SPACE — the one surface in
   * the timeline no gesture already owns — so it steals nothing: a chip's own
   * pointerdown handles body drags and edge trims and stops propagating, the
   * ruler owns scrubbing, and the razor/slip/slide tools keep their meaning
   * (the marquee is the SELECT tool's empty-space drag, and only that).
   *
   * Shift adds to the existing selection; a plain drag replaces it. A click on
   * empty space with no drag CLEARS the selection, which is what clicking the
   * background means everywhere else.
   */
  const beginMarquee = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0 || tool !== 'select') return;
    // A pointerdown that reached the lane from a chip (a locked clip's chip
    // returns early without stopping propagation) is not a marquee.
    if ((e.target as HTMLElement).closest('.tl-clip, .tl-transition') !== null) return;
    const canvas = canvasRef.current;
    if (canvas === null || summary === null) return;
    const canvasRect = canvas.getBoundingClientRect();
    const rows: MarqueeRow[] = [];
    for (const track of summary.tracks) {
      const el = rowRefs.current.get(track.id);
      if (el === undefined) continue;
      const box = el.getBoundingClientRect();
      rows.push({
        trackId: track.id,
        top: box.top - canvasRect.top,
        bottom: box.bottom - canvasRect.top,
        locked: track.locked === true,
        clips: track.clips.map((c) => ({
          id: c.id,
          startSeconds: c.startSeconds,
          durationSeconds: c.durationSeconds,
        })),
      });
    }
    const additive = e.shiftKey;
    const base = selectedClipIds;
    const originX = e.clientX;
    const originY = e.clientY;
    const origin = { seconds: timeAtClientX(originX), y: originY - canvasRect.top };
    setSelectedTransitionId(null);
    setIssue(null);
    let moved = false;

    const onMove = (ev: PointerEvent): void => {
      if (
        !moved &&
        Math.abs(ev.clientX - originX) < DRAG_START_PX &&
        Math.abs(ev.clientY - originY) < DRAG_START_PX
      ) {
        return;
      }
      moved = true;
      const rect = marqueeRect(origin, {
        seconds: timeAtClientX(ev.clientX),
        y: ev.clientY - canvasRect.top,
      });
      const caught = clipsInMarquee(rect, rows);
      setMarquee(rect);
      setSelectedClipIds(marqueeSelection(base, caught.ids, additive));
      // A locked lane keeps its clips OUT of the set: every batch op the
      // selection feeds would be rejected wholesale by track.locked.
      setIssue(
        caught.skippedLocked > 0
          ? t(caught.skippedLocked === 1 ? 'timeline.err.lockedOne' : 'timeline.err.lockedMany', {
              count: caught.skippedLocked,
            })
          : null,
      );
    };
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      setMarquee(null);
      if (moved) {
        // Swallow the click this pointerup produces so the lane below does
        // not immediately clear what the marquee just selected.
        suppressClickRef.current = true;
        window.setTimeout(() => {
          suppressClickRef.current = false;
        }, 0);
      } else if (!additive) {
        setSelectedClipId(null);
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const beginClipDrag = (
    e: ReactPointerEvent<HTMLDivElement>,
    clip: SummaryClip,
    trackId: string,
    requested: DragMode,
  ): void => {
    if (e.button !== 0 || tool === 'razor') return;
    if (isLocked(trackId)) return;
    // Slip/slide tools take over BODY drags; edge trims stay select-only.
    const mode: DragMode = tool === 'select' ? requested : requested === 'move' ? tool : requested;
    if (mode !== requested && tool !== 'slip' && tool !== 'slide') return;
    if ((requested === 'trim-in' || requested === 'trim-out') && tool !== 'select') return;
    e.preventDefault();
    e.stopPropagation();
    // Dragging a clip that is already part of a multi-selection moves the
    // whole set; dragging anything else selects it first, as a click would.
    //
    // ...unless a SELECTION MODIFIER is held. Shift-click and Cmd/Ctrl-click
    // are the click handler's business (extend / toggle), and replacing the
    // selection here first broke both: the pointerdown made the clicked clip
    // the whole selection, so the Cmd-click that followed toggled off the clip
    // it had just selected (net effect: nothing selected) and Shift-click
    // extended from the clip you just clicked instead of from the anchor.
    // Invisible to jsdom, where a click carries no pointerdown at all — found
    // by driving the real browser, which is why the regression test below
    // dispatches pointerdown, pointerup AND click.
    const selectionModifier = e.shiftKey || e.metaKey || e.ctrlKey;
    const movingSet = selectedClipIds.includes(clip.id) ? selectedClipIds : [clip.id];
    if (!selectionModifier && !selectedClipIds.includes(clip.id)) setSelectedClipId(clip.id);
    // Alt (Premiere's Alt-drag) breaks a linked pair for this gesture only.
    const unlinked = e.altKey;

    const minDurEarly = Math.max(frameSec, 0.001);
    // A trim of a multi-selection moves EVERY selected clip's matching edge by
    // the same delta, clamped to what the whole set can take (trimOps.ts).
    const trimming = mode === 'trim-in' || mode === 'trim-out';
    const trimTargets = trimming ? trimTargetsFor(movingSet) : [];
    const bounds =
      mode === 'slip'
        ? slipBounds(clip)
        : mode === 'slide'
          ? slideBounds(clip, trackId, minDurEarly)
          : trimming
            ? trimDeltaBounds(trimTargets, mode === 'trim-in' ? 'in' : 'out', minDurEarly)
            : { min: -Infinity, max: Infinity };
    const initial: DragState = {
      mode,
      clipId: clip.id,
      trackId,
      startSec: clip.startSeconds,
      durSec: clip.durationSeconds,
      originX: e.clientX,
      ghostStart: clip.startSeconds,
      ghostDur: clip.durationSeconds,
      moved: false,
      deltaSec: 0,
      minDelta: bounds.min,
      maxDelta: bounds.max,
      trimTargets,
      limited: false,
      unlinked,
    };
    setSelectedTransitionId(null);
    dragRef.current = initial;
    setDrag(initial);
    const ctx = snapCtxFor(clip.id);
    const minDur = Math.max(frameSec, 0.001);

    const onMove = (ev: PointerEvent): void => {
      const d = dragRef.current;
      if (!d) return;
      const dx = ev.clientX - d.originX;
      if (!d.moved && Math.abs(dx) < DRAG_START_PX) return;
      const deltaSec = dx / zoom;
      let ghostStart = d.startSec;
      let ghostDur = d.durSec;
      let clamped = deltaSec;
      let limited = false;
      if (d.mode === 'move') {
        let next = Math.max(0, d.startSec + deltaSec);
        if (snap) next = Math.max(0, snapClipStart(next, d.durSec, ctx).time);
        ghostStart = next;
      } else if (d.mode === 'trim-in' || d.mode === 'trim-out') {
        // One clamp for one clip and for twenty: the delta every member of
        // the set can take, with the shortfall REPORTED in the readout rather
        // than trimmed as far as it happens to go.
        clamped = Math.min(Math.max(deltaSec, d.minDelta), d.maxDelta);
        limited = Math.abs(clamped - deltaSec) > 1e-6;
        if (d.mode === 'trim-in') {
          ghostStart = d.startSec + clamped;
          ghostDur = d.durSec - clamped;
        } else {
          ghostDur = d.durSec + clamped;
        }
      } else if (d.mode === 'slip') {
        // The clip doesn't move — the ghost overlays it while the delta reads
        // out in the toolbar; the engine bounds are pre-clamped here.
        clamped = Math.min(Math.max(deltaSec, d.minDelta), d.maxDelta);
      } else {
        clamped = Math.min(Math.max(deltaSec, d.minDelta), d.maxDelta);
        ghostStart = Math.max(0, d.startSec + clamped);
        clamped = ghostStart - d.startSec;
      }
      const next: DragState = { ...d, moved: true, ghostStart, ghostDur, deltaSec: clamped, limited };
      dragRef.current = next;
      setDrag(next);
    };
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      const d = dragRef.current;
      dragRef.current = null;
      setDrag(null);
      if (!d || !d.moved) return;
      // Swallow the click that follows this pointerup so it can't re-select/razor.
      suppressClickRef.current = true;
      window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 0);
      if (d.mode === 'move') {
        const delta = d.ghostStart - d.startSec;
        if (Math.abs(delta) > 1e-6) {
          // One batch for the whole set, ordered so no intermediate step
          // overlaps: moving right, the rightmost clip goes first.
          const moving = selectedClips.filter(({ clip }) => movingSet.includes(clip.id));
          const ordered = moving.length > 1 ? (delta > 0 ? [...moving].reverse() : moving) : moving;
          const ops: WireEditOp[] =
            ordered.length > 0
              ? ordered.map(({ clip }) => ({
                  op: 'move_clip',
                  clip: clip.id,
                  start: round3(Math.max(0, clip.startSeconds + delta)),
                  ...(unlinked ? { unlinked: true } : {}),
                }))
              : [
                  {
                    op: 'move_clip',
                    clip: d.clipId,
                    start: round3(d.ghostStart),
                    ...(unlinked ? { unlinked: true } : {}),
                  },
                ];
          void applyOps(ops, ops.length > 1 ? `move ${ops.length} clips` : 'move clip');
        }
      } else if (d.mode === 'slip') {
        if (Math.abs(d.deltaSec) > 1e-6) {
          void applyOps([{ op: 'slip_clip', clip: d.clipId, delta: round3(d.deltaSec) }], 'slip clip');
        }
      } else if (d.mode === 'slide') {
        if (Math.abs(d.deltaSec) > 1e-6) {
          void applyOps([{ op: 'slide_clip', clip: d.clipId, delta: round3(d.deltaSec) }], 'slide clip');
        }
      } else {
        // ONE transactional batch, one op per selected clip (link partners
        // follow inside the engine, so a pair contributes a single op).
        const edge = d.mode === 'trim-in' ? 'in' : 'out';
        const plan = planMultiTrim(d.trimTargets, edge, d.deltaSec, {
          minDurSeconds: minDur,
          unlinked,
        });
        if (plan.ops.length > 0 && Math.abs(plan.deltaSeconds) > 1e-6) {
          void applyOps(
            plan.ops,
            plan.clipCount > 1
              ? `trim ${plan.clipCount} clips (${edge})`
              : `trim clip ${edge === 'in' ? 'head' : 'tail'}`,
          );
        }
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  /**
   * Extend the selection from the primary clip to this one, in TIMELINE
   * order across every track — the rectangle a user means when they
   * shift-click the far end of a run.
   */
  const extendSelectionTo = useCallback(
    (clip: SummaryClip): void => {
      if (summary === null || selectedClipId === null) {
        setSelectedClipId(clip.id);
        return;
      }
      const all: SummaryClip[] = summary.tracks.flatMap((tr) => tr.clips);
      const anchor = all.find((c) => c.id === selectedClipId);
      if (anchor === undefined) {
        setSelectedClipId(clip.id);
        return;
      }
      const lo = Math.min(anchor.startSeconds, clip.startSeconds);
      const hi = Math.max(
        anchor.startSeconds + anchor.durationSeconds,
        clip.startSeconds + clip.durationSeconds,
      );
      const inRange = all
        .filter((c) => c.startSeconds < hi && c.startSeconds + c.durationSeconds > lo)
        .map((c) => c.id)
        .filter((id) => id !== selectedClipId);
      // The anchor stays LAST so it remains the primary selection.
      setSelectedClipIds([...inRange, selectedClipId]);
    },
    [summary, selectedClipId, setSelectedClipId, setSelectedClipIds],
  );

  const onChipClick = (e: ReactMouseEvent<HTMLDivElement>, clip: SummaryClip, trackId: string): void => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    if (tool === 'razor') {
      if (isLocked(trackId)) {
        setIssue(t('timeline.err.trackLocked'));
        return;
      }
      const at = round3(timeAtClientX(e.clientX));
      if (at > clip.startSeconds && at < clip.startSeconds + clip.durationSeconds) {
        void applyOps([{ op: 'split_clip', clip: clip.id, at }], 'razor split');
      }
      return;
    }
    // Double-click a NEST opens the sequence it plays — Premiere's gesture for
    // "let me edit inside this". ClipChip has no onDoubleClick, and it does not
    // need one: a click event carries its own count.
    if (e.detail === 2 && clip.nestOf !== undefined) {
      openSequence(clip.nestOf);
      return;
    }
    setSelectedTransitionId(null);
    if (e.shiftKey) extendSelectionTo(clip);
    else if (e.metaKey || e.ctrlKey) toggleSelectedClipId(clip.id);
    else setSelectedClipId(clip.id);
  };

  const onTransitionClick = (id: string): void => {
    setSelectedClipId(null);
    setSelectedTransitionId((cur) => (cur === id ? null : id));
  };

  /**
   * Lock, mute, solo and targeting are all REAL document state
   * (set_track_props), not view state — the renderer and every other client
   * read them. Track HEIGHT is the one control in this header that is not
   * (see hooks/trackHeights.ts).
   */
  const VERBS: Record<'locked' | 'muted' | 'solo' | 'targeted', string> = {
    locked: 'lock',
    muted: 'mute',
    solo: 'solo',
    targeted: 'target',
  };

  const toggleTrackProp = (track: SummaryTrack, key: 'locked' | 'muted' | 'solo' | 'targeted'): void => {
    void applyOps(
      [{ op: 'set_track_props', track: track.id, [key]: track[key] !== true }],
      `${track[key] === true ? 'un' : ''}${VERBS[key]} ${track.name}`,
    );
  };

  /**
   * THE MIXER, on the same op Claude uses. Shown as a second header row on an
   * audio track at LARGE height — the header note is right that four icons in
   * 132px is the limit, so the fader grows downward instead of sideways.
   */
  const buses = (summary?.tracks ?? [])
    .filter((tr) => tr.bus === true)
    .map((tr) => ({ id: tr.id, name: tr.name }));

  const mixerFor = (track: SummaryTrack): TrackMixerProps | undefined => {
    if (track.kind !== 'audio') return undefined;
    if (trackHeights.heightOf(track.id) !== 'large') return undefined;
    return {
      gainDb: track.gainDb ?? 0,
      pan: track.pan ?? 0,
      output: track.output ?? '',
      buses: buses.filter((b) => b.id !== track.id),
      ...(track.bus === true ? { isBus: true } : {}),
      onGainDb: (gainDb) =>
        void applyOps(
          [{ op: 'set_track_props', track: track.id, gainDb }],
          `set ${track.name} fader to ${gainDb} dB`,
        ),
      onPan: (pan) =>
        void applyOps([{ op: 'set_track_props', track: track.id, pan }], `pan ${track.name} to ${pan}`),
      onOutput: (output) =>
        void applyOps(
          [{ op: 'set_track_props', track: track.id, output }],
          output === null ? `route ${track.name} to master` : `route ${track.name} to a submix`,
        ),
    };
  };

  /* ---------- keyboard map (Doc 04 §5) ---------- */

  useEditorKeys({
    onTogglePlay: () => window.dispatchEvent(new Event('sangam:toggle-preview')),
    onSetIn: () => setMark('in'),
    onSetOut: () => setMark('out'),
    onAddMarker: addMarkerAtPlayhead,
    onInsertEdit: () => threePointEdit('insert_edit'),
    onOverwriteEdit: () => threePointEdit('overwrite_edit'),
    onRazorTool: () => setTool('razor'),
    onSelectTool: () => setTool('select'),
    onToggleSnap: () => setSnap(!snap),
    onUndo: () => {
      void undoLast();
    },
    onRazorAtPlayhead: razorAtPlayhead,
    onDelete: (ripple) => {
      void deleteSelected(ripple);
    },
    onZoomIn: () => zoomBy(1.5),
    onZoomOut: () => zoomBy(1 / 1.5),
    onZoomFit: zoomFit,
    onHome: () => setPlayhead(0),
    onEnd: () => setPlayhead(round3(duration)),
  }, shortcutsEnabled);

  /* ---------- render ---------- */

  const virtualLabel = (kind: string | undefined): string | undefined => {
    const key = kind === undefined ? undefined : VIRTUAL_CLIP_LABEL_KEYS[kind];
    return key === undefined ? undefined : t(key);
  };

  const renderClip = (track: SummaryTrack, clip: SummaryClip) => (
    <ClipChip
      key={clip.id}
      id={clip.id}
      label={
        clip.nestOf !== undefined
          ? t('timeline.nest', { name: sequenceNameById.get(clip.nestOf) ?? clip.nestOf })
          : (virtualLabel(mediaById.get(clip.media)?.kind) ??
            mediaById.get(clip.media)?.name ??
            clip.media)
      }
      durationLabel={formatTimecode(clip.durationSeconds, fps)}
      left={clip.startSeconds * zoom}
      width={Math.max(6, clip.durationSeconds * zoom)}
      selected={selectedClipIds.includes(clip.id)}
      {...(mediaById.get(clip.media)?.hasAudio === true ? { waveformMediaId: clip.media } : {})}
      onClick={(e) => onChipClick(e, clip, track.id)}
      onPointerDown={(e) => beginClipDrag(e, clip, track.id, 'move')}
      onTrimStart={(e, edge) => beginClipDrag(e, clip, track.id, edge === 'in' ? 'trim-in' : 'trim-out')}
    />
  );

  const renderTransition = (tr: SummaryTransition) => {
    const width = Math.max(10, tr.durSeconds * zoom);
    const left = tr.cutSeconds * zoom - width / 2;
    return (
      <div
        key={tr.id}
        className={`tl-transition ${tr.id === selectedTransitionId ? 'selected' : ''}`}
        data-testid={`transition-${tr.id}`}
        data-selected={tr.id === selectedTransitionId ? 'true' : 'false'}
        style={{ left, width }}
        title={t('timeline.transitionTitle', {
          kind: TRANSITION_KIND_LABELS[tr.kind],
          duration: tr.durSeconds.toFixed(2),
        })}
        role="button"
        tabIndex={-1}
        onClick={(e) => {
          e.stopPropagation();
          onTransitionClick(tr.id);
        }}
      />
    );
  };

  /**
   * A marker's name is drawn beside its flag, so it is only drawn when the
   * next marker leaves room for it — a 128 bpm beat grid would otherwise be
   * eight labels stacked on top of each other. The flag itself always shows.
   */
  const renderMarker = (marker: SummaryMarker, next?: SummaryMarker) => {
    // A clip marker's own time is clip-relative; the summary derives where it
    // currently lands so the strip does not have to know the rule.
    const at = markerAt(marker);
    const left = at * zoom;
    const roomPx = next === undefined ? Infinity : (markerAt(next) - at) * zoom;
    const color = MARKER_HEX[marker.color] ?? MARKER_HEX['cyan']!;
    if (renaming?.id === marker.id) {
      return (
        <input
          key={marker.id}
          className="tl-marker-input"
          data-testid={`marker-rename-${marker.id}`}
          aria-label={t('timeline.renameMarker', { name: marker.name })}
          autoFocus
          value={renaming.name}
          style={{ left }}
          onChange={(e) => setRenaming({ id: marker.id, name: e.target.value })}
          onBlur={commitRename}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              commitRename();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              setRenaming(null);
            }
          }}
        />
      );
    }
    return (
      <span
        key={marker.id}
        className={`tl-marker-chip ${marker.clip !== undefined ? 'clip-marker' : ''}`}
        data-testid={`marker-${marker.id}`}
        data-color={marker.color}
        data-scope={marker.clip === undefined ? 'sequence' : 'clip'}
        role="button"
        tabIndex={-1}
        aria-label={
          marker.clip === undefined
            ? t('timeline.markerAria', { name: marker.name, time: at.toFixed(2) })
            : t('timeline.clipMarkerAria', {
                name: marker.name,
                time: at.toFixed(2),
                clipTime: marker.atSeconds.toFixed(2),
              })
        }
        title={
          marker.clip === undefined
            ? t('timeline.markerTitle', { name: marker.name })
            : t('timeline.clipMarkerTitle', { name: marker.name })
        }
        style={{
          left,
          ...(marker.clip === undefined ? { background: color } : { color }),
          ...(marker.durSeconds !== undefined ? { width: Math.max(4, marker.durSeconds * zoom) } : {}),
        }}
        onClick={() => setPlayhead(round3(at))}
        onDoubleClick={() => setRenaming({ id: marker.id, name: marker.name })}
        onContextMenu={(e) => {
          e.preventDefault();
          removeMarker(marker.id);
        }}
      >
        {roomPx >= 44 && (
          <span className="tl-marker-label" style={{ color }}>
            {marker.name}
          </span>
        )}
      </span>
    );
  };

  /**
   * The dashed-red outlines a drag draws. A trim of a multi-selection draws
   * one per participating clip, on its own track — otherwise the other five
   * clips move on drop with nothing having shown where they were going.
   */
  const dragGhosts = useMemo<Array<{ key: string; trackId: string; start: number; dur: number }>>(() => {
    if (drag === null || !drag.moved) return [];
    if (drag.mode === 'trim-in' || drag.mode === 'trim-out') {
      return drag.trimTargets.map((target) => ({
        key: target.clipId,
        trackId: target.trackId,
        start:
          drag.mode === 'trim-in' ? target.startSeconds + drag.deltaSec : target.startSeconds,
        dur:
          drag.mode === 'trim-in'
            ? target.durationSeconds - drag.deltaSec
            : target.durationSeconds + drag.deltaSec,
      }));
    }
    return [{ key: drag.clipId, trackId: drag.trackId, start: drag.ghostStart, dur: drag.ghostDur }];
  }, [drag]);

  const hasRows = summary !== null && (displayTracks.length > 0 || summary.captionTracks.length > 0);

  return (
    <>
      <div className="panel-header">
        {t('timeline.title')}
        {/*
          The readout is the control. An editor already looks here for the
          number, so "where does this sequence start" belongs behind it rather
          than in a settings panel three clicks away — and there is no other
          sequence-settings surface in the app yet.
        */}
        <button
          className="ghost timecode tl-tc-button"
          style={{ marginLeft: 'auto', textTransform: 'none' }}
          title={t('timeline.startTimecode.title')}
          aria-label={t('timeline.startTimecode.aria')}
          onClick={() => {
            setStartDraft(startTimecode ?? '00:00:00:00');
            setEditingStart((v) => !v);
          }}
        >
          {formatPosition(playhead, fps, startTimecode)}
        </button>
        {editingStart && (
          <span className="tl-tc-popover" role="group" aria-label={t('timeline.startTimecode.aria')}>
            <label className="crop-field">
              <span className="muted">{t('timeline.startTimecode')}</span>
              <input
                className="timecode"
                value={startDraft}
                aria-label={t('timeline.startTimecode')}
                onChange={(e) => setStartDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void commitStartTimecode();
                  if (e.key === 'Escape') setEditingStart(false);
                }}
              />
            </label>
            <button onClick={() => void commitStartTimecode()}>{t('timeline.startTimecode.set')}</button>
            {startError !== null && <span className="tl-issue">{startError}</span>}
          </span>
        )}
      </div>
      {sequences.length > 0 && (
        <div className="tl-sequences" role="tablist" aria-label={t('timeline.sequences')}>
          {sequences.map((seq) => (
            <button
              key={seq.id}
              role="tab"
              className={`ghost ${seq.id === summary?.sequenceId ? 'toggled' : ''}`}
              aria-selected={seq.id === summary?.sequenceId}
              data-testid={`sequence-tab-${seq.id}`}
              title={t(
                seq.nestedIn.length > 0 ? 'timeline.sequenceTitle.nested' : 'timeline.sequenceTitle',
                {
                  name: seq.name,
                  width: seq.width,
                  height: seq.height,
                  duration: seq.durationSeconds.toFixed(2),
                  count: seq.nestedIn.length,
                },
              )}
              onClick={() => openSequence(seq.id)}
            >
              {seq.name}
            </button>
          ))}
          <button
            className="ghost"
            aria-label={t('timeline.newSequence')}
            title={t('timeline.newSequence.title')}
            data-testid="new-sequence"
            onClick={newSequence}
          >
            <Plus size={14} />
          </button>
        </div>
      )}
      <div className="tl-toolbar">
        <button
          className={`ghost ${tool === 'select' ? 'toggled' : ''}`}
          aria-label={t('timeline.tool.select')}
          aria-pressed={tool === 'select'}
          title={t('timeline.tool.select')}
          onClick={() => setTool('select')}
        >
          <MousePointer2 size={14} />
        </button>
        <button
          className={`ghost ${tool === 'razor' ? 'toggled' : ''}`}
          aria-label={t('timeline.tool.razor')}
          aria-pressed={tool === 'razor'}
          title={t('timeline.tool.razor')}
          onClick={() => setTool('razor')}
        >
          <Scissors size={14} />
        </button>
        <button
          className={`ghost ${tool === 'slip' ? 'toggled' : ''}`}
          aria-label={t('timeline.tool.slip')}
          aria-pressed={tool === 'slip'}
          title={t('timeline.tool.slip.title')}
          onClick={() => setTool('slip')}
        >
          <ArrowLeftRight size={14} />
        </button>
        <button
          className={`ghost ${tool === 'slide' ? 'toggled' : ''}`}
          aria-label={t('timeline.tool.slide')}
          aria-pressed={tool === 'slide'}
          title={t('timeline.tool.slide.title')}
          onClick={() => setTool('slide')}
        >
          <ChevronsLeftRight size={14} />
        </button>
        <button
          className={`ghost ${snap ? 'toggled' : ''}`}
          aria-label={t('timeline.snap')}
          aria-pressed={snap}
          title={t('timeline.snap.title')}
          onClick={() => setSnap(!snap)}
        >
          <Magnet size={14} />
        </button>
        <span className="tl-sep" />
        <button className="ghost" aria-label={t('timeline.undo')} title={t('timeline.undo.title')} onClick={() => void undoLast()}>
          <Undo2 size={14} />
        </button>
        <button
          className="ghost"
          aria-label={t('timeline.delete')}
          title={t('timeline.delete.title')}
          disabled={selectedClipId === null}
          onClick={() => void deleteSelected(false)}
        >
          <Trash2 size={14} />
        </button>
        <span className="tl-sep" />
        <button
          className="ghost"
          aria-label={t('timeline.addMarker')}
          title={t('timeline.addMarker.title')}
          disabled={summary === null}
          onClick={addMarkerAtPlayhead}
        >
          <Flag size={14} />
        </button>
        <button
          className="ghost"
          aria-label={t('timeline.addClipMarker')}
          title={t(
            selectedClip === null ? 'timeline.addClipMarker.noClip' : 'timeline.addClipMarker.title',
          )}
          disabled={selectedClip === null}
          onClick={addClipMarkerAtPlayhead}
        >
          <Tag size={14} />
        </button>
        <button
          className="ghost"
          aria-label={t('timeline.link')}
          title={t('timeline.link.title')}
          disabled={selectedClipIds.length < 2}
          onClick={() => linkSelected(true)}
        >
          <Link2 size={14} />
        </button>
        <button
          className="ghost"
          aria-label={t('timeline.unlink')}
          title={t('timeline.unlink.title')}
          disabled={selectedLink === null}
          onClick={() => linkSelected(false)}
        >
          <Link2Off size={14} />
        </button>
        <button
          className={`ghost ${markIn !== null ? 'toggled' : ''}`}
          aria-label={t('timeline.markIn')}
          aria-pressed={markIn !== null}
          title={t('timeline.markIn.title')}
          disabled={summary === null}
          onClick={() => setMark('in')}
        >
          <ArrowRightToLine size={14} />
        </button>
        <button
          className={`ghost ${markOut !== null ? 'toggled' : ''}`}
          aria-label={t('timeline.markOut')}
          aria-pressed={markOut !== null}
          title={t('timeline.markOut.title')}
          disabled={summary === null}
          onClick={() => setMark('out')}
        >
          <ArrowLeftToLine size={14} />
        </button>
        <button
          className="ghost"
          aria-label={t('timeline.clearMarks')}
          title={t('timeline.clearMarks.title')}
          disabled={markIn === null && markOut === null}
          onClick={clearMarks}
        >
          <X size={14} />
        </button>
        <button
          className="ghost"
          aria-label={t('timeline.insert')}
          title={
            sourceMedia === undefined
              ? t('timeline.insert.noSource')
              : t('timeline.insert.title', { name: sourceMedia.name })
          }
          disabled={sourceMediaId === null || markIn === null}
          onClick={() => threePointEdit('insert_edit')}
        >
          <BetweenVerticalStart size={14} />
        </button>
        <button
          className="ghost"
          aria-label={t('timeline.overwrite')}
          title={
            sourceMedia === undefined
              ? t('timeline.overwrite.noSource')
              : t('timeline.overwrite.title', { name: sourceMedia.name })
          }
          disabled={sourceMediaId === null || markIn === null}
          onClick={() => threePointEdit('overwrite_edit')}
        >
          <Replace size={14} />
        </button>
        <span className="tl-sep" />
        <button className="ghost" aria-label={t('timeline.zoomOut')} title={t('timeline.zoomOut')} onClick={() => zoomBy(1 / 1.5)}>
          <ZoomOut size={14} />
        </button>
        <button className="ghost" aria-label={t('timeline.zoomIn')} title={t('timeline.zoomIn')} onClick={() => zoomBy(1.5)}>
          <ZoomIn size={14} />
        </button>
        <button className="ghost" aria-label={t('timeline.zoomFit')} title={t('timeline.zoomFit')} onClick={zoomFit}>
          <MoveHorizontal size={14} />
        </button>
        <button className="ghost" aria-label={t('timeline.scrollToPlayhead')} title={t('timeline.scrollToPlayhead')} onClick={scrollToPlayhead}>
          <LocateFixed size={14} />
        </button>
        <button
          className="ghost"
          aria-label={t('timeline.addAdjustment')}
          title={t('timeline.addAdjustment.title')}
          disabled={summary === null}
          onClick={() => void addAdjustmentLayer()}
        >
          <Layers size={14} />
        </button>
        {selectedClip !== null && (
          <CropControls clipId={selectedClip.id} crop={selectedClip.crop} onApply={applyOps} />
        )}
        {selectedClip !== null && (
          <MatteControls
            clipId={selectedClip.id}
            matte={
              selectedClip.trackMatte === undefined
                ? undefined
                : {
                    source: selectedClip.trackMatte.source,
                    mode: selectedClip.trackMatte.mode as MatteMode,
                  }
            }
            candidates={matteCandidates}
            mattes={selectedClip.mattes ?? []}
            onApply={applyOps}
          />
        )}
        {selectedClip !== null && mediaById.get(selectedClip.media)?.kind !== 'adjustment' && (
          <SpeedControls
            clipId={selectedClip.id}
            speed={selectedClip.speed}
            durationSeconds={selectedClip.durationSeconds}
            onApply={applyOps}
          />
        )}
        <TransitionControls
          adjacent={selectedTransition === null ? adjacentForSelectedClip : null}
          selected={
            selectedTransition === null
              ? null
              : { id: selectedTransition.id, kind: selectedTransition.kind, durSeconds: selectedTransition.durSeconds }
          }
          onApply={applyOps}
          onAdded={() => undefined}
          onRemoved={() => setSelectedTransitionId(null)}
        />
        {drag !== null && drag.moved && (drag.mode === 'slip' || drag.mode === 'slide') && (
          <span className="tl-issue timecode" aria-live="polite">
            {t(drag.mode === 'slip' ? 'timeline.slipReadout' : 'timeline.slideReadout', {
              delta: signed(drag.deltaSec),
            })}
          </span>
        )}
        {drag !== null && drag.moved && (drag.mode === 'trim-in' || drag.mode === 'trim-out') && (
          <span className="tl-issue timecode" aria-live="polite" data-testid="trim-readout">
            {/* Four whole sentences rather than three glued fragments: the
                clip count and the honest "could not take all of it" note sit
                in different places in different languages. */}
            {t(
              drag.trimTargets.length > 1
                ? drag.limited
                  ? 'timeline.trimReadout.multiLimited'
                  : 'timeline.trimReadout.multi'
                : drag.limited
                  ? 'timeline.trimReadout.limited'
                  : 'timeline.trimReadout',
              { delta: signed(drag.deltaSec), count: drag.trimTargets.length },
            )}
          </span>
        )}
        {issue !== null && (
          <span className="tl-issue muted">
            <AlertTriangle size={12} style={{ flex: 'none' }} />
            {issue}
          </span>
        )}
      </div>
      <div className="tl-scroll" ref={scrollRef}>
        {summary === null ? (
          <div className="empty-state">
            <span>{t('common.noProject')}</span>
          </div>
        ) : !hasRows ? (
          <div
            className={`empty-state ${mediaDrop !== null ? 'drag-over' : ''}`}
            onDragOver={(e) => {
              if (dragMediaRef.current === null) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = 'copy';
              setMediaDrop({ trackId: '', start: 0, dur: dragMediaRef.current.durationSeconds });
            }}
            onDragLeave={() => setMediaDrop(null)}
            onDrop={(e) => void emptyDrop(e)}
          >
            <span>{t('timeline.empty')}</span>
            <span className="muted">{t('timeline.emptyHint')}</span>
          </div>
        ) : (
          <div className="tl-canvas" ref={canvasRef} style={{ width: contentWidth }}>
            <div className="tl-row tl-markers-row">
              <div className="tl-head tl-corner">
                <span className="tl-head-kind muted">MK</span>
              </div>
              <div className="tl-markers" style={{ width: lanesWidth }} data-testid="marker-strip">
                {markers.map((marker, i) => renderMarker(marker, markers[i + 1]))}
              </div>
            </div>
            <div className="tl-row tl-ruler-row">
              <div className="tl-head tl-corner" />
              <div className="tl-ruler" style={{ width: lanesWidth }} onPointerDown={beginSeek}>
                {markIn !== null && markOut !== null && markOut > markIn && (
                  <div
                    className="tl-mark-range"
                    style={{ left: markIn * zoom, width: (markOut - markIn) * zoom }}
                  />
                )}
                {ticks.map((tick) => (
                  <span
                    key={`${tick.major ? 'M' : 'm'}${tick.t.toFixed(4)}`}
                    className={`tl-tick ${tick.major ? 'major' : ''}`}
                    style={{ left: tick.t * zoom }}
                  >
                    {tick.label !== undefined && <span className="tl-tick-label timecode">{tick.label}</span>}
                  </span>
                ))}
                {markIn !== null && (
                  <span className="tl-mark" style={{ left: markIn * zoom }} title={t('timeline.markIn')}>
                    <span className="tl-mark-flag" style={{ left: 3 }}>
                      I
                    </span>
                  </span>
                )}
                {markOut !== null && (
                  <span className="tl-mark" style={{ left: markOut * zoom }} title={t('timeline.markOut')}>
                    <span className="tl-mark-flag" style={{ right: 3 }}>
                      O
                    </span>
                  </span>
                )}
                <span className="tl-ruler-playhead" style={{ left: playhead * zoom - 1 }}>
                  <span className="tl-playhead-cap" />
                </span>
              </div>
            </div>
            {summary.captionTracks.map((cap) => (
              <div className="tl-row caption" key={cap.id}>
                <TrackHeader name={cap.lang} kindLabel="CC" />
                <div className="tl-lane">
                  <ClipChip
                    id={cap.id}
                    caption
                    label={t('timeline.captionChip', { style: cap.style, count: cap.wordCount })}
                    durationLabel=""
                    left={0}
                    width={Math.max(24, duration * zoom)}
                    selected={false}
                  />
                </div>
              </div>
            ))}
            {displayTracks.map((track) => (
              <div
                className={`tl-row ${track.kind}`}
                key={track.id}
                ref={(el) => {
                  if (el === null) rowRefs.current.delete(track.id);
                  else rowRefs.current.set(track.id, el);
                }}
                style={{ height: trackHeights.pxOf(track.id, track.kind === 'audio' ? 'audio' : 'video') }}
              >
                <TrackHeader
                  name={track.name}
                  kindLabel={track.kind === 'video' ? 'V' : 'A'}
                  kind={track.kind === 'audio' ? 'audio' : 'video'}
                  locked={track.locked === true}
                  muted={track.muted === true}
                  solo={track.solo === true}
                  targeted={track.targeted === true}
                  onToggleLock={() => toggleTrackProp(track, 'locked')}
                  onToggleMute={() => toggleTrackProp(track, 'muted')}
                  onToggleSolo={() => toggleTrackProp(track, 'solo')}
                  onToggleTarget={() => toggleTrackProp(track, 'targeted')}
                  onCycleHeight={() => trackHeights.cycle(track.id)}
                  heightLabel={t(HEIGHT_KEYS[trackHeights.heightOf(track.id)] ?? 'track.height.medium')}
                  {...(mixerFor(track) !== undefined ? { mixer: mixerFor(track)! } : {})}
                />
                <div
                  className="tl-lane"
                  data-testid={`lane-${track.id}`}
                  onPointerDown={beginMarquee}
                  onDragOver={laneDragOver(track)}
                  onDragLeave={() => setMediaDrop((d) => (d?.trackId === track.id ? null : d))}
                  onDrop={laneDrop(track)}
                >
                  {track.clips.map((clip) => renderClip(track, clip))}
                  {(summary?.transitions ?? []).filter((tr) => tr.track === track.id).map(renderTransition)}
                  {dragGhosts
                    .filter((g) => g.trackId === track.id)
                    .map((g) => (
                      <div
                        key={g.key}
                        className="tl-ghost"
                        data-testid={`ghost-${g.key}`}
                        style={{ left: g.start * zoom, width: Math.max(4, g.dur * zoom) }}
                      />
                    ))}
                  {mediaDrop !== null && mediaDrop.trackId === track.id && (
                    <div
                      className="tl-ghost"
                      style={{ left: mediaDrop.start * zoom, width: Math.max(4, mediaDrop.dur * zoom) }}
                    />
                  )}
                </div>
              </div>
            ))}
            {marquee !== null && (
              <div
                className="tl-marquee"
                data-testid="marquee"
                style={{
                  left: HEADER_W + marquee.startSeconds * zoom,
                  width: Math.max(1, (marquee.endSeconds - marquee.startSeconds) * zoom),
                  top: marquee.top,
                  height: Math.max(1, marquee.bottom - marquee.top),
                }}
              />
            )}
            <div
              className="tl-playhead"
              style={{ left: HEADER_W + playhead * zoom - 1, top: MARKERS_H + RULER_H }}
            />
          </div>
        )}
      </div>
    </>
  );
}
