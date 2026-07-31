/**
 * Export workspace (Doc 01 §4.4 export presets): preset cards, quality +
 * caption toggles, a red primary Export button that drives start_export and
 * polls get_job_status (via the shared useAiJob pattern — the job queue is
 * generic across kinds, "export" included) until it settles, a result card
 * with download/preview actions, and a session-local export history.
 *
 * Presets are honest: start_export has no resolution override (exportSequence
 * always renders at the sequence's own width/height), so only "Match
 * sequence" reflects what will actually happen. The other presets are shown
 * for orientation and note plainly that the sequence's own size is what gets
 * exported — never a faked resolution switch.
 */

import { useEffect, useRef, useState } from 'react';
import { Check, CircleAlert, Download, Play } from 'lucide-react';
import { invoke } from '../api.ts';
import { useProject } from '../store.tsx';
import { useAiJob } from '../hooks/useAiJob.ts';
import { describeError } from '../hooks/errors.ts';
import { baseName } from '../hooks/useMediaList.ts';
import { formatTimecode, parseFps } from '../components/Timecode.tsx';
import './export.css';

interface ExportResult {
  outputPath: string;
  srtPaths: string[];
  durationSeconds: number;
  wallTimeSeconds: number;
}

interface HistoryEntry extends ExportResult {
  when: number;
}

type PresetId = 'reels' | 'square' | 'landscape' | 'match';
type QualityId = 'high' | 'balanced' | 'small';

const QUALITY_OPTIONS: Array<{ id: QualityId; label: string; crf: number }> = [
  { id: 'high', label: 'High (crf 18)', crf: 18 },
  { id: 'balanced', label: 'Balanced (crf 20)', crf: 20 },
  { id: 'small', label: 'Small (crf 24)', crf: 24 },
];

function isExportResult(v: unknown): v is ExportResult {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { outputPath?: unknown }).outputPath === 'string' &&
    Array.isArray((v as { srtPaths?: unknown }).srtPaths)
  );
}

function sanitizeFileName(input: string): string {
  const base = input.split(/[\\/]/).pop() ?? '';
  const trimmed = base.trim();
  return trimmed.length > 0 ? trimmed : 'export.mp4';
}

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function formatWhen(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function PresetGlyph({ w, h }: { w: number; h: number }) {
  const short = 30;
  const style =
    w >= h
      ? { width: short, height: Math.max(6, Math.round((short * h) / w)) }
      : { width: Math.max(6, Math.round((short * w) / h)), height: short };
  return (
    <span className="export-glyph">
      <span className="export-glyph-box" style={style} />
    </span>
  );
}

function FileRow({
  path,
  kind,
  onSave,
  onPreview,
  saving,
}: {
  path: string;
  kind: 'video' | 'srt';
  onSave: (path: string) => void;
  onPreview?: (path: string) => void;
  saving: boolean;
}) {
  return (
    <div className="export-file-row">
      <span className="export-file-path timecode" title={path}>
        {path}
      </span>
      <span className="export-file-actions">
        {kind === 'video' && onPreview && (
          <button onClick={() => onPreview(path)} title="Preview this export">
            <Play size={13} />
            Preview
          </button>
        )}
        <button disabled={saving} onClick={() => onSave(path)} title="Download to this computer">
          <Download size={13} />
          {saving ? 'Saving…' : 'Save to this computer'}
        </button>
      </span>
    </div>
  );
}

export function ExportWorkspace() {
  const { summary } = useProject();
  const { status, busy, start } = useAiJob();
  const [preset, setPreset] = useState<PresetId>('match');
  const [fileName, setFileName] = useState('export.mp4');
  const [quality, setQuality] = useState<QualityId>('balanced');
  const [burnCaptions, setBurnCaptions] = useState(true);
  const [writeSrt, setWriteSrt] = useState(true);
  const [overwrite, setOverwrite] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [savingPath, setSavingPath] = useState<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const currentJobId = useRef<string | null>(null);
  const recorded = useRef<Set<string>>(new Set());
  const previewObjectUrl = useRef<string | null>(null);

  const fps = parseFps(summary?.settings.fps);
  const duration = summary?.durationSeconds ?? 0;
  const captionTrackCount = summary?.captionTracks.length ?? 0;
  const emptyTimeline = summary === null || duration <= 0;
  const seqW = summary?.settings.width ?? 0;
  const seqH = summary?.settings.height ?? 0;

  const presets: Array<{ id: PresetId; label: string; w: number; h: number }> = [
    { id: 'reels', label: 'Reels / Shorts 9:16', w: 1080, h: 1920 },
    { id: 'square', label: 'Square 1:1', w: 1080, h: 1080 },
    { id: 'landscape', label: 'Landscape 16:9', w: 1920, h: 1080 },
    { id: 'match', label: 'Match sequence', w: seqW, h: seqH },
  ];
  const activePreset = presets.find((p) => p.id === preset) ?? presets[3]!;
  const presetDiffersFromSequence =
    activePreset.id !== 'match' && (activePreset.w !== seqW || activePreset.h !== seqH);

  useEffect(() => {
    if (status?.state !== 'done') return;
    const jobId = currentJobId.current;
    if (jobId === null || recorded.current.has(jobId)) return;
    recorded.current.add(jobId);
    if (isExportResult(status.result)) {
      const result = status.result;
      setHistory((prev) => [{ ...result, when: Date.now() }, ...prev]);
    }
  }, [status]);

  useEffect(() => {
    return () => {
      if (previewObjectUrl.current) URL.revokeObjectURL(previewObjectUrl.current);
    };
  }, []);

  const runExport = async (): Promise<void> => {
    if (emptyTimeline || busy) return;
    setError(null);
    const q = QUALITY_OPTIONS.find((opt) => opt.id === quality) ?? QUALITY_OPTIONS[1]!;
    try {
      const res = await invoke('start_export', {
        fileName: sanitizeFileName(fileName),
        crf: q.crf,
        writeSrt,
        burnCaptions,
        overwrite,
      });
      currentJobId.current = res.jobId;
      start(res.jobId);
    } catch (err) {
      setError(describeError(err));
    }
  };

  const saveFile = async (path: string): Promise<void> => {
    setSavingPath(path);
    setError(null);
    try {
      const file = await invoke('read_preview_file', { path });
      const bytes = base64ToBytes(file.base64);
      const url = URL.createObjectURL(new Blob([bytes], { type: file.mimeType }));
      const a = document.createElement('a');
      a.href = url;
      a.download = baseName(path);
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setSavingPath(null);
    }
  };

  const previewFile = async (path: string): Promise<void> => {
    setError(null);
    try {
      const file = await invoke('read_preview_file', { path });
      const bytes = base64ToBytes(file.base64);
      const url = URL.createObjectURL(new Blob([bytes], { type: file.mimeType }));
      if (previewObjectUrl.current) URL.revokeObjectURL(previewObjectUrl.current);
      previewObjectUrl.current = url;
      setPreviewUrl(url);
    } catch (err) {
      setError(describeError(err));
    }
  };

  const latestResult = isExportResult(status?.result) ? (status.result as ExportResult) : null;
  const jobError = status?.state === 'error' ? (status.error ?? 'export failed') : null;

  return (
    <div className="workspace-grid" style={{ gridTemplateColumns: '1fr' }}>
      <div className="panel export-shell">
        <div className="panel-header">Export</div>
        {summary === null ? (
          <div className="empty-state">
            <span>No project open.</span>
          </div>
        ) : (
          <div className="export-body">
            {emptyTimeline && (
              <p className="muted export-empty-note">
                <CircleAlert size={12} />
                Timeline is empty — add clips in the Edit workspace before exporting.
              </p>
            )}
            <div className="export-presets" role="radiogroup" aria-label="Export preset">
              {presets.map((p) => (
                <button
                  key={p.id}
                  className={`export-preset-card ${preset === p.id ? 'active' : ''}`}
                  role="radio"
                  aria-checked={preset === p.id}
                  onClick={() => setPreset(p.id)}
                >
                  <PresetGlyph w={p.w || 16} h={p.h || 9} />
                  <strong>{p.label}</strong>
                  <span className="muted timecode">
                    {p.id === 'match' ? `${seqW}×${seqH}` : `${p.w}×${p.h}`}
                  </span>
                </button>
              ))}
            </div>
            {presetDiffersFromSequence && (
              <p className="muted export-preset-note">
                <CircleAlert size={12} />
                Sequence is {seqW}×{seqH} — this preset exports as-is at sequence size (Sangam does not
                resample resolution on export yet).
              </p>
            )}

            <div className="export-options">
              <label>
                File name
                <input
                  type="text"
                  value={fileName}
                  disabled={busy}
                  onChange={(e) => setFileName(e.target.value)}
                  onBlur={() => setFileName((v) => sanitizeFileName(v))}
                />
              </label>
              <label>
                Quality
                <select value={quality} disabled={busy} onChange={(e) => setQuality(e.target.value as QualityId)}>
                  {QUALITY_OPTIONS.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div className="export-toggles">
              <label className="export-toggle">
                <input
                  type="checkbox"
                  checked={burnCaptions}
                  disabled={busy}
                  onChange={(e) => setBurnCaptions(e.target.checked)}
                />
                Burn captions
              </label>
              <label className="export-toggle">
                <input
                  type="checkbox"
                  checked={writeSrt}
                  disabled={busy}
                  onChange={(e) => setWriteSrt(e.target.checked)}
                />
                Write SRT sidecar
              </label>
              <label className="export-toggle">
                <input
                  type="checkbox"
                  checked={overwrite}
                  disabled={busy}
                  onChange={(e) => setOverwrite(e.target.checked)}
                />
                Overwrite if exists
              </label>
            </div>

            <p className="muted export-summary">
              {formatTimecode(duration, fps)} · {captionTrackCount} caption track{captionTrackCount === 1 ? '' : 's'}
            </p>

            <button className="primary export-run" disabled={emptyTimeline || busy} onClick={() => void runExport()}>
              <Play size={14} />
              Export
            </button>

            {status && busy && (
              <div className="aitools-progress export-progress">
                <div className="aitools-progress-track">
                  <div className="aitools-progress-fill" style={{ width: `${Math.round(status.progress * 100)}%` }} />
                </div>
                <span className="muted">
                  {status.state} · {Math.round(status.progress * 100)}%
                </span>
              </div>
            )}

            {(jobError || error) && (
              <div className="export-error">
                <CircleAlert size={13} />
                <span>{jobError ?? error}</span>
              </div>
            )}

            {status?.state === 'done' && latestResult && (
              <div className="export-result">
                <div className="export-result-head">
                  <Check size={13} className="ok" />
                  <span>Export complete</span>
                </div>
                <FileRow
                  path={latestResult.outputPath}
                  kind="video"
                  onSave={(p) => void saveFile(p)}
                  onPreview={(p) => void previewFile(p)}
                  saving={savingPath === latestResult.outputPath}
                />
                {latestResult.srtPaths.map((p) => (
                  <FileRow key={p} path={p} kind="srt" onSave={(path) => void saveFile(path)} saving={savingPath === p} />
                ))}
                {previewUrl && (
                  <video className="export-preview-video" src={previewUrl} controls autoPlay />
                )}
              </div>
            )}

            {history.length > 0 && (
              <div className="export-history">
                <div className="panel-header export-history-header">Export history (this session)</div>
                <ul>
                  {history.map((entry, i) => (
                    <li key={`${entry.outputPath}-${entry.when}-${i}`}>
                      <span className="export-file-path timecode">{entry.outputPath}</span>
                      <span className="muted">
                        {formatTimecode(entry.durationSeconds, fps)} · {formatWhen(entry.when)}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
