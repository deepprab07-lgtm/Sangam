/**
 * Program monitor (Doc 04 §3.1): frame-server view at the playhead (draft
 * while scrubbing, full after it settles), safe-zone overlay, transport row,
 * Full/Half quality, and continuous chunked playback: render_preview renders
 * CHUNK_SECONDS at a time while the next chunk prefetches in parallel, chained
 * until the end of the sequence, with the timeline playhead following. The red
 * "Claude is viewing this frame" chip lights up on the
 * 'sangam:claude-viewed-frame' window event.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Frame,
  Loader2,
  Play,
  Square,
} from 'lucide-react';
import { invoke } from '../api.ts';
import { useProject } from '../store.tsx';
import { useProgramFrame } from '../hooks/useProgramFrame.ts';
import { describeError } from '../hooks/errors.ts';
import { formatPosition, formatTimecode, parseFps } from '../components/Timecode.tsx';
import { SafeZoneOverlay } from '../components/SafeZoneOverlay.tsx';
import { useT } from '../i18n.ts';
import './panels.css';

const CHUNK_SECONDS = 6;
const round3 = (n: number): number => Math.round(n * 1000) / 1000;

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

interface Chunk {
  /** Sequence time where this chunk begins, seconds. */
  start: number;
  /** Chunk length, seconds. */
  dur: number;
  url: string;
}

interface PlaybackState {
  /** The chunk currently in the <video>. */
  current: Chunk;
  /** The chunk after it, fetching or ready (null at the sequence tail). */
  next: Promise<Chunk> | null;
  /** Bumped on stop so stale chunk fetches know to self-discard. */
  epoch: number;
}

export function Viewer() {
  const t = useT();
  const { summary, playhead, setPlayhead, revision } = useProject();
  const fps = parseFps(summary?.settings.fps);
  const duration = summary?.durationSeconds ?? 0;
  const [quality, setQuality] = useState<'full' | 'half'>('full');
  const [safeZones, setSafeZones] = useState(false);
  const [preview, setPreview] = useState<Chunk | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [buffering, setBuffering] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [claudeViewing, setClaudeViewing] = useState(false);
  const playbackRef = useRef<PlaybackState | null>(null);
  const epochRef = useRef(0);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const lastSyncRef = useRef(0);

  const frameWidth = quality === 'full' ? 960 : 480;
  const hasContent = summary !== null && duration > 0;
  const { frame, error } = useProgramFrame({
    at: playhead,
    width: frameWidth,
    revision,
    enabled: hasContent && preview === null && !previewBusy,
  });

  /** Render one playback chunk; discards itself if playback stopped meanwhile. */
  const fetchChunk = useCallback(
    async (start: number, epoch: number): Promise<Chunk> => {
      const end = round3(Math.min(start + CHUNK_SECONDS, duration));
      const rendered = await invoke('render_preview', { start: round3(start), end, width: frameWidth });
      const file = await invoke('read_preview_file', { path: rendered.path });
      if (epochRef.current !== epoch) throw new Error('playback stopped');
      const bytes = base64ToBytes(file.base64);
      const url = URL.createObjectURL(new Blob([bytes], { type: file.mimeType }));
      return { start: round3(start), dur: round3(end - start), url };
    },
    [duration, frameWidth],
  );

  const stopPreview = useCallback((): void => {
    epochRef.current += 1;
    const pb = playbackRef.current;
    if (pb) {
      URL.revokeObjectURL(pb.current.url);
      // A prefetch may still be in flight — revoke its URL when it lands.
      pb.next?.then((c) => URL.revokeObjectURL(c.url)).catch(() => {});
    }
    playbackRef.current = null;
    setPreview(null);
    setBuffering(false);
  }, []);

  const startPreview = useCallback(async (): Promise<void> => {
    if (!hasContent || previewBusy || playbackRef.current) return;
    if (playhead >= duration) {
      setStatus(t('viewer.pastEnd'));
      return;
    }
    setStatus(null);
    setPreviewBusy(true);
    const epoch = ++epochRef.current;
    try {
      const first = await fetchChunk(playhead, epoch);
      if (epochRef.current !== epoch) {
        URL.revokeObjectURL(first.url);
        return;
      }
      const tail = first.start + first.dur;
      playbackRef.current = {
        current: first,
        next: tail < duration - 1e-6 ? fetchChunk(tail, epoch) : null,
        epoch,
      };
      lastSyncRef.current = first.start;
      setPreview(first);
    } catch (err) {
      if (epochRef.current === epoch) setStatus(describeError(err));
    } finally {
      setPreviewBusy(false);
    }
  }, [hasContent, previewBusy, playhead, duration, fetchChunk]);

  /** Chunk finished — swap in the prefetched next one, or stop at the tail. */
  const advance = useCallback((): void => {
    const pb = playbackRef.current;
    if (pb === null) return;
    const chunkEnd = round3(pb.current.start + pb.current.dur);
    if (pb.next === null) {
      setPlayhead(chunkEnd);
      stopPreview();
      return;
    }
    setBuffering(true);
    const { epoch } = pb;
    pb.next
      .then((chunk) => {
        if (epochRef.current !== epoch || playbackRef.current === null) {
          URL.revokeObjectURL(chunk.url);
          return;
        }
        URL.revokeObjectURL(pb.current.url);
        const tail = chunk.start + chunk.dur;
        playbackRef.current = {
          current: chunk,
          next: tail < duration - 1e-6 ? fetchChunk(tail, epoch) : null,
          epoch,
        };
        setBuffering(false);
        setPreview(chunk);
      })
      .catch((err: unknown) => {
        if (epochRef.current === epoch) {
          setStatus(describeError(err));
          stopPreview();
        }
      });
  }, [duration, fetchChunk, setPlayhead, stopPreview]);

  /**
   * New chunk in the <video> — (re)start it. An autoplay veto (no prior
   * gesture) gets one muted retry; a decode failure (e.g. a Chromium build
   * without H.264) stops playback with an honest message instead of leaving
   * a frozen black frame behind a "Playing" chip.
   */
  useEffect(() => {
    if (preview === null) return;
    const v = videoRef.current;
    if (v === null) return;
    // jsdom's play() returns undefined — hence the optional chain.
    v.play()?.catch(async () => {
      try {
        v.muted = true;
        await v.play();
        setStatus(t('viewer.mutedAutoplay'));
      } catch (err) {
        setStatus(t('viewer.playbackFailed', { reason: describeError(err) }));
        stopPreview();
      }
    });
  }, [preview, stopPreview]);

  const startPreviewRef = useRef(startPreview);
  startPreviewRef.current = startPreview;

  /** Space in the Edit workspace dispatches this (Timeline owns the keymap). */
  useEffect(() => {
    const onToggle = (): void => {
      if (playbackRef.current) stopPreview();
      else void startPreviewRef.current();
    };
    window.addEventListener('sangam:toggle-preview', onToggle);
    return () => window.removeEventListener('sangam:toggle-preview', onToggle);
  }, [stopPreview]);

  /** Escape stops preview mode. */
  useEffect(() => {
    if (preview === null) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') stopPreview();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [preview, stopPreview]);

  /** Transparency chip: the Claude panel announces every snapshot it takes. */
  useEffect(() => {
    let timer: number | undefined;
    const onViewed = (): void => {
      setClaudeViewing(true);
      if (timer !== undefined) window.clearTimeout(timer);
      timer = window.setTimeout(() => setClaudeViewing(false), 4000);
    };
    window.addEventListener('sangam:claude-viewed-frame', onViewed);
    return () => {
      window.removeEventListener('sangam:claude-viewed-frame', onViewed);
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, []);

  /** Never leak blob URLs (current chunk or an in-flight prefetch). */
  useEffect(
    () => () => {
      epochRef.current += 1;
      const pb = playbackRef.current;
      if (pb) {
        URL.revokeObjectURL(pb.current.url);
        pb.next?.then((c) => URL.revokeObjectURL(c.url)).catch(() => {});
      }
    },
    [],
  );

  const step = (deltaSec: number): void => {
    const clamped = Math.min(Math.max(0, playhead + deltaSec), Math.max(0, duration));
    setPlayhead(round3(clamped));
  };

  const statusLine = status ?? error;

  return (
    <>
      <div className="panel-header">
        {t('viewer.title')}
        <span style={{ marginLeft: 'auto', display: 'inline-flex', gap: 6, alignItems: 'center' }}>
          <button
            className={`ghost ${safeZones ? 'toggled' : ''}`}
            aria-label={t('viewer.safeZones')}
            aria-pressed={safeZones}
            title={t('viewer.safeZones.title')}
            onClick={() => setSafeZones(!safeZones)}
          >
            <Frame size={13} />
          </button>
          <select
            aria-label={t('viewer.quality')}
            value={quality}
            onChange={(e) => setQuality(e.target.value === 'half' ? 'half' : 'full')}
            style={{ padding: '2px 6px', fontSize: 11 }}
          >
            <option value="full">{t('viewer.quality.full')}</option>
            <option value="half">{t('viewer.quality.half')}</option>
          </select>
        </span>
      </div>
      <div className="viewer-stage" onClick={preview !== null ? stopPreview : undefined}>
        {summary === null ? (
          <div className="empty-state">
            <span>{t('common.noProject')}</span>
          </div>
        ) : !hasContent ? (
          <div className="empty-state">
            <span>{t('viewer.empty')}</span>
          </div>
        ) : (
          <div
            className="viewer-frame-box"
            style={{ aspectRatio: `${summary.settings.width} / ${summary.settings.height}` }}
          >
            {frame !== null ? (
              <img
                src={frame.src}
                alt={t('viewer.frameAlt', { time: formatTimecode(frame.atSeconds, fps) })}
                draggable={false}
              />
            ) : (
              <div className="viewer-loading muted">{t('viewer.rendering')}</div>
            )}
            {safeZones && <SafeZoneOverlay />}
            {preview !== null && (
              <video
                ref={videoRef}
                className="viewer-video"
                src={preview.url}
                autoPlay
                onEnded={advance}
                onTimeUpdate={(e) => {
                  const pb = playbackRef.current;
                  if (pb === null) return;
                  const t = pb.current.start + e.currentTarget.currentTime;
                  // ~4 syncs/sec keeps the timeline playhead moving without
                  // re-render churn on every media frame.
                  if (Math.abs(t - lastSyncRef.current) >= 0.25) {
                    lastSyncRef.current = t;
                    setPlayhead(round3(t));
                  }
                }}
              />
            )}
            {preview !== null && (
              <span className="chip-red viewer-preview-chip">
                <span className="presence-dot" />
                {buffering ? t('viewer.buffering') : t('viewer.playing')}
              </span>
            )}
          </div>
        )}
        {claudeViewing && (
          <span className="chip-red viewer-claude-chip">
            <span className="presence-dot" />
            {t('viewer.claudeViewing')}
          </span>
        )}
      </div>
      <div className="viewer-transport">
        <button className="ghost" aria-label={t('viewer.stepBackSecond')} disabled={!hasContent} onClick={() => step(-1)}>
          <ChevronsLeft size={14} />
        </button>
        <button className="ghost" aria-label={t('viewer.stepBackFrame')} disabled={!hasContent} onClick={() => step(-1 / fps)}>
          <ChevronLeft size={14} />
        </button>
        <button
          className="primary"
          aria-label={preview !== null ? t('viewer.stop') : t('viewer.play')}
          disabled={!hasContent || previewBusy}
          onClick={() => {
            if (preview !== null) stopPreview();
            else void startPreview();
          }}
        >
          {previewBusy ? <Loader2 size={14} className="spin" /> : preview !== null ? <Square size={14} /> : <Play size={14} />}
        </button>
        <button className="ghost" aria-label={t('viewer.stepForwardFrame')} disabled={!hasContent} onClick={() => step(1 / fps)}>
          <ChevronRight size={14} />
        </button>
        <button className="ghost" aria-label={t('viewer.stepForwardSecond')} disabled={!hasContent} onClick={() => step(1)}>
          <ChevronsRight size={14} />
        </button>
        <span className="timecode" style={{ marginLeft: 'auto' }}>
          {formatPosition(playhead, fps, summary?.settings.startTimecode)}
        </span>
        <span className="timecode muted">/ {formatTimecode(duration, fps)}</span>
      </div>
      {statusLine !== null && statusLine !== undefined && (
        <div className="viewer-status muted">
          <AlertTriangle size={12} style={{ flex: 'none', marginTop: 2 }} />
          <span>{statusLine}</span>
        </div>
      )}
    </>
  );
}
