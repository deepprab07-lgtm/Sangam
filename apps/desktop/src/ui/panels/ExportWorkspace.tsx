/**
 * Export workspace (Doc 01 §4.4 export presets): Premiere-style options panel.
 * Preset cards, then an options grid — format/encoder (constrained to what the
 * engine accepts: webm ⇔ vp9; NVENC only when the local ffmpeg lists it, per
 * get_export_capabilities), rate control (CRF quality tiers or VBR bitrate),
 * frame rate with honest optical-flow interpolation warning, an informational
 * SDR/HDR row (HDR is not shipped — never sent to the engine), and audio
 * settings. A live estimated file size (pure exportEstimate helper — rough
 * planning number) sits next to the red primary Export button, which drives
 * start_export and polls get_job_status (shared useAiJob pattern) until it
 * settles, then shows a result card with save/preview and session history.
 *
 * Presets stay honest: start_export has no resolution override
 * (exportSequence always renders at the sequence's own width/height), so only
 * "Match sequence" reflects what will actually happen — the note says so.
 */

import { useEffect, useRef, useState } from 'react';
import { Check, CircleAlert, Download, Play, Share2 } from 'lucide-react';
import { invoke } from '../api.ts';
import type { CommandMap } from '../../shared/commands.ts';
import { useProject } from '../store.tsx';
import { useT, type StringKey } from '../i18n.ts';
import { useAiJob } from '../hooks/useAiJob.ts';
import { describeError } from '../hooks/errors.ts';
import { baseName } from '../hooks/useMediaList.ts';
import { estimateExportBytes, formatBytes } from '../hooks/exportEstimate.ts';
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

type OtioResult = CommandMap['export_otio']['result'];

type PresetId = 'reels' | 'square' | 'landscape' | 'match';
type QualityId = 'high' | 'balanced' | 'small';
type FormatId = 'mp4' | 'mov' | 'mkv' | 'webm';
type EncoderId = 'x264' | 'h264_nvenc' | 'hevc_nvenc' | 'vp9' | 'prores' | 'dnxhr' | 'qtrle';
type ProResProfileId = 'proxy' | 'lt' | 'standard' | 'hq' | '4444' | '4444xq';
type DnxhrProfileId = 'lb' | 'sq' | 'hq' | 'hqx' | '444';
/** Encoders that can carry transparency — the engine refuses the rest. */
const ALPHA_CAPABLE: EncoderId[] = ['prores', 'qtrle', 'vp9'];
/** Encoders whose rate control is the PROFILE; crf and bitrate do nothing. */
const FIXED_RATE: EncoderId[] = ['prores', 'dnxhr', 'qtrle'];
type RateMode = 'crf' | 'bitrate';
type EncoderCaps = {
  x264: boolean;
  h264_nvenc: boolean;
  hevc_nvenc: boolean;
  vp9: boolean;
  prores: boolean;
  dnxhr: boolean;
  qtrle: boolean;
};

const QUALITY_OPTIONS: Array<{ id: QualityId; label: string; crf: number }> = [
  { id: 'high', label: 'High (crf 18)', crf: 18 },
  { id: 'balanced', label: 'Balanced (crf 20)', crf: 20 },
  { id: 'small', label: 'Small (crf 24)', crf: 24 },
];

const FORMATS: Array<{ id: FormatId; label: string }> = [
  { id: 'mp4', label: 'MP4' },
  { id: 'mov', label: 'MOV' },
  { id: 'mkv', label: 'MKV' },
  { id: 'webm', label: 'WebM' },
];

/** Container ⇔ encoder rules the engine enforces (webm is vp9-only; vp9 also fits mkv). */
const FORMAT_ENCODERS: Record<FormatId, EncoderId[]> = {
  mp4: ['x264', 'h264_nvenc', 'hevc_nvenc'],
  // Mastering codecs are a QuickTime thing; mp4 is deliberately absent, and
  // the engine refuses that combination rather than writing a file half the
  // world cannot open.
  mov: ['x264', 'h264_nvenc', 'hevc_nvenc', 'prores', 'dnxhr', 'qtrle'],
  mkv: ['x264', 'h264_nvenc', 'hevc_nvenc', 'vp9', 'prores', 'dnxhr', 'qtrle'],
  webm: ['vp9'],
};

const ENCODER_LABELS: Record<EncoderId, string> = {
  x264: 'H.264 (CPU x264)',
  h264_nvenc: 'H.264 (GPU NVENC)',
  hevc_nvenc: 'HEVC (GPU NVENC)',
  vp9: 'VP9 (CPU)',
  prores: 'ProRes (master)',
  dnxhr: 'DNxHR (master)',
  qtrle: 'Animation RLE (lossless)',
};

const PRORES_PROFILES: Array<{ id: ProResProfileId; label: string }> = [
  { id: 'proxy', label: 'Proxy' },
  { id: 'lt', label: 'LT' },
  { id: 'standard', label: '422' },
  { id: 'hq', label: '422 HQ' },
  { id: '4444', label: '4444' },
  { id: '4444xq', label: '4444 XQ' },
];

const DNXHR_PROFILES: Array<{ id: DnxhrProfileId; label: string }> = [
  { id: 'lb', label: 'LB' },
  { id: 'sq', label: 'SQ' },
  { id: 'hq', label: 'HQ' },
  { id: 'hqx', label: 'HQX (10-bit)' },
  { id: '444', label: '444 (10-bit)' },
];

const FPS_CHOICES = [24, 30, 60, 90, 120] as const;
const BITRATE_PRESETS_MBPS = [5, 10, 20, 40] as const;
const AUDIO_BITRATES = [128, 192, 256, 320] as const;

/**
 * One-click loudness normalization (Doc 01 §6, docs/engineering/audio.md).
 * Named by WHERE they are the standard, not by their number — nobody picks
 * "-14" on purpose, they pick "YouTube". `null` = leave the mix alone.
 */
const LOUDNESS_TARGETS: Array<{ id: string; lufs: number | null; label: string; hint: StringKey }> = [
  { id: 'off', lufs: null, label: 'Off', hint: 'export.loudness.off' },
  {
    id: 'youtube',
    lufs: -14,
    label: 'YouTube / Spotify (-14 LUFS)',
    hint: 'export.loudness.yt',
  },
  {
    id: 'podcast',
    lufs: -16,
    label: 'Apple Podcasts (-16 LUFS)',
    hint: 'export.loudness.apple',
  },
  {
    id: 'broadcast',
    lufs: -23,
    label: 'Broadcast / EBU R128 (-23 LUFS)',
    hint: 'export.loudness.ebu',
  },
];

function isExportResult(v: unknown): v is ExportResult {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { outputPath?: unknown }).outputPath === 'string' &&
    Array.isArray((v as { srtPaths?: unknown }).srtPaths)
  );
}

function sanitizeFileName(input: string, format: FormatId): string {
  const base = input.split(/[\\/]/).pop() ?? '';
  const trimmed = base.trim();
  return trimmed.length > 0 ? trimmed : `export.${format}`;
}

/** Swap (or append) the file extension so it matches the chosen container. */
function withExtension(name: string, format: FormatId): string {
  const stem = name.replace(/\.[A-Za-z0-9]+$/, '');
  return `${stem.length > 0 ? stem : 'export'}.${format}`;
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
  const t = useT();
  return (
    <div className="export-file-row">
      <span className="export-file-path timecode" title={path}>
        {path}
      </span>
      <span className="export-file-actions">
        {kind === 'video' && onPreview && (
          <button onClick={() => onPreview(path)} title={t('export.preview.title')}>
            <Play size={13} />
            {t('export.preview')}
          </button>
        )}
        <button disabled={saving} onClick={() => onSave(path)} title={t('export.save.title')}>
          <Download size={13} />
          {t(saving ? 'export.saving' : 'export.save')}
        </button>
      </span>
    </div>
  );
}

export function ExportWorkspace() {
  const { summary } = useProject();
  const t = useT();
  const { status, busy, start } = useAiJob();
  const [preset, setPreset] = useState<PresetId>('match');
  const [fileName, setFileName] = useState('export.mp4');
  const [format, setFormat] = useState<FormatId>('mp4');
  const [encoder, setEncoder] = useState<EncoderId>('x264');
  const [caps, setCaps] = useState<EncoderCaps | null>(null);
  const [proresProfile, setProresProfile] = useState<ProResProfileId>('hq');
  const [dnxhrProfile, setDnxhrProfile] = useState<DnxhrProfileId>('hq');
  const [alpha, setAlpha] = useState(false);
  const [rateMode, setRateMode] = useState<RateMode>('crf');
  const [quality, setQuality] = useState<QualityId>('balanced');
  const [bitrateKbps, setBitrateKbps] = useState(10000);
  const [fpsChoice, setFpsChoice] = useState<'match' | number>('match');
  const [interpolate, setInterpolate] = useState(false);
  const [audioBitrateKbps, setAudioBitrateKbps] = useState(192);
  const [audioSampleRate, setAudioSampleRate] = useState(48000);
  const [audioChannels, setAudioChannels] = useState<1 | 2>(2);
  const [loudnessId, setLoudnessId] = useState('off');
  const [burnCaptions, setBurnCaptions] = useState(true);
  const [writeSrt, setWriteSrt] = useState(true);
  const [overwrite, setOverwrite] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [savingPath, setSavingPath] = useState<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [otio, setOtio] = useState<OtioResult | null>(null);
  const [otioBusy, setOtioBusy] = useState(false);
  const currentJobId = useRef<string | null>(null);
  const recorded = useRef<Set<string>>(new Set());
  const previewObjectUrl = useRef<string | null>(null);

  const fps = parseFps(summary?.settings.fps);
  const duration = summary?.durationSeconds ?? 0;
  const captionTrackCount = summary?.captionTracks.length ?? 0;
  const emptyTimeline = summary === null || duration <= 0;
  const seqW = summary?.settings.width ?? 0;
  const seqH = summary?.settings.height ?? 0;

  const allowedEncoders = FORMAT_ENCODERS[format];
  const effectiveFps = fpsChoice === 'match' ? fps : fpsChoice;
  const wantsHigherFps = fpsChoice !== 'match' && fpsChoice > fps;
  const activeCrf = (QUALITY_OPTIONS.find((opt) => opt.id === quality) ?? QUALITY_OPTIONS[1]!).crf;
  const effectiveSampleRate = format === 'webm' ? 48000 : audioSampleRate;
  const loudness = LOUDNESS_TARGETS.find((target) => target.id === loudnessId) ?? LOUDNESS_TARGETS[0]!;

  const presets: Array<{ id: PresetId; label: string; w: number; h: number }> = [
    { id: 'reels', label: 'Reels / Shorts 9:16', w: 1080, h: 1920 },
    { id: 'square', label: 'Square 1:1', w: 1080, h: 1080 },
    { id: 'landscape', label: 'Landscape 16:9', w: 1920, h: 1080 },
    { id: 'match', label: 'Match sequence', w: seqW, h: seqH },
  ];
  const activePreset = presets.find((p) => p.id === preset) ?? presets[3]!;
  const presetDiffersFromSequence =
    activePreset.id !== 'match' && (activePreset.w !== seqW || activePreset.h !== seqH);

  // Probe once which encoders this ffmpeg build actually has. NVENC listed
  // here can still fail at run time without an NVIDIA driver — the engine
  // reports that honestly on the job.
  useEffect(() => {
    let cancelled = false;
    invoke('get_export_capabilities', {})
      .then((res) => {
        if (!cancelled) setCaps(res.encoders);
      })
      .catch(() => {
        // The probe failing is not "no encoders": ffmpeg is almost certainly
        // there and the command is what broke. Assume the CPU pair and the
        // native mastering encoders, which every ffmpeg build has, and leave
        // the GPU ones off since those genuinely might not be.
        if (!cancelled) {
          setCaps({
            x264: true, h264_nvenc: false, hevc_nvenc: false, vp9: true,
            prores: true, dnxhr: true, qtrle: true,
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // If the probe says the selected encoder does not exist, fall back to the
  // first available one for the current container.
  useEffect(() => {
    if (caps === null || caps[encoder]) return;
    const fallback = FORMAT_ENCODERS[format].find((e) => caps[e]);
    if (fallback) setEncoder(fallback);
  }, [caps, encoder, format]);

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

  /*
   * Whether transparency is even offerable right now.
   *
   * ProRes has to be at 4444/4444xq, VP9 has to be in WebM, and the engine
   * refuses every other combination with a coded error. Disabling the box is
   * better than letting someone tick it and be told no at export time — but
   * the engine still refuses, because the UI is not the validation.
   */
  const alphaAvailable =
    ALPHA_CAPABLE.includes(encoder) &&
    (encoder !== 'prores' || proresProfile === '4444' || proresProfile === '4444xq') &&
    (encoder !== 'vp9' || format === 'webm' || format === 'mkv');

  // Never SEND alpha:true on an encoder that cannot carry it: an export that
  // failed because a stale checkbox survived a format change would be the
  // app's fault, not the user's.
  useEffect(() => {
    if (alpha && !alphaAvailable) setAlpha(false);
  }, [alpha, alphaAvailable]);

  // Picking ProRes for transparency should just work: 4444 is the flavour
  // that has an alpha plane, and hq (the default) is not.
  useEffect(() => {
    if (alpha && encoder === 'prores' && proresProfile !== '4444' && proresProfile !== '4444xq') {
      setProresProfile('4444');
    }
  }, [alpha, encoder, proresProfile]);

  const chooseFormat = (next: FormatId): void => {
    setFormat(next);
    setFileName((name) => withExtension(sanitizeFileName(name, next), next));
    if (!FORMAT_ENCODERS[next].includes(encoder)) {
      const candidates = FORMAT_ENCODERS[next];
      const available = caps === null ? candidates : candidates.filter((e) => caps[e]);
      setEncoder(available[0] ?? candidates[0]!);
    }
  };

  const estimatedBytes = estimateExportBytes({
    mode: rateMode,
    crf: activeCrf,
    videoBitrateKbps: bitrateKbps,
    width: seqW,
    height: seqH,
    fps: effectiveFps,
    durationSeconds: duration,
    audioBitrateKbps,
    encoder,
    proresProfile,
    dnxhrProfile,
  });

  const runExport = async (): Promise<void> => {
    if (emptyTimeline || busy) return;
    setError(null);
    try {
      const res = await invoke('start_export', {
        fileName: withExtension(sanitizeFileName(fileName, format), format),
        format,
        encoder,
        ...(encoder === 'prores' ? { proresProfile } : {}),
        ...(encoder === 'dnxhr' ? { dnxhrProfile } : {}),
        ...(alpha ? { alpha: true } : {}),
        // An intra codec's rate control IS its profile. Sending a crf would be
        // accepted and ignored, and the size estimate beside it would be a lie.
        ...(FIXED_RATE.includes(encoder)
          ? {}
          : rateMode === 'crf'
            ? { crf: activeCrf }
            : { videoBitrateKbps: bitrateKbps }),
        ...(fpsChoice !== 'match'
          ? {
              fps: fpsChoice,
              ...(wantsHigherFps && interpolate ? { fpsMode: 'interpolate' as const } : {}),
            }
          : {}),
        audioBitrateKbps,
        audioSampleRate: effectiveSampleRate,
        audioChannels,
        ...(loudness.lufs !== null ? { loudnessTargetLufs: loudness.lufs } : {}),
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

  /**
   * OpenTimelineIO handoff (Doc 01 §6). Synchronous — no job, no progress bar.
   * The DROP LIST is shown, not hidden behind a success tick: handing an .otio
   * to an editor without saying that the grade, the captions and the keyframes
   * are not in it would be a lie of omission.
   */
  const exportOtio = async (): Promise<void> => {
    if (emptyTimeline || otioBusy) return;
    setOtioBusy(true);
    setError(null);
    try {
      setOtio(await invoke('export_otio', {}));
    } catch (err) {
      setError(describeError(err));
    } finally {
      setOtioBusy(false);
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
  const anyEncoderMissing = caps !== null && allowedEncoders.some((e) => !caps[e]);

  return (
    <div className="workspace-grid" style={{ gridTemplateColumns: '1fr' }}>
      <div className="panel export-shell">
        <div className="panel-header">{t('export.title')}</div>
        {summary === null ? (
          <div className="empty-state">
            <span>{t('media.noProject')}</span>
          </div>
        ) : (
          <div className="export-body">
            {emptyTimeline && (
              <p className="muted export-empty-note">
                <CircleAlert size={12} />
                {t('export.emptyTimeline')}
              </p>
            )}
            <div className="export-presets" role="radiogroup" aria-label={t('export.preset')}>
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
                {t('export.presetNote', { width: seqW, height: seqH })}
              </p>
            )}

            <div className="export-options-grid">
              <section className="export-option-group export-option-wide">
                <h3>{t('export.file')}</h3>
                <div className="export-fields">
                  <label>
                    {t('export.fileName')}
                    <input
                      type="text"
                      value={fileName}
                      disabled={busy}
                      onChange={(e) => setFileName(e.target.value)}
                      onBlur={() => setFileName((v) => withExtension(sanitizeFileName(v, format), format))}
                    />
                  </label>
                  <label>
                    {t('export.format')}
                    <select
                      value={format}
                      disabled={busy}
                      onChange={(e) => chooseFormat(e.target.value as FormatId)}
                    >
                      {FORMATS.map((f) => (
                        <option key={f.id} value={f.id}>
                          {f.label}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              </section>

              <section className="export-option-group export-option-wide">
                <h3>{t('export.encoder')}</h3>
                <div className="export-segmented" role="radiogroup" aria-label={t('export.encoder')}>
                  {allowedEncoders.map((id) => {
                    const unavailable = caps !== null && !caps[id];
                    return (
                      <button
                        key={id}
                        role="radio"
                        aria-checked={encoder === id}
                        className={`export-segment ${encoder === id ? 'active' : ''}`}
                        disabled={busy || unavailable}
                        title={unavailable ? t('export.encoderUnavailable') : undefined}
                        onClick={() => setEncoder(id)}
                      >
                        {ENCODER_LABELS[id]}
                      </button>
                    );
                  })}
                </div>
                {format === 'webm' && (
                  <p className="muted export-hint">{t('export.webmVp9')}</p>
                )}
                {anyEncoderMissing && (
                  <p className="muted export-hint">{t('export.encoderHint')}</p>
                )}
                {(encoder === 'h264_nvenc' || encoder === 'hevc_nvenc') && (
                  <p className="muted export-hint">{t('export.nvencNote')}</p>
                )}

                {/*
                  Mastering. The profile is the ONLY quality control an intra
                  codec has, which is why it sits here beside the encoder
                  rather than in the rate-control section — and why that
                  section switches itself off below.
                */}
                {encoder === 'prores' && (
                  <label className="export-field">
                    {t('export.proresProfile')}
                    <select
                      value={proresProfile}
                      disabled={busy}
                      onChange={(e) => setProresProfile(e.target.value as ProResProfileId)}
                    >
                      {PRORES_PROFILES.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.label}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {encoder === 'dnxhr' && (
                  <label className="export-field">
                    {t('export.dnxhrProfile')}
                    <select
                      value={dnxhrProfile}
                      disabled={busy}
                      onChange={(e) => setDnxhrProfile(e.target.value as DnxhrProfileId)}
                    >
                      {DNXHR_PROFILES.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.label}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {FIXED_RATE.includes(encoder) && (
                  <p className="muted export-hint">{t('export.masteringNote')}</p>
                )}

                <label className="export-toggle">
                  <input
                    type="checkbox"
                    checked={alpha}
                    disabled={busy || !alphaAvailable}
                    onChange={(e) => setAlpha(e.target.checked)}
                  />
                  <span>{t('export.alpha')}</span>
                </label>
                <p className="muted export-hint">
                  {alphaAvailable ? t('export.alphaNote') : t('export.alphaUnavailable')}
                </p>
              </section>

              <section className="export-option-group">
                <h3>{t('export.rateControl')}</h3>
                <div className="export-radio-row">
                  <label className="export-toggle">
                    <input
                      type="radio"
                      name="rate-mode"
                      checked={rateMode === 'crf'}
                      disabled={busy}
                      onChange={() => setRateMode('crf')}
                    />
                    {t('export.rate.crf')}
                  </label>
                  <label className="export-toggle">
                    <input
                      type="radio"
                      name="rate-mode"
                      checked={rateMode === 'bitrate'}
                      disabled={busy}
                      onChange={() => setRateMode('bitrate')}
                    />
                    {t('export.rate.bitrate')}
                  </label>
                </div>
                {rateMode === 'crf' ? (
                  <label>
                    {t('export.qualityTier')}
                    <select
                      value={quality}
                      disabled={busy}
                      onChange={(e) => setQuality(e.target.value as QualityId)}
                    >
                      {QUALITY_OPTIONS.map((opt) => (
                        <option key={opt.id} value={opt.id}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : (
                  <>
                    <label>
                      {t('export.videoBitrate')}
                      <input
                        type="number"
                        min={100}
                        step={100}
                        value={bitrateKbps}
                        disabled={busy}
                        onChange={(e) => {
                          const v = Number(e.target.value);
                          if (Number.isFinite(v) && v > 0) setBitrateKbps(Math.round(v));
                        }}
                      />
                    </label>
                    <div className="export-quick-row">
                      {BITRATE_PRESETS_MBPS.map((mbps) => (
                        <button
                          key={mbps}
                          className={`export-chip ${bitrateKbps === mbps * 1000 ? 'active' : ''}`}
                          disabled={busy}
                          onClick={() => setBitrateKbps(mbps * 1000)}
                        >
                          {mbps} Mbps
                        </button>
                      ))}
                    </div>
                    <p className="muted export-hint">{t('export.vbrNote')}</p>
                  </>
                )}
              </section>

              <section className="export-option-group">
                <h3>{t('export.frameRate')}</h3>
                <label>
                  {t('export.frameRate')}
                  <select
                    value={fpsChoice === 'match' ? 'match' : String(fpsChoice)}
                    disabled={busy}
                    onChange={(e) => {
                      const v = e.target.value;
                      setFpsChoice(v === 'match' ? 'match' : Number(v));
                    }}
                  >
                    <option value="match">{t('export.fps.match', { fps })}</option>
                    {FPS_CHOICES.map((f) => (
                      <option key={f} value={String(f)}>
                        {f} fps
                      </option>
                    ))}
                  </select>
                </label>
                {wantsHigherFps && (
                  <>
                    <label className="export-toggle">
                      <input
                        type="checkbox"
                        checked={interpolate}
                        disabled={busy}
                        onChange={(e) => setInterpolate(e.target.checked)}
                      />
                      {t('export.interpolate')}
                    </label>
                    <p className="muted export-hint">
                      {t(interpolate ? 'export.interpolate.on' : 'export.interpolate.off')}
                    </p>
                  </>
                )}
              </section>

              <section className="export-option-group">
                <h3>{t('export.dynamicRange')}</h3>
                <div className="export-segmented" role="radiogroup" aria-label={t('export.dynamicRange')}>
                  <button role="radio" aria-checked="true" className="export-segment active" disabled={busy}>
                    SDR
                  </button>
                  <button role="radio" aria-checked="false" className="export-segment" disabled>
                    HDR
                  </button>
                </div>
                <p className="muted export-hint">{t('export.hdrNote')}</p>
              </section>

              <section className="export-option-group">
                <h3>{t('export.audio')}</h3>
                <div className="export-fields">
                  <label>
                    {t('export.audioBitrate')}
                    <select
                      value={String(audioBitrateKbps)}
                      disabled={busy}
                      onChange={(e) => setAudioBitrateKbps(Number(e.target.value))}
                    >
                      {AUDIO_BITRATES.map((kbps) => (
                        <option key={kbps} value={String(kbps)}>
                          {kbps} kbps
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    {t('export.sampleRate')}
                    {format === 'webm' ? (
                      <select value="48000" disabled>
                        <option value="48000">48000 Hz</option>
                      </select>
                    ) : (
                      <select
                        value={String(audioSampleRate)}
                        disabled={busy}
                        onChange={(e) => setAudioSampleRate(Number(e.target.value))}
                      >
                        <option value="48000">48000 Hz</option>
                        <option value="44100">44100 Hz</option>
                      </select>
                    )}
                  </label>
                  <label>
                    {t('export.channels')}
                    <select
                      value={String(audioChannels)}
                      disabled={busy}
                      onChange={(e) => setAudioChannels(Number(e.target.value) === 1 ? 1 : 2)}
                    >
                      <option value="2">{t('export.stereo')}</option>
                      <option value="1">{t('export.mono')}</option>
                    </select>
                  </label>
                </div>
                <p className="muted export-hint">
                  {t(format === 'webm' ? 'export.opusNote' : 'export.aacNote')}
                </p>
                <label>
                  {t('export.loudnessLabel')}
                  <select
                    value={loudnessId}
                    disabled={busy}
                    aria-label={t('export.loudness')}
                    onChange={(e) => setLoudnessId(e.target.value)}
                  >
                    {LOUDNESS_TARGETS.map((target) => (
                      <option key={target.id} value={target.id}>
                        {target.label}
                      </option>
                    ))}
                  </select>
                </label>
                <p className="muted export-hint" data-testid="loudness-hint">
                  {t(loudness.hint)}
                  {loudness.lufs !== null && ` ${t('export.loudnessNote')}`}
                </p>
              </section>
            </div>

            <div className="export-toggles">
              <label className="export-toggle">
                <input
                  type="checkbox"
                  checked={burnCaptions}
                  disabled={busy}
                  onChange={(e) => setBurnCaptions(e.target.checked)}
                />
                {t('export.burnCaptions')}
              </label>
              <label className="export-toggle">
                <input
                  type="checkbox"
                  checked={writeSrt}
                  disabled={busy}
                  onChange={(e) => setWriteSrt(e.target.checked)}
                />
                {t('export.writeSrt')}
              </label>
              <label className="export-toggle">
                <input
                  type="checkbox"
                  checked={overwrite}
                  disabled={busy}
                  onChange={(e) => setOverwrite(e.target.checked)}
                />
                {t('export.overwrite')}
              </label>
            </div>

            <p className="muted export-summary">
              {t(captionTrackCount === 1 ? 'export.summaryOne' : 'export.summaryMany', {
                time: formatTimecode(duration, fps),
                count: captionTrackCount,
              })}
            </p>

            <div className="export-run-row">
              <button className="primary export-run" disabled={emptyTimeline || busy} onClick={() => void runExport()}>
                <Play size={14} />
                {t('export.run')}
              </button>
              {!emptyTimeline && (
                <span className="export-estimate" data-testid="export-estimate">
                  ≈ {formatBytes(estimatedBytes)} <span className="muted">{t('export.estimated')}</span>
                </span>
              )}
            </div>

            <div className="export-interchange">
              <button
                className="ghost"
                disabled={emptyTimeline || otioBusy}
                title={t('export.otio.title')}
                onClick={() => void exportOtio()}
              >
                <Share2 size={13} />
                {t(otioBusy ? 'export.otioWriting' : 'export.otioSend')}
              </button>
              <span className="muted export-hint">{t('export.otioNote')}</span>
            </div>

            {otio !== null && (
              <div className="export-result" data-testid="otio-result">
                <div className="export-result-head">
                  <Check size={13} className="ok" />
                  <span>{t('export.otioWritten')}</span>
                </div>
                <FileRow
                  path={otio.path}
                  kind="srt"
                  onSave={(p) => void saveFile(p)}
                  saving={savingPath === otio.path}
                />
                {otio.dropped.length === 0 ? (
                  <p className="muted export-hint">{t('export.otioNoDrops')}</p>
                ) : (
                  <>
                    <p className="muted export-hint">{t('export.otioDrops')}</p>
                    <ul className="export-drops">
                      {otio.dropped.map((drop) => (
                        <li key={drop.kind}>
                          <strong>
                            {drop.kind} ({drop.count})
                          </strong>{' '}
                          {drop.detail}
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </div>
            )}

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
                  <span>{t('export.complete')}</span>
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
                <div className="panel-header export-history-header">{t('export.history')}</div>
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
