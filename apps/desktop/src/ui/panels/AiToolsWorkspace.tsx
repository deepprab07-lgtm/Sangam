/**
 * AI Tools workspace (Doc 04 §3.3): a left module rail (Enhance, Voice,
 * Reframe, Beats, Viral Clips, Silence) and a main pane per module — media
 * selector, mode/params controls, a red primary Run button that calls
 * run_ai_job and polls get_job_status until it settles.
 *
 * Media-producing jobs (Enhance, Voice, Reframe) land in the bin via the
 * normal poll_state refresh (store.tsx watches seq); this workspace just
 * reports the new media id. Data jobs (Beats, Viral Clips, Silence) render
 * their JSON result directly.
 */

import { useEffect, useState } from 'react';
import {
  Check,
  CircleAlert,
  Clock,
  Crop,
  Eraser,
  Flame,
  Loader2,
  Mic,
  Music,
  Play,
  Plus,
  Sparkles,
  Trash2,
  VolumeX,
  type LucideIcon,
} from 'lucide-react';
import { invoke } from '../api.ts';
import { useProject } from '../store.tsx';
import { useMediaList, type MediaListItem } from '../hooks/useMediaList.ts';
import { useAiJob, type AiJobStatus } from '../hooks/useAiJob.ts';
import { describeError, describeIssues } from '../hooks/errors.ts';
import { planSilenceRemoval, asSeconds, type TimelineClipLite } from '../hooks/silenceOps.ts';
import type { AiJobKind, CommandMap, WireEditOp } from '../../shared/commands.ts';
import './aitools.css';

type ModuleId = AiJobKind;

const MODULES: Array<{ id: ModuleId; label: string; icon: LucideIcon }> = [
  { id: 'enhance', label: 'Enhance', icon: Sparkles },
  { id: 'voice', label: 'Voice', icon: Mic },
  { id: 'reframe', label: 'Reframe', icon: Crop },
  { id: 'background', label: 'Background', icon: Eraser },
  { id: 'beats', label: 'Beats', icon: Music },
  { id: 'clips', label: 'Viral Clips', icon: Flame },
  { id: 'silence', label: 'Silence', icon: VolumeX },
];

function formatEta(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return 'unknown';
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const mins = seconds / 60;
  if (mins < 60) return `${mins < 10 ? mins.toFixed(1) : Math.round(mins)} min`;
  return `${(mins / 60).toFixed(1)} hr`;
}

function formatClock(seconds: number): string {
  const s = Math.max(0, seconds);
  const m = Math.floor(s / 60);
  const rem = (s - m * 60).toFixed(1).padStart(4, '0');
  return `${m}:${rem}`;
}

function parseSpeed(speed: string): number {
  const [num, den] = speed.split('/').map(Number);
  return num !== undefined && den !== undefined && den !== 0 ? num / den : 1;
}

function resultRecord(status: AiJobStatus | null): Record<string, unknown> {
  return status && typeof status.result === 'object' && status.result !== null
    ? (status.result as Record<string, unknown>)
    : {};
}

/* ------------------------------------------------------------------ */
/* Shared pieces                                                       */
/* ------------------------------------------------------------------ */

function MediaSelect({
  items,
  value,
  onChange,
}: {
  items: MediaListItem[];
  value: string;
  onChange: (id: string) => void;
}) {
  return (
    <select aria-label="Media" value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">Select media…</option>
      {items
        .filter((m) => m.kind !== 'image')
        .map((m) => (
          <option key={m.id} value={m.id}>
            {m.name} ({m.durationSeconds.toFixed(1)}s)
          </option>
        ))}
    </select>
  );
}

function JobProgress({ status }: { status: AiJobStatus }) {
  return (
    <div className="aitools-progress">
      <div className="aitools-progress-track">
        <div className="aitools-progress-fill" style={{ width: `${Math.round(status.progress * 100)}%` }} />
      </div>
      <span className="muted">
        {status.state} · {Math.round(status.progress * 100)}%
      </span>
    </div>
  );
}

function ErrorRow({ text }: { text: string }) {
  return (
    <div className="aitools-error">
      <CircleAlert size={13} />
      <span>{text}</span>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Enhance                                                              */
/* ------------------------------------------------------------------ */

const ENHANCE_MODES = [
  { id: 'smooth60', label: 'Smooth 60fps' },
  { id: 'smooth90', label: 'Smooth 90fps' },
  { id: 'denoise', label: 'Denoise' },
  { id: 'upscale2x', label: 'Upscale 2x' },
] as const;

function EnhanceModule({ mediaId }: { mediaId: string }) {
  const { refresh } = useProject();
  const [mode, setMode] = useState<(typeof ENHANCE_MODES)[number]['id']>('smooth60');
  const [estimate, setEstimate] = useState<{ etaSeconds: number; backend: string } | null>(null);
  const [estimating, setEstimating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { status, busy, start, reset } = useAiJob();

  useEffect(() => {
    reset();
    setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mediaId]);

  useEffect(() => {
    if (mediaId === '') {
      setEstimate(null);
      return;
    }
    let cancelled = false;
    setEstimating(true);
    invoke('estimate_ai_job', { kind: 'enhance', mediaId, params: { mode } })
      .then((res) => {
        if (!cancelled) setEstimate(res);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setEstimate(null);
          setError(describeError(err));
        }
      })
      .finally(() => {
        if (!cancelled) setEstimating(false);
      });
    return () => {
      cancelled = true;
    };
  }, [mediaId, mode]);

  useEffect(() => {
    if (status?.state === 'done') void refresh();
  }, [status?.state, refresh]);

  const run = async (): Promise<void> => {
    if (mediaId === '') return;
    setError(null);
    try {
      const res = await invoke('run_ai_job', { kind: 'enhance', mediaId, params: { mode } });
      start(res.jobId);
    } catch (err) {
      setError(describeError(err));
    }
  };

  const result = resultRecord(status);

  return (
    <div className="aitools-module">
      <p className="muted">
        Motion-compensated fps smoothing, denoise, or 2x upscale — ffmpeg on CPU by default, RIFE /
        Real-ESRGAN when a GPU backend is configured. Output is new media; the original is never touched.
      </p>
      <div className="aitools-controls">
        <label>
          Mode
          <select value={mode} onChange={(e) => setMode(e.target.value as typeof mode)} disabled={busy}>
            {ENHANCE_MODES.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="aitools-estimate muted">
        <Clock size={12} />
        {mediaId === '' ? (
          <span>Select media to see a time estimate.</span>
        ) : estimating ? (
          <span>
            <Loader2 size={12} className="claude-spin" /> estimating…
          </span>
        ) : estimate ? (
          <span>
            ~{formatEta(estimate.etaSeconds)} on this machine ({estimate.backend})
          </span>
        ) : (
          <span>No estimate available.</span>
        )}
      </div>
      <button className="primary aitools-run" disabled={mediaId === '' || busy} onClick={() => void run()}>
        <Play size={14} />
        Run
      </button>
      {status && busy && <JobProgress status={status} />}
      {status?.state === 'error' && <ErrorRow text={status.error ?? 'job failed'} />}
      {status?.state === 'done' && (
        <div className="aitools-result">
          <Check size={13} className="ok" />
          <span>Added to bin as {typeof result['newMediaId'] === 'string' ? result['newMediaId'] : '—'}</span>
        </div>
      )}
      {error && <ErrorRow text={error} />}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Voice                                                                */
/* ------------------------------------------------------------------ */

function VoiceModule({ mediaId }: { mediaId: string }) {
  const { refresh } = useProject();
  const [profile, setProfile] = useState<'clean' | 'podcast'>('clean');
  const [targetLufs, setTargetLufs] = useState(-14);
  const [error, setError] = useState<string | null>(null);
  const { status, busy, start, reset } = useAiJob();

  useEffect(() => {
    reset();
    setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mediaId]);

  useEffect(() => {
    if (status?.state === 'done') void refresh();
  }, [status?.state, refresh]);

  const run = async (): Promise<void> => {
    if (mediaId === '') return;
    setError(null);
    try {
      const res = await invoke('run_ai_job', { kind: 'voice', mediaId, params: { profile, targetLufs } });
      start(res.jobId);
    } catch (err) {
      setError(describeError(err));
    }
  };

  const result = resultRecord(status);

  return (
    <div className="aitools-module">
      <p className="muted">Denoise, high/low-pass, and loudness-normalize a clip's audio. Video is untouched.</p>
      <div className="aitools-controls">
        <label>
          Profile
          <select value={profile} onChange={(e) => setProfile(e.target.value as typeof profile)} disabled={busy}>
            <option value="clean">Clean</option>
            <option value="podcast">Podcast</option>
          </select>
        </label>
        <label>
          Target LUFS
          <input
            type="number"
            value={targetLufs}
            step={0.5}
            disabled={busy}
            onChange={(e) => setTargetLufs(Number(e.target.value))}
          />
        </label>
      </div>
      <button className="primary aitools-run" disabled={mediaId === '' || busy} onClick={() => void run()}>
        <Play size={14} />
        Run
      </button>
      {status && busy && <JobProgress status={status} />}
      {status?.state === 'error' && <ErrorRow text={status.error ?? 'job failed'} />}
      {status?.state === 'done' && (
        <div className="aitools-result">
          <Check size={13} className="ok" />
          <span>Added to bin as {typeof result['newMediaId'] === 'string' ? result['newMediaId'] : '—'}</span>
        </div>
      )}
      {error && <ErrorRow text={error} />}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Reframe                                                              */
/* ------------------------------------------------------------------ */

function ReframeModule({ mediaId }: { mediaId: string }) {
  const { refresh } = useProject();
  const [target, setTarget] = useState<'9x16' | '1x1' | '4x5'>('9x16');
  const [strategy, setStrategy] = useState<'auto' | 'center'>('auto');
  const [error, setError] = useState<string | null>(null);
  const { status, busy, start, reset } = useAiJob();

  useEffect(() => {
    reset();
    setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mediaId]);

  useEffect(() => {
    if (status?.state === 'done') void refresh();
  }, [status?.state, refresh]);

  const run = async (): Promise<void> => {
    if (mediaId === '') return;
    setError(null);
    try {
      const res = await invoke('run_ai_job', { kind: 'reframe', mediaId, params: { target, strategy } });
      start(res.jobId);
    } catch (err) {
      setError(describeError(err));
    }
  };

  const result = resultRecord(status);

  return (
    <div className="aitools-module">
      <p className="muted">
        Auto-reframe to 9:16 / 1:1 / 4:5 — centered crop by default, face-tracked when a MediaPipe backend is
        available (strategy "auto").
      </p>
      <div className="aitools-controls">
        <label>
          Target ratio
          <select value={target} onChange={(e) => setTarget(e.target.value as typeof target)} disabled={busy}>
            <option value="9x16">9:16 (Shorts/Reels)</option>
            <option value="1x1">1:1 (Square)</option>
            <option value="4x5">4:5 (Portrait)</option>
          </select>
        </label>
        <label>
          Strategy
          <select value={strategy} onChange={(e) => setStrategy(e.target.value as typeof strategy)} disabled={busy}>
            <option value="auto">Auto (face-tracked)</option>
            <option value="center">Center crop</option>
          </select>
        </label>
      </div>
      <button className="primary aitools-run" disabled={mediaId === '' || busy} onClick={() => void run()}>
        <Play size={14} />
        Run
      </button>
      {status && busy && <JobProgress status={status} />}
      {status?.state === 'error' && <ErrorRow text={status.error ?? 'job failed'} />}
      {status?.state === 'done' && (
        <div className="aitools-result">
          <Check size={13} className="ok" />
          <span>Added to bin as {typeof result['newMediaId'] === 'string' ? result['newMediaId'] : '—'}</span>
        </div>
      )}
      {error && <ErrorRow text={error} />}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Beats                                                                */
/* ------------------------------------------------------------------ */

function BackgroundModule({ mediaId }: { mediaId: string }) {
  const { refresh } = useProject();
  const [mode, setMode] = useState<'blur' | 'color' | 'remove'>('blur');
  const [quality, setQuality] = useState<'best' | 'balanced' | 'fast' | 'auto'>('auto');
  const [bgColor, setBgColor] = useState('0x00FF00');
  const [blur, setBlur] = useState(25);
  const [error, setError] = useState<string | null>(null);
  const [probe, setProbe] = useState<
    | { state: 'checking' }
    | { state: 'ready'; backend: string; etaSeconds: number; device?: string; backendDetail?: string; model?: string; stride?: number }
    | { state: 'failed'; message: string }
    | null
  >(null);
  const [doctor, setDoctor] = useState<
    | { state: 'running' }
    | { state: 'done'; report: CommandMap['ai_doctor']['result'] }
    | { state: 'failed'; message: string }
    | null
  >(null);
  const { status, busy, start, reset } = useAiJob();

  useEffect(() => {
    reset();
    setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mediaId]);

  const qualityParams = (): Record<string, unknown> =>
    quality === 'best'
      ? { model: 'best', stride: 1 }
      : quality === 'balanced'
        ? { model: 'best', stride: 2 }
        : quality === 'fast'
          ? { model: 'fast', stride: 2 }
          : { autoBudget: 300 };

  // Probe which backend WILL run before the user commits to a job — the #1
  // support question is "why did the mock run / why is my GPU idle". Every
  // state is visible: checking (rembg import can take many seconds on
  // Windows), ready, or failed with the reason — never a silent nothing.
  useEffect(() => {
    if (mediaId === '') {
      setProbe(null);
      return;
    }
    let cancelled = false;
    setProbe({ state: 'checking' });
    invoke('estimate_ai_job', { kind: 'background', mediaId, params: { mode, ...qualityParams() } })
      .then((res) => {
        if (!cancelled) {
          setProbe({
            state: 'ready',
            backend: res.backend,
            etaSeconds: res.etaSeconds,
            ...(res.model !== undefined ? { model: res.model } : {}),
            ...(res.stride !== undefined ? { stride: res.stride } : {}),
            ...(res.device !== undefined ? { device: res.device } : {}),
            ...(res.backendDetail !== undefined ? { backendDetail: res.backendDetail } : {}),
          });
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) setProbe({ state: 'failed', message: describeError(err) });
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mediaId, mode, quality]);

  const runDoctor = async (): Promise<void> => {
    setDoctor({ state: 'running' });
    try {
      const report = await invoke('ai_doctor', {});
      setDoctor({ state: 'done', report });
    } catch (err) {
      setDoctor({ state: 'failed', message: describeError(err) });
    }
  };

  useEffect(() => {
    if (status?.state === 'done') void refresh();
  }, [status?.state, refresh]);

  const run = async (): Promise<void> => {
    if (mediaId === '') return;
    setError(null);
    try {
      const params: Record<string, unknown> = { mode, ...qualityParams() };
      if (mode === 'color') params['bgColor'] = bgColor;
      if (mode === 'blur') params['blur'] = blur;
      const res = await invoke('run_ai_job', { kind: 'background', mediaId, params });
      start(res.jobId);
    } catch (err) {
      setError(describeError(err));
    }
  };

  const result = resultRecord(status);
  const ranBackend = typeof result['backend'] === 'string' ? result['backend'] : null;

  return (
    <div className="aitools-module">
      <p className="muted">
        AI background removal — no green screen. Blur the background, replace it with a color, or export a
        transparent WebM. Uses the rembg/BiRefNet model on a GPU machine; without it a deterministic mock
        matte runs that only proves the pipeline (the result says which backend ran).
      </p>
      {probe?.state === 'checking' && <p className="muted">Checking AI backend (imports the model stack — can take a moment)…</p>}
      {probe?.state === 'failed' && <ErrorRow text={`Backend check failed: ${probe.message}`} />}
      {probe?.state === 'ready' && probe.backend === 'mock' && (
        <ErrorRow
          text={
            'Real AI matte NOT available — running would use the placeholder rectangle matte. ' +
            (probe.backendDetail ?? 'Install rembg into the same Python the app launches.')
          }
        />
      )}
      {probe?.state === 'ready' && probe.backend !== 'mock' && (
        <p className={probe.device === 'cuda' ? 'muted' : ''}>
          {probe.device === 'cuda'
            ? `Model ready: ${probe.backend} on GPU (CUDA). Estimated ~${formatEta(probe.etaSeconds)} for this clip` +
              (probe.model !== undefined ? ` (${probe.model} model, every ${probe.stride ?? 1} frame${(probe.stride ?? 1) > 1 ? 's' : ''}).` : '.')
            : `Model found but will run on CPU (slow) — estimated ~${formatEta(probe.etaSeconds)}. ${probe.backendDetail ?? ''}`}
        </p>
      )}
      {probe?.state === 'ready' && probe.backend !== 'mock' && probe.etaSeconds > 600 && (
        <ErrorRow
          text={
            `This is per-frame AI on a long clip (~${formatEta(probe.etaSeconds)}). ` +
            'Tip: razor a 10-20s test cut on the timeline, export it, and run Background on that first.'
          }
        />
      )}
      <div>
        <button className="ghost" disabled={doctor?.state === 'running'} onClick={() => void runDoctor()}>
          {doctor?.state === 'running' ? 'Checking GPU setup…' : 'Check GPU setup'}
        </button>
      </div>
      {doctor?.state === 'failed' && <ErrorRow text={doctor.message} />}
      {doctor?.state === 'done' && (
        <pre className="aitools-doctor">
          {`python:      ${doctor.report.pythonExecutable} (${doctor.report.pythonVersion})\n` +
            `onnxruntime: ${doctor.report.ortVersion ?? 'n/a'} [${doctor.report.ortPackages}]\n` +
            `providers:   ${doctor.report.providers.join(', ') || 'none'}\n` +
            `device:      ${doctor.report.device}\n` +
            `rembg:       ${doctor.report.rembg}\n` +
            doctor.report.advice.map((a) => `advice:      ${a}`).join('\n')}
        </pre>
      )}
      <div className="aitools-controls">
        <label>
          Mode
          <select value={mode} onChange={(e) => setMode(e.target.value as typeof mode)} disabled={busy}>
            <option value="blur">Blur background</option>
            <option value="color">Solid color background</option>
            <option value="remove">Remove (transparent WebM)</option>
          </select>
        </label>
        <label>
          Quality / speed
          <select value={quality} onChange={(e) => setQuality(e.target.value as typeof quality)} disabled={busy}>
            <option value="auto">Auto (fit ~5 min)</option>
            <option value="best">Best (every frame)</option>
            <option value="balanced">Balanced (every 2nd frame)</option>
            <option value="fast">Fast (small model)</option>
          </select>
        </label>
        {mode === 'color' && (
          <label>
            Color (0xRRGGBB)
            <input value={bgColor} onChange={(e) => setBgColor(e.target.value)} disabled={busy} />
          </label>
        )}
        {mode === 'blur' && (
          <label>
            Blur strength
            <input
              type="number"
              min={2}
              max={80}
              value={blur}
              onChange={(e) => setBlur(Number(e.target.value))}
              disabled={busy}
            />
          </label>
        )}
      </div>
      <button className="primary aitools-run" disabled={mediaId === '' || busy} onClick={() => void run()}>
        <Play size={14} />
        Run
      </button>
      {status && busy && <JobProgress status={status} />}
      {status?.state === 'error' && <ErrorRow text={status.error ?? 'job failed'} />}
      {status?.state === 'done' && (
        <div className="aitools-result">
          <Check size={13} className="ok" />
          <span>
            Added to bin as {typeof result['newMediaId'] === 'string' ? result['newMediaId'] : '—'}
            {ranBackend !== null && ` · backend: ${ranBackend}`}
            {ranBackend === 'mock' && ' (pipeline test only — install rembg on a GPU machine for real mattes)'}
          </span>
        </div>
      )}
      {error && <ErrorRow text={error} />}
    </div>
  );
}

function BeatsModule({ mediaId }: { mediaId: string }) {
  const [minBpm, setMinBpm] = useState(60);
  const [maxBpm, setMaxBpm] = useState(200);
  const [error, setError] = useState<string | null>(null);
  const { status, busy, start, reset } = useAiJob();

  useEffect(() => {
    reset();
    setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mediaId]);

  const run = async (): Promise<void> => {
    if (mediaId === '') return;
    setError(null);
    try {
      const res = await invoke('run_ai_job', { kind: 'beats', mediaId, params: { minBpm, maxBpm } });
      start(res.jobId);
    } catch (err) {
      setError(describeError(err));
    }
  };

  const result = resultRecord(status);
  const bpm = typeof result['bpm'] === 'number' ? result['bpm'] : null;
  const beats = Array.isArray(result['beats']) ? (result['beats'] as unknown[]) : [];

  return (
    <div className="aitools-module">
      <p className="muted">Detect the beat grid of a clip's audio — deterministic PCM onset picker, librosa when available.</p>
      <div className="aitools-controls">
        <label>
          Min BPM
          <input type="number" value={minBpm} disabled={busy} onChange={(e) => setMinBpm(Number(e.target.value))} />
        </label>
        <label>
          Max BPM
          <input type="number" value={maxBpm} disabled={busy} onChange={(e) => setMaxBpm(Number(e.target.value))} />
        </label>
      </div>
      <button className="primary aitools-run" disabled={mediaId === '' || busy} onClick={() => void run()}>
        <Play size={14} />
        Run
      </button>
      {status && busy && <JobProgress status={status} />}
      {status?.state === 'error' && <ErrorRow text={status.error ?? 'job failed'} />}
      {status?.state === 'done' && bpm !== null && (
        <div className="aitools-result">
          <Check size={13} className="ok" />
          <span>
            BPM: {bpm.toFixed(1)} · {beats.length} beat{beats.length === 1 ? '' : 's'} detected
          </span>
        </div>
      )}
      {error && <ErrorRow text={error} />}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Viral Clips                                                         */
/* ------------------------------------------------------------------ */

interface ClipCandidate {
  title: string;
  start: number | { num: number; den: number };
  dur: number | { num: number; den: number };
  score: number;
  reason: string;
}

function ClipsModule({ mediaId }: { mediaId: string }) {
  const { summary, mutate } = useProject();
  const [count, setCount] = useState(6);
  const [minDur, setMinDur] = useState(15);
  const [maxDur, setMaxDur] = useState(45);
  const [error, setError] = useState<string | null>(null);
  const [addedIndices, setAddedIndices] = useState<Set<number>>(new Set());
  const { status, busy, start, reset } = useAiJob();

  useEffect(() => {
    reset();
    setError(null);
    setAddedIndices(new Set());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mediaId]);

  const run = async (): Promise<void> => {
    if (mediaId === '') return;
    setError(null);
    setAddedIndices(new Set());
    try {
      const res = await invoke('run_ai_job', { kind: 'clips', mediaId, params: { count, minDur, maxDur } });
      start(res.jobId);
    } catch (err) {
      setError(describeError(err));
    }
  };

  const result = resultRecord(status);
  const candidates = Array.isArray(result['candidates']) ? (result['candidates'] as ClipCandidate[]) : [];

  const addToTimeline = async (candidate: ClipCandidate, index: number): Promise<void> => {
    if (mediaId === '' || !summary) return;
    setError(null);
    try {
      let trackId = summary.tracks.find((t) => t.kind === 'video')?.id;
      if (trackId === undefined) {
        // Created ids are minted engine-side — an empty timeline needs the
        // add_track batch to land before add_clip can name its track.
        const created = await invoke('apply_edits', {
          ops: [{ op: 'add_track', kind: 'video' }],
          description: 'add video track for viral clip',
        });
        if (!created.ok) throw new Error(describeIssues(created.issues));
        trackId = created.results?.[0]?.created[0];
        if (trackId === undefined) throw new Error('add_track reported no new track id');
      }
      const ops: WireEditOp[] = [
        {
          op: 'add_clip',
          track: trackId,
          media: mediaId,
          start: summary.durationSeconds,
          in: candidate.start,
          dur: candidate.dur,
        },
      ];
      const res = await mutate(() =>
        invoke('apply_edits', { ops, description: `add viral clip "${candidate.title}"` }),
      );
      if (!res.ok) throw new Error(describeIssues(res.issues));
      setAddedIndices((prev) => new Set(prev).add(index));
    } catch (err) {
      setError(describeError(err));
    }
  };

  return (
    <div className="aitools-module">
      <p className="muted">
        Transcript → heuristic virality scoring → ranked clip candidates. Omit a transcript and Sangam
        auto-transcribes first. Every clip is a real, editable timeline sequence once added.
      </p>
      <div className="aitools-controls">
        <label>
          Candidates
          <input type="number" min={1} value={count} disabled={busy} onChange={(e) => setCount(Number(e.target.value))} />
        </label>
        <label>
          Min duration (s)
          <input type="number" min={1} value={minDur} disabled={busy} onChange={(e) => setMinDur(Number(e.target.value))} />
        </label>
        <label>
          Max duration (s)
          <input type="number" min={1} value={maxDur} disabled={busy} onChange={(e) => setMaxDur(Number(e.target.value))} />
        </label>
      </div>
      <button className="primary aitools-run" disabled={mediaId === '' || busy} onClick={() => void run()}>
        <Play size={14} />
        Run
      </button>
      {status && busy && <JobProgress status={status} />}
      {status?.state === 'error' && <ErrorRow text={status.error ?? 'job failed'} />}
      {status?.state === 'done' && candidates.length > 0 && (
        <div className="aitools-candidates">
          {candidates.map((c, i) => {
            const startS = asSeconds(c.start);
            const durS = asSeconds(c.dur);
            return (
              <div className="aitools-candidate-card" key={`${c.title}-${i}`}>
                <div className="aitools-candidate-head">
                  <strong>{c.title}</strong>
                  <span className="timecode muted">
                    {formatClock(startS)} – {formatClock(startS + durS)}
                  </span>
                </div>
                <div className="aitools-score-track">
                  <div className="aitools-score-fill" style={{ width: `${Math.round(Math.min(1, Math.max(0, c.score)) * 100)}%` }} />
                </div>
                <p className="muted aitools-candidate-reason">{c.reason}</p>
                <button
                  disabled={addedIndices.has(i)}
                  onClick={() => void addToTimeline(c, i)}
                  title="apply_edits add_clip on the first video track at the sequence end"
                >
                  {addedIndices.has(i) ? <Check size={13} /> : <Plus size={13} />}
                  {addedIndices.has(i) ? 'Added' : 'Create sequence clip'}
                </button>
              </div>
            );
          })}
        </div>
      )}
      {error && <ErrorRow text={error} />}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Silence                                                              */
/* ------------------------------------------------------------------ */

interface SilenceEntry {
  start: number | { num: number; den: number };
  dur: number | { num: number; den: number };
}

function SilenceModule({ mediaId }: { mediaId: string }) {
  const { summary, mutate } = useProject();
  const [threshold, setThreshold] = useState(-35);
  const [minDuration, setMinDuration] = useState(0.45);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removed, setRemoved] = useState(false);
  const { status, busy, start, reset } = useAiJob();

  useEffect(() => {
    reset();
    setError(null);
    setRemoved(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mediaId]);

  const run = async (): Promise<void> => {
    if (mediaId === '') return;
    setError(null);
    setRemoved(false);
    try {
      const res = await invoke('run_ai_job', { kind: 'silence', mediaId, params: { threshold, minDuration } });
      start(res.jobId);
    } catch (err) {
      setError(describeError(err));
    }
  };

  const result = resultRecord(status);
  const silences = Array.isArray(result['silences']) ? (result['silences'] as SilenceEntry[]) : [];
  const totalDeadAir = silences.reduce((sum, s) => sum + asSeconds(s.dur), 0);

  const removeFromTimeline = async (): Promise<void> => {
    if (mediaId === '' || !summary || silences.length === 0 || removing) return;
    setRemoving(true);
    setError(null);
    try {
      const clipLites: TimelineClipLite[] = summary.tracks.flatMap((t) =>
        t.clips.map((c) => ({
          id: c.id,
          media: c.media,
          start: c.startSeconds,
          dur: c.durationSeconds,
          in: c.inSeconds,
          speed: parseSpeed(c.speed),
        })),
      );
      const plan = planSilenceRemoval(
        mediaId,
        silences.map((s) => ({ start: asSeconds(s.start), dur: asSeconds(s.dur) })),
        clipLites,
      );
      const idsToDelete: string[] = [];
      for (const clipPlan of plan.clips) {
        let currentId = clipPlan.clipId;
        let currentStart = clipPlan.clipStartSeconds;
        const segments: Array<{ id: string; start: number; end: number }> = [];
        for (const point of clipPlan.splitPoints) {
          const res = await invoke('apply_edits', {
            ops: [{ op: 'split_clip', clip: currentId, at: point }],
            description: 'silence removal split',
          });
          if (!res.ok) throw new Error(describeIssues(res.issues));
          const newId = res.results?.[0]?.created[0];
          if (newId === undefined) throw new Error('split_clip reported no new clip id');
          segments.push({ id: currentId, start: currentStart, end: point });
          currentId = newId;
          currentStart = point;
        }
        segments.push({ id: currentId, start: currentStart, end: clipPlan.clipEndSeconds });
        for (const idx of clipPlan.deleteSegments) {
          const seg = segments[idx];
          if (seg) idsToDelete.push(seg.id);
        }
      }
      if (idsToDelete.length > 0) {
        const delOps: WireEditOp[] = idsToDelete.map((clipId) => ({ op: 'delete_clip', clip: clipId, ripple: true }));
        const res = await mutate(() =>
          invoke('apply_edits', { ops: delOps, description: `remove ${idsToDelete.length} silent segment(s)` }),
        );
        if (!res.ok) throw new Error(describeIssues(res.issues));
      }
      setRemoved(true);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setRemoving(false);
    }
  };

  return (
    <div className="aitools-module">
      <p className="muted">Detect silences via ffmpeg silencedetect, then remove them from clips of this media on the timeline.</p>
      <div className="aitools-controls">
        <label>
          Threshold (dB)
          <input type="number" value={threshold} disabled={busy} onChange={(e) => setThreshold(Number(e.target.value))} />
        </label>
        <label>
          Min duration (s)
          <input
            type="number"
            step={0.05}
            min={0.05}
            value={minDuration}
            disabled={busy}
            onChange={(e) => setMinDuration(Number(e.target.value))}
          />
        </label>
      </div>
      <button className="primary aitools-run" disabled={mediaId === '' || busy} onClick={() => void run()}>
        <Play size={14} />
        Run
      </button>
      {status && busy && <JobProgress status={status} />}
      {status?.state === 'error' && <ErrorRow text={status.error ?? 'job failed'} />}
      {status?.state === 'done' && (
        <div className="aitools-silence-result">
          <div className="aitools-result">
            <Check size={13} className="ok" />
            <span>
              {silences.length} silence{silences.length === 1 ? '' : 's'} detected · {totalDeadAir.toFixed(1)}s dead air
            </span>
          </div>
          {silences.length > 0 && (
            <button disabled={removing || removed} onClick={() => void removeFromTimeline()}>
              <Trash2 size={13} />
              {removed ? 'Removed from timeline' : removing ? 'Removing…' : 'Remove from timeline'}
            </button>
          )}
        </div>
      )}
      {error && <ErrorRow text={error} />}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Workspace shell                                                      */
/* ------------------------------------------------------------------ */

export function AiToolsWorkspace() {
  const { summary } = useProject();
  const { items } = useMediaList();
  const [activeModule, setActiveModule] = useState<ModuleId>('enhance');
  const [mediaId, setMediaId] = useState('');

  return (
    <div className="workspace-grid" style={{ gridTemplateColumns: '1fr' }}>
      <div className="panel aitools-shell">
        <nav className="aitools-rail" aria-label="AI Tools modules">
          {MODULES.map((m) => (
            <button
              key={m.id}
              className={`aitools-rail-btn ${activeModule === m.id ? 'active' : ''}`}
              onClick={() => setActiveModule(m.id)}
            >
              <m.icon size={16} />
              {m.label}
            </button>
          ))}
        </nav>
        <div className="aitools-main">
          {summary === null ? (
            <div className="empty-state">
              <span>No project open.</span>
            </div>
          ) : (
            <>
              <div className="panel-header aitools-media-header">
                Media
                <MediaSelect items={items} value={mediaId} onChange={setMediaId} />
              </div>
              <div className="aitools-body">
                {activeModule === 'enhance' && <EnhanceModule mediaId={mediaId} />}
                {activeModule === 'voice' && <VoiceModule mediaId={mediaId} />}
                {activeModule === 'reframe' && <ReframeModule mediaId={mediaId} />}
                {activeModule === 'background' && <BackgroundModule mediaId={mediaId} />}
                {activeModule === 'beats' && <BeatsModule mediaId={mediaId} />}
                {activeModule === 'clips' && <ClipsModule mediaId={mediaId} />}
                {activeModule === 'silence' && <SilenceModule mediaId={mediaId} />}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
