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
  AudioLines,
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
  Scissors,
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
import { planCutRemoval, type TimelineClipForCuts } from '../hooks/fillerOps.ts';
import type { AiJobKind, CommandMap, WireEditOp } from '../../shared/commands.ts';
import { useT, type StringKey, type Translator } from '../i18n.ts';
import './aitools.css';

type ModuleId = AiJobKind;

const MODULES: Array<{ id: ModuleId; labelKey: StringKey; icon: LucideIcon }> = [
  { id: 'enhance', labelKey: 'ai.module.enhance', icon: Sparkles },
  { id: 'voice', labelKey: 'ai.module.voice', icon: Mic },
  { id: 'reframe', labelKey: 'ai.module.reframe', icon: Crop },
  { id: 'background', labelKey: 'ai.module.background', icon: Eraser },
  { id: 'beats', labelKey: 'ai.module.beats', icon: Music },
  { id: 'clips', labelKey: 'ai.module.clips', icon: Flame },
  { id: 'silence', labelKey: 'ai.module.silence', icon: VolumeX },
  { id: 'fillers', labelKey: 'ai.module.fillers', icon: Scissors },
  { id: 'tts', labelKey: 'ai.module.tts', icon: AudioLines },
];

const JOB_STATE_LABELS: Record<string, StringKey> = {
  queued: 'ai.state.queued',
  running: 'ai.state.running',
  done: 'ai.state.done',
  error: 'ai.state.error',
};

/** Modules that need no input media (a voiceover is written, not processed). */
const SOURCELESS_MODULES: ReadonlySet<ModuleId> = new Set<ModuleId>(['tts']);

function formatEta(t: Translator, seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return t('ai.eta.unknown');
  if (seconds < 60) return t('ai.eta.seconds', { value: Math.round(seconds) });
  const mins = seconds / 60;
  if (mins < 60) return t('ai.eta.minutes', { value: mins < 10 ? mins.toFixed(1) : Math.round(mins) });
  return t('ai.eta.hours', { value: (mins / 60).toFixed(1) });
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
  const t = useT();
  return (
    <select aria-label={t('media.title')} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{t('ai.selectMedia')}</option>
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
  const t = useT();
  const stateKey = JOB_STATE_LABELS[status.state];
  return (
    <div className="aitools-progress">
      <div className="aitools-progress-track">
        <div className="aitools-progress-fill" style={{ width: `${Math.round(status.progress * 100)}%` }} />
      </div>
      <span className="muted">
        {stateKey === undefined ? status.state : t(stateKey)} · {Math.round(status.progress * 100)}%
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
  { id: 'smooth60', labelKey: 'ai.enhance.smooth60' },
  { id: 'smooth90', labelKey: 'ai.enhance.smooth90' },
  { id: 'denoise', labelKey: 'ai.enhance.denoise' },
  { id: 'upscale2x', labelKey: 'ai.enhance.upscale2x' },
] as const satisfies ReadonlyArray<{ id: string; labelKey: StringKey }>;

function EnhanceModule({ mediaId }: { mediaId: string }) {
  const t = useT();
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
      <p className="muted">{t('ai.enhance.desc')}</p>
      <div className="aitools-controls">
        <label>
          {t('ai.enhance.mode')}
          <select value={mode} onChange={(e) => setMode(e.target.value as typeof mode)} disabled={busy}>
            {ENHANCE_MODES.map((m) => (
              <option key={m.id} value={m.id}>
                {t(m.labelKey)}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="aitools-estimate muted">
        <Clock size={12} />
        {mediaId === '' ? (
          <span>{t('ai.needMedia')}</span>
        ) : estimating ? (
          <span>
            <Loader2 size={12} className="claude-spin" /> {t('ai.estimating')}
          </span>
        ) : estimate ? (
          <span>
            {t('ai.estimate', { eta: formatEta(t, estimate.etaSeconds), backend: estimate.backend })}
          </span>
        ) : (
          <span>{t('ai.noEstimate')}</span>
        )}
      </div>
      <button className="primary aitools-run" disabled={mediaId === '' || busy} onClick={() => void run()}>
        <Play size={14} />
        {t('ai.run')}
      </button>
      {status && busy && <JobProgress status={status} />}
      {status?.state === 'error' && <ErrorRow text={status.error ?? t('ai.jobFailed')} />}
      {status?.state === 'done' && (
        <div className="aitools-result">
          <Check size={13} className="ok" />
          <span>
            {t('ai.result.addedToBin', {
              id: typeof result['newMediaId'] === 'string' ? result['newMediaId'] : '—',
            })}
          </span>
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
  const t = useT();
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
      <p className="muted">{t('ai.voice.desc')}</p>
      <div className="aitools-controls">
        <label>
          {t('ai.voice.profile')}
          <select value={profile} onChange={(e) => setProfile(e.target.value as typeof profile)} disabled={busy}>
            <option value="clean">{t('ai.voice.clean')}</option>
            <option value="podcast">{t('ai.voice.podcast')}</option>
          </select>
        </label>
        <label>
          {t('ai.voice.lufs')}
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
        {t('ai.run')}
      </button>
      {status && busy && <JobProgress status={status} />}
      {status?.state === 'error' && <ErrorRow text={status.error ?? t('ai.jobFailed')} />}
      {status?.state === 'done' && (
        <div className="aitools-result">
          <Check size={13} className="ok" />
          <span>
            {t('ai.result.addedToBin', {
              id: typeof result['newMediaId'] === 'string' ? result['newMediaId'] : '—',
            })}
          </span>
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
  const t = useT();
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
      <p className="muted">{t('ai.reframe.desc')}</p>
      <div className="aitools-controls">
        <label>
          {t('ai.reframe.target')}
          <select value={target} onChange={(e) => setTarget(e.target.value as typeof target)} disabled={busy}>
            <option value="9x16">{t('ai.reframe.9x16')}</option>
            <option value="1x1">{t('ai.reframe.1x1')}</option>
            <option value="4x5">{t('ai.reframe.4x5')}</option>
          </select>
        </label>
        <label>
          {t('ai.reframe.strategy')}
          <select value={strategy} onChange={(e) => setStrategy(e.target.value as typeof strategy)} disabled={busy}>
            <option value="auto">{t('ai.reframe.auto')}</option>
            <option value="center">{t('ai.reframe.center')}</option>
          </select>
        </label>
      </div>
      <button className="primary aitools-run" disabled={mediaId === '' || busy} onClick={() => void run()}>
        <Play size={14} />
        {t('ai.run')}
      </button>
      {status && busy && <JobProgress status={status} />}
      {status?.state === 'error' && <ErrorRow text={status.error ?? t('ai.jobFailed')} />}
      {status?.state === 'done' && (
        <div className="aitools-result">
          <Check size={13} className="ok" />
          <span>
            {t('ai.result.addedToBin', {
              id: typeof result['newMediaId'] === 'string' ? result['newMediaId'] : '—',
            })}
          </span>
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
  const t = useT();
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
      <p className="muted">{t('ai.bg.desc')}</p>
      {probe?.state === 'checking' && <p className="muted">{t('ai.bg.checking')}</p>}
      {probe?.state === 'failed' && <ErrorRow text={t('ai.bg.checkFailed', { message: probe.message })} />}
      {probe?.state === 'ready' && probe.backend === 'mock' && (
        <ErrorRow
          text={t('ai.bg.mockWarning', { detail: probe.backendDetail ?? t('ai.bg.installHint') })}
        />
      )}
      {probe?.state === 'ready' && probe.backend !== 'mock' && (
        <p className={probe.device === 'cuda' ? 'muted' : ''}>
          {probe.device === 'cuda'
            ? probe.model === undefined
              ? t('ai.bg.readyGpu', {
                  backend: probe.backend,
                  eta: formatEta(t, probe.etaSeconds),
                })
              : t((probe.stride ?? 1) > 1 ? 'ai.bg.readyGpuStride' : 'ai.bg.readyGpuFrame', {
                  backend: probe.backend,
                  eta: formatEta(t, probe.etaSeconds),
                  model: probe.model,
                  stride: probe.stride ?? 1,
                })
            : t('ai.bg.readyCpu', {
                eta: formatEta(t, probe.etaSeconds),
                detail: probe.backendDetail ?? '',
              })}
        </p>
      )}
      {probe?.state === 'ready' && probe.backend !== 'mock' && probe.etaSeconds > 600 && (
        <ErrorRow text={t('ai.bg.longClip', { eta: formatEta(t, probe.etaSeconds) })} />
      )}
      <div>
        <button className="ghost" disabled={doctor?.state === 'running'} onClick={() => void runDoctor()}>
          {doctor?.state === 'running' ? t('ai.bg.checkingGpu') : t('ai.bg.checkGpu')}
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
          {t('ai.bg.mode')}
          <select value={mode} onChange={(e) => setMode(e.target.value as typeof mode)} disabled={busy}>
            <option value="blur">{t('ai.bg.blur')}</option>
            <option value="color">{t('ai.bg.color')}</option>
            <option value="remove">{t('ai.bg.removeBg')}</option>
          </select>
        </label>
        <label>
          {t('ai.bg.quality')}
          <select value={quality} onChange={(e) => setQuality(e.target.value as typeof quality)} disabled={busy}>
            <option value="auto">{t('ai.bg.quality.auto')}</option>
            <option value="best">{t('ai.bg.quality.best')}</option>
            <option value="balanced">{t('ai.bg.quality.balanced')}</option>
            <option value="fast">{t('ai.bg.quality.fast')}</option>
          </select>
        </label>
        {mode === 'color' && (
          <label>
            {t('ai.bg.colorField')}
            <input value={bgColor} onChange={(e) => setBgColor(e.target.value)} disabled={busy} />
          </label>
        )}
        {mode === 'blur' && (
          <label>
            {t('ai.bg.blurStrength')}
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
        {t('ai.run')}
      </button>
      {status && busy && <JobProgress status={status} />}
      {status?.state === 'error' && <ErrorRow text={status.error ?? t('ai.jobFailed')} />}
      {status?.state === 'done' && (
        <div className="aitools-result">
          <Check size={13} className="ok" />
          <span>
            {[
              t('ai.result.addedToBin', {
                id: typeof result['newMediaId'] === 'string' ? result['newMediaId'] : '—',
              }),
              ...(ranBackend !== null ? [t('ai.result.backend', { backend: ranBackend })] : []),
            ].join(' · ')}
            {ranBackend === 'mock' && ` ${t('ai.bg.mockNote')}`}
          </span>
        </div>
      )}
      {error && <ErrorRow text={error} />}
    </div>
  );
}

function BeatsModule({ mediaId }: { mediaId: string }) {
  const t = useT();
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
      <p className="muted">{t('ai.beats.desc')}</p>
      <div className="aitools-controls">
        <label>
          {t('ai.beats.minBpm')}
          <input type="number" value={minBpm} disabled={busy} onChange={(e) => setMinBpm(Number(e.target.value))} />
        </label>
        <label>
          {t('ai.beats.maxBpm')}
          <input type="number" value={maxBpm} disabled={busy} onChange={(e) => setMaxBpm(Number(e.target.value))} />
        </label>
      </div>
      <button className="primary aitools-run" disabled={mediaId === '' || busy} onClick={() => void run()}>
        <Play size={14} />
        {t('ai.run')}
      </button>
      {status && busy && <JobProgress status={status} />}
      {status?.state === 'error' && <ErrorRow text={status.error ?? t('ai.jobFailed')} />}
      {status?.state === 'done' && bpm !== null && (
        <div className="aitools-result">
          <Check size={13} className="ok" />
          <span>
            {t(beats.length === 1 ? 'ai.beats.resultOne' : 'ai.beats.resultMany', {
              bpm: bpm.toFixed(1),
              count: beats.length,
            })}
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
  const t = useT();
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
      <p className="muted">{t('ai.clips.desc')}</p>
      <div className="aitools-controls">
        <label>
          {t('ai.clips.count')}
          <input type="number" min={1} value={count} disabled={busy} onChange={(e) => setCount(Number(e.target.value))} />
        </label>
        <label>
          {t('ai.clips.minDur')}
          <input type="number" min={1} value={minDur} disabled={busy} onChange={(e) => setMinDur(Number(e.target.value))} />
        </label>
        <label>
          {t('ai.clips.maxDur')}
          <input type="number" min={1} value={maxDur} disabled={busy} onChange={(e) => setMaxDur(Number(e.target.value))} />
        </label>
      </div>
      <button className="primary aitools-run" disabled={mediaId === '' || busy} onClick={() => void run()}>
        <Play size={14} />
        {t('ai.run')}
      </button>
      {status && busy && <JobProgress status={status} />}
      {status?.state === 'error' && <ErrorRow text={status.error ?? t('ai.jobFailed')} />}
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
                  title={t('ai.clips.addTitle')}
                >
                  {addedIndices.has(i) ? <Check size={13} /> : <Plus size={13} />}
                  {addedIndices.has(i) ? t('ai.clips.added') : t('ai.clips.create')}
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
  const t = useT();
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
      <p className="muted">{t('ai.silence.desc')}</p>
      <div className="aitools-controls">
        <label>
          {t('ai.silence.threshold')}
          <input type="number" value={threshold} disabled={busy} onChange={(e) => setThreshold(Number(e.target.value))} />
        </label>
        <label>
          {t('ai.silence.minDur')}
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
        {t('ai.run')}
      </button>
      {status && busy && <JobProgress status={status} />}
      {status?.state === 'error' && <ErrorRow text={status.error ?? t('ai.jobFailed')} />}
      {status?.state === 'done' && (
        <div className="aitools-silence-result">
          <div className="aitools-result">
            <Check size={13} className="ok" />
            <span>
              {t(silences.length === 1 ? 'ai.silence.resultOne' : 'ai.silence.resultMany', {
                count: silences.length,
                seconds: totalDeadAir.toFixed(1),
              })}
            </span>
          </div>
          {silences.length > 0 && (
            <button disabled={removing || removed} onClick={() => void removeFromTimeline()}>
              <Trash2 size={13} />
              {removed
                ? t('ai.silence.removed')
                : removing
                  ? t('ai.silence.removing')
                  : t('ai.silence.remove')}
            </button>
          )}
        </div>
      )}
      {error && <ErrorRow text={error} />}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Fillers                                                              */
/* ------------------------------------------------------------------ */

interface FillerHit {
  index: number;
  text: string;
  reason: 'filler' | 'stutter';
  start: number | { num: number; den: number };
  dur: number | { num: number; den: number };
}

function FillersModule({ mediaId }: { mediaId: string }) {
  const t = useT();
  const { summary, mutate } = useProject();
  const [aggressive, setAggressive] = useState(false);
  const [includeStutters, setIncludeStutters] = useState(true);
  const [gap, setGap] = useState(0.18);
  const [extra, setExtra] = useState('');
  const [keep, setKeep] = useState('');
  const [dropped, setDropped] = useState<Set<number>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);
  const [applied, setApplied] = useState<string | null>(null);
  const { status, busy, start, reset } = useAiJob();

  useEffect(() => {
    reset();
    setError(null);
    setApplied(null);
    setDropped(new Set());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mediaId]);

  const run = async (): Promise<void> => {
    if (mediaId === '') return;
    setError(null);
    setApplied(null);
    setDropped(new Set());
    try {
      const split = (raw: string): string[] =>
        raw
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s !== '');
      const res = await invoke('run_ai_job', {
        kind: 'fillers',
        mediaId,
        params: {
          aggressive,
          includeStutters,
          gap,
          ...(split(extra).length > 0 ? { extra: split(extra) } : {}),
          ...(split(keep).length > 0 ? { keep: split(keep) } : {}),
        },
      });
      start(res.jobId);
    } catch (err) {
      setError(describeError(err));
    }
  };

  const result = resultRecord(status);
  const hits = Array.isArray(result['fillers']) ? (result['fillers'] as FillerHit[]) : [];
  const autoTranscribed = result['autoTranscribed'] === true;
  const selected = hits.filter((_, i) => !dropped.has(i));
  const selectedSeconds = selected.reduce((sum, h) => sum + asSeconds(h.dur), 0);

  const toggle = (i: number): void => {
    setDropped((prev) => {
      const next = new Set(prev);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });
  };

  // The plan is computed on every render from the CURRENT selection, so the
  // button can say exactly how many cuts it is about to make and warn before
  // the user commits — never after.
  const clipLites: TimelineClipForCuts[] = (summary?.tracks ?? []).flatMap((t) =>
    t.clips.map((c) => ({
      id: c.id,
      track: t.id,
      media: c.media,
      start: c.startSeconds,
      dur: c.durationSeconds,
      in: c.inSeconds,
      speed: parseSpeed(c.speed),
      fxCount: c.fxCount,
    })),
  );
  const plan =
    selected.length > 0
      ? planCutRemoval(
          mediaId,
          selected.map((h) => ({ start: asSeconds(h.start), dur: asSeconds(h.dur) })),
          clipLites,
        )
      : null;

  const applyCuts = async (): Promise<void> => {
    if (plan === null || plan.ops.length === 0 || applying) return;
    setApplying(true);
    setError(null);
    try {
      // ONE transactional batch: filler removal is dozens of small cuts, and
      // a half-applied speech pass is not something a creator can undo.
      const res = await mutate(() =>
        invoke('apply_edits', {
          ops: plan.ops,
          description: `remove ${plan.cutCount} filler cut(s) — ${plan.removedSeconds.toFixed(2)}s`,
        }),
      );
      if (!res.ok) throw new Error(describeIssues(res.issues));
      setApplied(
        t('ai.fillers.applied', {
          count: plan.cutCount,
          seconds: plan.removedSeconds.toFixed(2),
        }),
      );
    } catch (err) {
      setError(describeError(err));
    } finally {
      setApplying(false);
    }
  };

  return (
    <div className="aitools-module">
      <p className="muted">{t('ai.fillers.desc')}</p>
      <div className="aitools-controls">
        <label>
          {t('ai.fillers.ambiguous')}
          <select
            value={aggressive ? 'aggressive' : 'careful'}
            disabled={busy}
            onChange={(e) => setAggressive(e.target.value === 'aggressive')}
          >
            <option value="careful">{t('ai.fillers.careful')}</option>
            <option value="aggressive">{t('ai.fillers.aggressive')}</option>
          </select>
        </label>
        <label>
          {t('ai.fillers.gap')}
          <input
            type="number"
            step={0.02}
            min={0}
            value={gap}
            disabled={busy}
            onChange={(e) => setGap(Number(e.target.value))}
          />
        </label>
        <label>
          {t('ai.fillers.stutters')}
          <select
            value={includeStutters ? 'on' : 'off'}
            disabled={busy}
            onChange={(e) => setIncludeStutters(e.target.value === 'on')}
          >
            <option value="on">{t('ai.fillers.cutRepeats')}</option>
            <option value="off">{t('ai.fillers.leaveRepeats')}</option>
          </select>
        </label>
        <label>
          {t('ai.fillers.alsoCut')}
          <input value={extra} disabled={busy} onChange={(e) => setExtra(e.target.value)} />
        </label>
        <label>
          {t('ai.fillers.neverCut')}
          <input value={keep} disabled={busy} onChange={(e) => setKeep(e.target.value)} />
        </label>
      </div>
      <button className="primary aitools-run" disabled={mediaId === '' || busy} onClick={() => void run()}>
        <Play size={14} />
        {t('ai.fillers.find')}
      </button>
      {status && busy && <JobProgress status={status} />}
      {status?.state === 'error' && <ErrorRow text={status.error ?? t('ai.jobFailed')} />}
      {status?.state === 'done' && (
        <div className="aitools-silence-result">
          <div className="aitools-result">
            <Check size={13} className="ok" />
            <span>
              {t(
                hits.length === 1
                  ? autoTranscribed
                    ? 'ai.fillers.summaryOneTranscribed'
                    : 'ai.fillers.summaryOne'
                  : autoTranscribed
                    ? 'ai.fillers.summaryManyTranscribed'
                    : 'ai.fillers.summaryMany',
                {
                  hits: hits.length,
                  selected: selected.length,
                  seconds: selectedSeconds.toFixed(2),
                },
              )}
            </span>
          </div>
          {hits.length > 0 && (
            <div className="aitools-hits" role="list">
              {hits.map((hit, i) => {
                const startS = asSeconds(hit.start);
                return (
                  <label className={`aitools-hit ${dropped.has(i) ? 'dropped' : ''}`} key={`${hit.index}-${i}`} role="listitem">
                    <input type="checkbox" checked={!dropped.has(i)} onChange={() => toggle(i)} />
                    <span className="aitools-hit-word">{hit.text}</span>
                    <span className={`aitools-hit-reason ${hit.reason}`}>
                      {t(hit.reason === 'stutter' ? 'ai.fillers.reason.stutter' : 'ai.fillers.reason.filler')}
                    </span>
                    <span className="timecode muted">
                      {formatClock(startS)} · {asSeconds(hit.dur).toFixed(2)}s
                    </span>
                  </label>
                );
              })}
            </div>
          )}
          {plan !== null &&
            plan.warnings.map((w) => <ErrorRow key={w} text={w} />)}
          {plan !== null && plan.ops.length === 0 && selected.length > 0 && (
            <p className="muted">{t('ai.fillers.nothingToCut')}</p>
          )}
          {plan !== null && plan.ops.length > 0 && (
            <button disabled={applying || applied !== null} onClick={() => void applyCuts()}>
              <Trash2 size={13} />
              {applied !== null
                ? applied
                : applying
                  ? t('ai.fillers.applying')
                  : t('ai.fillers.apply', {
                      count: plan.cutCount,
                      seconds: plan.removedSeconds.toFixed(2),
                    })}
            </button>
          )}
        </div>
      )}
      {error && <ErrorRow text={error} />}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Voiceover (tts)                                                      */
/* ------------------------------------------------------------------ */

const VOICES = [
  { id: 'hi_female', labelKey: 'ai.tts.voice.hiFemale' },
  { id: 'hi_male', labelKey: 'ai.tts.voice.hiMale' },
  { id: 'en_female', labelKey: 'ai.tts.voice.enFemale' },
  { id: 'en_male', labelKey: 'ai.tts.voice.enMale' },
] as const satisfies ReadonlyArray<{ id: string; labelKey: StringKey }>;

function VoiceoverModule() {
  const t = useT();
  const { summary, playhead, refresh, mutate } = useProject();
  const [text, setText] = useState('');
  const [voice, setVoice] = useState<(typeof VOICES)[number]['id']>('hi_female');
  const [speed, setSpeed] = useState(1);
  const [estimate, setEstimate] = useState<CommandMap['estimate_ai_job']['result'] | null>(null);
  const [estimating, setEstimating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [placing, setPlacing] = useState(false);
  const [placed, setPlaced] = useState<string | null>(null);
  const { status, busy, start, reset } = useAiJob();

  // Estimate on a settle-delay: which backend WOULD run and how long it would
  // take, before the user commits — and, more importantly, whether it would
  // be speech at all.
  useEffect(() => {
    if (text.trim() === '') {
      setEstimate(null);
      return;
    }
    let cancelled = false;
    setEstimating(true);
    const timer = setTimeout(() => {
      invoke('estimate_ai_job', { kind: 'tts', params: { text, voice, speed } })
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
    }, 400);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [text, voice, speed]);

  useEffect(() => {
    if (status?.state === 'done') void refresh();
  }, [status?.state, refresh]);

  const run = async (): Promise<void> => {
    if (text.trim() === '') return;
    setError(null);
    setPlaced(null);
    try {
      const res = await invoke('run_ai_job', { kind: 'tts', params: { text, voice, speed } });
      start(res.jobId);
    } catch (err) {
      setError(describeError(err));
    }
  };

  const result = resultRecord(status);
  const newMediaId = typeof result['newMediaId'] === 'string' ? result['newMediaId'] : null;
  const ranBackend = typeof result['backend'] === 'string' ? result['backend'] : null;
  const isSpeech = result['speech'] === true;
  const note = typeof result['note'] === 'string' ? result['note'] : null;
  const durationSeconds = typeof result['durationSeconds'] === 'number' ? result['durationSeconds'] : null;

  /**
   * Place the finished voiceover at the playhead through the ordinary
   * apply_edits add_clip path — the same command the timeline itself uses.
   * An empty project needs the track first: ids are minted engine-side, so
   * add_track cannot be in the same batch as the add_clip naming it.
   */
  const placeAtPlayhead = async (): Promise<void> => {
    if (newMediaId === null || summary === null || placing) return;
    setPlacing(true);
    setError(null);
    try {
      let trackId = summary.tracks.find((t) => t.kind === 'audio')?.id;
      if (trackId === undefined) {
        const created = await invoke('apply_edits', {
          ops: [{ op: 'add_track', kind: 'audio' }],
          description: 'add audio track for voiceover',
        });
        if (!created.ok) throw new Error(describeIssues(created.issues));
        trackId = created.results?.[0]?.created[0];
        if (trackId === undefined) throw new Error('add_track reported no new track id');
      }
      const res = await mutate(() =>
        invoke('apply_edits', {
          ops: [{ op: 'add_clip', track: trackId, media: newMediaId, start: playhead, in: 0 }],
          description: 'place voiceover at the playhead',
        }),
      );
      if (!res.ok) throw new Error(describeIssues(res.issues));
      setPlaced(t('ai.tts.placed', { time: formatClock(playhead) }));
    } catch (err) {
      setError(describeError(err));
    } finally {
      setPlacing(false);
    }
  };

  return (
    <div className="aitools-module">
      <p className="muted">{t('ai.tts.desc')}</p>
      <label className="aitools-script">
        {t('ai.tts.script')}
        <textarea
          aria-label={t('ai.tts.script')}
          rows={5}
          value={text}
          disabled={busy}
          placeholder={t('ai.tts.placeholder')}
          onChange={(e) => setText(e.target.value)}
        />
      </label>
      <div className="aitools-controls">
        <label>
          {t('ai.tts.voice')}
          <select value={voice} onChange={(e) => setVoice(e.target.value as typeof voice)} disabled={busy}>
            {VOICES.map((v) => (
              <option key={v.id} value={v.id}>
                {t(v.labelKey)}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t('ai.tts.speed')}
          <input
            type="number"
            step={0.05}
            min={0.5}
            max={2}
            value={speed}
            disabled={busy}
            onChange={(e) => setSpeed(Number(e.target.value))}
          />
        </label>
      </div>
      <div className="aitools-estimate muted">
        <Clock size={12} />
        {text.trim() === '' ? (
          <span>{t('ai.tts.needScript')}</span>
        ) : estimating ? (
          <span>
            <Loader2 size={12} className="claude-spin" /> {t('ai.estimating')}
          </span>
        ) : estimate ? (
          <span>
            {t('ai.tts.estimate', {
              words: estimate.words ?? 0,
              audio: formatEta(t, estimate.audioSeconds ?? 0),
              eta: formatEta(t, estimate.etaSeconds),
              backend: estimate.backend,
            })}
          </span>
        ) : (
          <span>{t('ai.noEstimate')}</span>
        )}
      </div>
      {estimate?.speech === false && (
        <ErrorRow text={t('ai.tts.noSpeech', { detail: estimate.note ?? t('ai.tts.installHint') })} />
      )}
      <button className="primary aitools-run" disabled={text.trim() === '' || busy} onClick={() => void run()}>
        <Play size={14} />
        {t('ai.tts.generate')}
      </button>
      {status && busy && <JobProgress status={status} />}
      {status?.state === 'error' && <ErrorRow text={status.error ?? t('ai.jobFailed')} />}
      {status?.state === 'done' && (
        <div className="aitools-silence-result">
          <div className="aitools-result">
            <Check size={13} className="ok" />
            <span>
              {[
                isSpeech ? t('ai.tts.generated') : t('ai.tts.generatedTones'),
                ...(durationSeconds !== null ? [`${durationSeconds.toFixed(2)}s`] : []),
                ...(ranBackend !== null ? [t('ai.result.backend', { backend: ranBackend })] : []),
                t('ai.tts.inBin', { id: newMediaId ?? '—' }),
              ].join(' · ')}
            </span>
          </div>
          {!isSpeech && <ErrorRow text={note ?? t('ai.tts.mockNote')} />}
          {newMediaId !== null && (
            <button disabled={placing || placed !== null || summary === null} onClick={() => void placeAtPlayhead()}>
              <Plus size={13} />
              {placed ??
                (placing ? t('ai.tts.placing') : t('ai.tts.place', { time: formatClock(playhead) }))}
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
  const t = useT();
  const { summary } = useProject();
  const { items } = useMediaList();
  const [activeModule, setActiveModule] = useState<ModuleId>('enhance');
  const [mediaId, setMediaId] = useState('');

  return (
    <div className="workspace-grid" style={{ gridTemplateColumns: '1fr' }}>
      <div className="panel aitools-shell">
        <nav className="aitools-rail" aria-label={t('ai.modules')}>
          {MODULES.map((m) => (
            <button
              key={m.id}
              className={`aitools-rail-btn ${activeModule === m.id ? 'active' : ''}`}
              onClick={() => setActiveModule(m.id)}
            >
              <m.icon size={16} />
              {t(m.labelKey)}
            </button>
          ))}
        </nav>
        <div className="aitools-main">
          {summary === null ? (
            <div className="empty-state">
              <span>{t('common.noProject')}</span>
            </div>
          ) : (
            <>
              {!SOURCELESS_MODULES.has(activeModule) && (
                <div className="panel-header aitools-media-header">
                  {t('media.title')}
                  <MediaSelect items={items} value={mediaId} onChange={setMediaId} />
                </div>
              )}
              <div className="aitools-body">
                {activeModule === 'enhance' && <EnhanceModule mediaId={mediaId} />}
                {activeModule === 'voice' && <VoiceModule mediaId={mediaId} />}
                {activeModule === 'reframe' && <ReframeModule mediaId={mediaId} />}
                {activeModule === 'background' && <BackgroundModule mediaId={mediaId} />}
                {activeModule === 'beats' && <BeatsModule mediaId={mediaId} />}
                {activeModule === 'clips' && <ClipsModule mediaId={mediaId} />}
                {activeModule === 'silence' && <SilenceModule mediaId={mediaId} />}
                {activeModule === 'fillers' && <FillersModule mediaId={mediaId} />}
                {activeModule === 'tts' && <VoiceoverModule />}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
