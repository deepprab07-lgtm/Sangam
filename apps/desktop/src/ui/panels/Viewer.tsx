/**
 * Program monitor (Doc 04 §3.1): frame-server view at the playhead (draft
 * while scrubbing, full after it settles), safe-zone overlay, transport row,
 * Full/Half quality, and a 4-second render_preview playback overlay. The red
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
import { formatTimecode, parseFps } from '../components/Timecode.tsx';
import { SafeZoneOverlay } from '../components/SafeZoneOverlay.tsx';
import './panels.css';

const PREVIEW_SECONDS = 4;
const round3 = (n: number): number => Math.round(n * 1000) / 1000;

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export function Viewer() {
  const { summary, playhead, setPlayhead, revision } = useProject();
  const fps = parseFps(summary?.settings.fps);
  const duration = summary?.durationSeconds ?? 0;
  const [quality, setQuality] = useState<'full' | 'half'>('full');
  const [safeZones, setSafeZones] = useState(false);
  const [preview, setPreview] = useState<{ url: string } | null>(null);
  const previewRef = useRef<{ url: string } | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [claudeViewing, setClaudeViewing] = useState(false);

  const frameWidth = quality === 'full' ? 960 : 480;
  const hasContent = summary !== null && duration > 0;
  const { frame, error } = useProgramFrame({
    at: playhead,
    width: frameWidth,
    revision,
    enabled: hasContent && preview === null && !previewBusy,
  });

  const stopPreview = useCallback((): void => {
    const active = previewRef.current;
    if (active) URL.revokeObjectURL(active.url);
    previewRef.current = null;
    setPreview(null);
  }, []);

  const startPreview = useCallback(async (): Promise<void> => {
    if (!hasContent || previewBusy || previewRef.current) return;
    if (playhead >= duration) {
      setStatus('Playhead is past the end of the sequence.');
      return;
    }
    setStatus(null);
    setPreviewBusy(true);
    try {
      const start = round3(playhead);
      const end = round3(Math.min(playhead + PREVIEW_SECONDS, duration));
      const rendered = await invoke('render_preview', { start, end, width: frameWidth });
      const file = await invoke('read_preview_file', { path: rendered.path });
      const bytes = base64ToBytes(file.base64);
      const url = URL.createObjectURL(new Blob([bytes], { type: file.mimeType }));
      const next = { url };
      previewRef.current = next;
      setPreview(next);
    } catch (err) {
      setStatus(describeError(err));
    } finally {
      setPreviewBusy(false);
    }
  }, [hasContent, previewBusy, playhead, duration, frameWidth]);

  const startPreviewRef = useRef(startPreview);
  startPreviewRef.current = startPreview;

  /** Space in the Edit workspace dispatches this (Timeline owns the keymap). */
  useEffect(() => {
    const onToggle = (): void => {
      if (previewRef.current) stopPreview();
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

  /** Never leak the blob URL. */
  useEffect(
    () => () => {
      const active = previewRef.current;
      if (active) URL.revokeObjectURL(active.url);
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
        Program
        <span style={{ marginLeft: 'auto', display: 'inline-flex', gap: 6, alignItems: 'center' }}>
          <button
            className={`ghost ${safeZones ? 'toggled' : ''}`}
            aria-label="Toggle safe zones"
            aria-pressed={safeZones}
            title="Safe-zone overlay (9:16 action/title guides)"
            onClick={() => setSafeZones(!safeZones)}
          >
            <Frame size={13} />
          </button>
          <select
            aria-label="Monitor quality"
            value={quality}
            onChange={(e) => setQuality(e.target.value === 'half' ? 'half' : 'full')}
            style={{ padding: '2px 6px', fontSize: 11 }}
          >
            <option value="full">Full</option>
            <option value="half">Half</option>
          </select>
        </span>
      </div>
      <div className="viewer-stage" onClick={preview !== null ? stopPreview : undefined}>
        {summary === null ? (
          <div className="empty-state">
            <span>No project open.</span>
          </div>
        ) : !hasContent ? (
          <div className="empty-state">
            <span>Timeline is empty — add a clip from the bin to light up the monitor.</span>
          </div>
        ) : (
          <div
            className="viewer-frame-box"
            style={{ aspectRatio: `${summary.settings.width} / ${summary.settings.height}` }}
          >
            {frame !== null ? (
              <img src={frame.src} alt={`Program frame at ${formatTimecode(frame.atSeconds, fps)}`} draggable={false} />
            ) : (
              <div className="viewer-loading muted">Rendering frame…</div>
            )}
            {safeZones && <SafeZoneOverlay />}
            {preview !== null && (
              <video className="viewer-video" src={preview.url} autoPlay onEnded={stopPreview} />
            )}
            {preview !== null && (
              <span className="chip-red viewer-preview-chip">
                <span className="presence-dot" />
                Preview · Esc stops
              </span>
            )}
          </div>
        )}
        {claudeViewing && (
          <span className="chip-red viewer-claude-chip">
            <span className="presence-dot" />
            Claude is viewing this frame
          </span>
        )}
      </div>
      <div className="viewer-transport">
        <button className="ghost" aria-label="Step back 1 second" disabled={!hasContent} onClick={() => step(-1)}>
          <ChevronsLeft size={14} />
        </button>
        <button className="ghost" aria-label="Step back 1 frame" disabled={!hasContent} onClick={() => step(-1 / fps)}>
          <ChevronLeft size={14} />
        </button>
        <button
          className="primary"
          aria-label={preview !== null ? 'Stop preview (Space)' : 'Play preview (Space)'}
          disabled={!hasContent || previewBusy}
          onClick={() => {
            if (preview !== null) stopPreview();
            else void startPreview();
          }}
        >
          {previewBusy ? <Loader2 size={14} className="spin" /> : preview !== null ? <Square size={14} /> : <Play size={14} />}
        </button>
        <button className="ghost" aria-label="Step forward 1 frame" disabled={!hasContent} onClick={() => step(1 / fps)}>
          <ChevronRight size={14} />
        </button>
        <button className="ghost" aria-label="Step forward 1 second" disabled={!hasContent} onClick={() => step(1)}>
          <ChevronsRight size={14} />
        </button>
        <span className="timecode" style={{ marginLeft: 'auto' }}>
          {formatTimecode(playhead, fps)}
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
