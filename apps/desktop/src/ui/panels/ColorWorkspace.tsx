/**
 * Color workspace (Doc 04 §3 — "Color: Lumetri-class + scopes"): a Premiere
 * Color-page-style three-column layout over the color.* / key.ultra effect
 * models in engine/src/render/effects.ts.
 *
 *   LEFT    clip selector — every video clip on the timeline
 *   CENTER  preview monitor (get_frame, includeCaptions:false) + a
 *           Waveform / Vectorscope / Histogram scope row (get_scope)
 *   RIGHT   Lumetri-ordered collapsible sections: Input LUT · Basic
 *           Correction · Color Match · Creative · Curves · Hue Curves ·
 *           Color Wheels · HSL Secondary · Vignette · Ultra Key
 *
 * Persistence: the command surface has no get_clip / effect reader, so the
 * current params come from parsing project.sangam via read_preview_file (see
 * hooks/useClipEffects.ts — same pattern as CaptionsWorkspace). Writes go
 * through add_effect (first create), set_effect_params after that, and
 * remove_effect (apply_edits) to take a section's effect off the clip.
 * LUT files are uploaded with import_lut (stored under <project>/luts/) and
 * re-applied from the list_luts catalog.
 *
 * Sliders update local state on every drag tick but only COMMIT (and only
 * then re-render the frame/scopes) on release — this build does not attempt
 * client-side preview of uncommitted params; the frame always reflects the
 * last-committed document, matching every other workspace's refresh model.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from 'react';
import {
  Aperture,
  ChevronDown,
  ChevronRight,
  CircleDot,
  Contrast,
  Droplet,
  FileUp,
  Film,
  Palette,
  Pipette,
  Rainbow,
  Sparkles,
  Spline,
  Wand2,
} from 'lucide-react';
import { invoke } from '../api.ts';
import { useProject } from '../store.tsx';
import { useMediaList, baseName } from '../hooks/useMediaList.ts';
import { describeError } from '../hooks/errors.ts';
import {
  useClipEffects,
  DEFAULT_BASIC,
  DEFAULT_CREATIVE,
  DEFAULT_CURVES,
  DEFAULT_HSL_SECONDARY,
  DEFAULT_HUE_CURVES,
  DEFAULT_KEY,
  DEFAULT_VIGNETTE,
  DEFAULT_WHEELS,
  KEY_PRESETS,
  type BasicParams,
  type CreativeParams,
  type CurvesParams,
  type HslSecondaryParams,
  type HueCurvesParams,
  type KeyParams,
  type VignetteParams,
  type WheelsParams,
} from '../hooks/useClipEffects.ts';
import type { CommandMap } from '../../shared/commands.ts';
import './color.css';

type ScopeKind = CommandMap['get_scope']['args']['kind'];

const SCOPE_TABS: Array<{ id: ScopeKind; label: string }> = [
  { id: 'waveform', label: 'Waveform' },
  { id: 'vectorscope', label: 'Vectorscope' },
  { id: 'histogram', label: 'Histogram' },
];

const BASIC_SLIDERS: Array<{ key: keyof BasicParams; label: string; min: number; max: number; step: number }> = [
  { key: 'temperature', label: 'Temperature', min: -100, max: 100, step: 1 },
  { key: 'tint', label: 'Tint', min: -100, max: 100, step: 1 },
  { key: 'exposure', label: 'Exposure', min: -5, max: 5, step: 0.1 },
  { key: 'contrast', label: 'Contrast', min: -100, max: 100, step: 1 },
  { key: 'saturation', label: 'Saturation', min: -100, max: 100, step: 1 },
];

const CREATIVE_SLIDERS: Array<{ key: keyof CreativeParams; label: string; min: number; max: number }> = [
  { key: 'fadedFilm', label: 'Faded Film', min: 0, max: 100 },
  { key: 'sharpen', label: 'Sharpen', min: 0, max: 100 },
  { key: 'vibrance', label: 'Vibrance', min: -100, max: 100 },
];

const CURVES_SLIDERS: Array<{ key: keyof CurvesParams; label: string }> = [
  { key: 'blacks', label: 'Blacks' },
  { key: 'shadows', label: 'Shadows' },
  { key: 'mids', label: 'Mids' },
  { key: 'highlights', label: 'Highlights' },
  { key: 'whites', label: 'Whites' },
];

const WHEEL_GROUPS: Array<{ title: string; keys: Array<{ key: keyof WheelsParams; label: string }> }> = [
  {
    title: 'Shadows',
    keys: [
      { key: 'shadowR', label: 'R' },
      { key: 'shadowG', label: 'G' },
      { key: 'shadowB', label: 'B' },
    ],
  },
  {
    title: 'Midtones',
    keys: [
      { key: 'midR', label: 'R' },
      { key: 'midG', label: 'G' },
      { key: 'midB', label: 'B' },
    ],
  },
  {
    title: 'Highlights',
    keys: [
      { key: 'highR', label: 'R' },
      { key: 'highG', label: 'G' },
      { key: 'highB', label: 'B' },
    ],
  },
];

/**
 * The six hue-wheel nodes every hue curve is built from — the primaries and
 * secondaries, in wheel order. Mirrors HUE_NODES in engine/src/render/luts.ts.
 */
const HUE_NODE_LABELS: Array<{ suffix: string; label: string }> = [
  { suffix: 'R', label: 'Red' },
  { suffix: 'Y', label: 'Yellow' },
  { suffix: 'G', label: 'Green' },
  { suffix: 'C', label: 'Cyan' },
  { suffix: 'B', label: 'Blue' },
  { suffix: 'M', label: 'Magenta' },
];

const HUE_CURVE_GROUPS: Array<{ prefix: 'sat' | 'hue' | 'luma'; title: string; hint: string }> = [
  { prefix: 'sat', title: 'Hue vs Sat', hint: '−100 fully desaturates that hue, +100 doubles it.' },
  { prefix: 'hue', title: 'Hue vs Hue', hint: '±100 rotates that hue by ±60°.' },
  { prefix: 'luma', title: 'Hue vs Luma', hint: '±100 scales that hue’s lightness by ±50%.' },
];

const HSL_KEY_SLIDERS: Array<{ key: keyof HslSecondaryParams; label: string; min: number; max: number }> = [
  { key: 'hue', label: 'Hue centre', min: 0, max: 360 },
  { key: 'hueRange', label: 'Hue range', min: 0, max: 180 },
  { key: 'satMin', label: 'Sat min', min: 0, max: 100 },
  { key: 'satMax', label: 'Sat max', min: 0, max: 100 },
  { key: 'lumaMin', label: 'Luma min', min: 0, max: 100 },
  { key: 'lumaMax', label: 'Luma max', min: 0, max: 100 },
  { key: 'softness', label: 'Softness', min: 0, max: 100 },
];

const HSL_REFINE_SLIDERS: Array<{ key: keyof HslSecondaryParams; label: string }> = [
  { key: 'denoise', label: 'Denoise' },
  { key: 'blur', label: 'Blur' },
];

const HSL_CORRECTION_SLIDERS: Array<{ key: keyof HslSecondaryParams; label: string; min: number; max: number }> = [
  { key: 'temperature', label: 'Temperature', min: -100, max: 100 },
  { key: 'tint', label: 'Tint', min: -100, max: 100 },
  { key: 'contrast', label: 'Contrast', min: -100, max: 100 },
  { key: 'saturation', label: 'Saturation', min: -100, max: 100 },
  { key: 'sharpen', label: 'Sharpen', min: 0, max: 100 },
];

/** Ultra Key, Premiere's three groups in Premiere's order. */
const KEY_GROUPS: Array<{
  title: string;
  keys: Array<{ key: keyof KeyParams; label: string; min: number; max: number }>;
}> = [
  {
    title: 'Matte Generation',
    keys: [
      { key: 'transparency', label: 'Transparency', min: 0, max: 100 },
      { key: 'highlight', label: 'Highlight', min: 0, max: 100 },
      { key: 'shadow', label: 'Shadow', min: 0, max: 100 },
      { key: 'tolerance', label: 'Tolerance', min: 0, max: 100 },
      { key: 'pedestal', label: 'Pedestal', min: 0, max: 100 },
    ],
  },
  {
    title: 'Matte Cleanup',
    keys: [
      { key: 'choke', label: 'Choke', min: -100, max: 100 },
      { key: 'soften', label: 'Soften', min: 0, max: 100 },
      { key: 'contrast', label: 'Contrast', min: 0, max: 100 },
      { key: 'midPoint', label: 'Mid Point', min: 0, max: 100 },
    ],
  },
  {
    title: 'Spill Suppression',
    keys: [
      { key: 'desaturate', label: 'Desaturate', min: 0, max: 100 },
      { key: 'range', label: 'Range', min: 0, max: 100 },
      { key: 'spill', label: 'Spill', min: 0, max: 100 },
      { key: 'luma', label: 'Luma', min: 0, max: 100 },
    ],
  },
  {
    title: 'Edge Blend',
    keys: [{ key: 'softness', label: 'Softness', min: 0, max: 100 }],
  },
];

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

function formatClock(seconds: number): string {
  const s = Math.max(0, seconds);
  const m = Math.floor(s / 60);
  const rem = (s - m * 60).toFixed(1).padStart(4, '0');
  return `${m}:${rem}`;
}

/** Strip the data-URL prefix: FileReader gives "data:...;base64,XXXX". */
function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? '');
      resolve(result.slice(result.indexOf(',') + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error('could not read the file'));
    reader.readAsDataURL(file);
  });
}

/* ------------------------------------------------------------------ */
/* Local frame + scope fetching — includeCaptions:false, source:'ui'   */
/* (hooks/useProgramFrame.ts has no includeCaptions knob, so this      */
/* workspace fetches its own draft-then-full frame instead of reusing  */
/* it — same shape, one extra field).                                  */
/* ------------------------------------------------------------------ */

interface MonitorFrame {
  src: string;
  atSeconds: number;
}

function useColorFrame(
  at: number,
  width: number,
  revision: number,
  enabled: boolean,
  settleMs: number,
): { frame: MonitorFrame | null; loading: boolean; error: string | null } {
  const [frame, setFrame] = useState<MonitorFrame | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!enabled) {
      setFrame(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void invoke('get_frame', { at, width, quality: 'draft', includeCaptions: false, source: 'ui' })
      .then((res) => {
        if (!cancelled) {
          setFrame({ src: `data:image/png;base64,${res.pngBase64}`, atSeconds: res.atSeconds });
          setError(null);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(describeError(err));
      });
    const timer = window.setTimeout(() => {
      void invoke('get_frame', { at, width, quality: 'full', includeCaptions: false, source: 'ui' })
        .then((res) => {
          if (!cancelled) {
            setFrame({ src: `data:image/png;base64,${res.pngBase64}`, atSeconds: res.atSeconds });
            setError(null);
          }
        })
        .catch((err: unknown) => {
          if (!cancelled) setError(describeError(err));
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, settleMs);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [at, width, revision, enabled, settleMs]);

  return { frame, loading, error };
}

function useScopeImage(
  at: number,
  kind: ScopeKind,
  revision: number,
  enabled: boolean,
  settleMs: number,
): { src: string | null; loading: boolean } {
  const [src, setSrc] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!enabled) {
      setSrc(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    const timer = window.setTimeout(() => {
      void invoke('get_scope', { at, kind, width: 480, source: 'ui' })
        .then((res) => {
          if (!cancelled) setSrc(`data:image/png;base64,${res.pngBase64}`);
        })
        .catch(() => {
          if (!cancelled) setSrc(null);
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
      // Debounced with the frame's own settle delay — both fire together
      // after the playhead/edit settles, never on every drag tick.
    }, settleMs);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [at, kind, revision, enabled, settleMs]);

  return { src, loading };
}

/* ------------------------------------------------------------------ */
/* Controls                                                            */
/* ------------------------------------------------------------------ */

function ParamSlider({
  label,
  min,
  max,
  step,
  value,
  disabled,
  onChange,
  onCommit,
  onReset,
}: {
  label: string;
  min: number;
  max: number;
  step: number;
  value: number;
  disabled?: boolean;
  onChange: (value: number) => void;
  onCommit: () => void;
  onReset?: () => void;
}) {
  const decimals = step < 1 ? 1 : 0;
  return (
    <label className="color-slider">
      <span className="color-slider-row">
        <span className="color-slider-label">{label}</span>
        <span className="color-slider-value timecode">{value.toFixed(decimals)}</span>
      </span>
      <input
        type="range"
        aria-label={label}
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(Number(e.target.value))}
        onPointerUp={onCommit}
        onBlur={onCommit}
        onDoubleClick={onReset}
      />
    </label>
  );
}

/**
 * Collapsible Lumetri section: the header title toggles open/closed; the
 * header-right slot (Reset / Enabled) stays outside the toggle button so it
 * never fights the collapse click.
 */
function Section({
  icon,
  title,
  defaultOpen = false,
  headerExtra,
  children,
}: {
  icon: ReactNode;
  title: string;
  defaultOpen?: boolean;
  headerExtra?: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="panel color-section">
      <div className="panel-header color-section-header">
        <button
          className="color-section-toggle"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
        >
          {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          {icon}
          <span>{title}</span>
        </button>
        {headerExtra}
      </div>
      {open && <div className="panel-body color-section-body">{children}</div>}
    </div>
  );
}

/**
 * Draft state for one section: local while dragging, reset to the section
 * default on clip switch (so the panel never shows the previous clip's
 * values while the new clip's document read is in flight), and resynced
 * whenever the COMMITTED values actually change — keyed on the serialized
 * committed params, not object identity, so it never fights an in-progress
 * drag.
 */
function useDraft<T extends Record<string, number | string | boolean>>(
  committed: T,
  defaults: T,
  clipId: string | null,
): [T, Dispatch<SetStateAction<T>>] {
  const [draft, setDraft] = useState<T>(defaults);
  useEffect(() => {
    setDraft(defaults);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clipId]);
  const committedKey = JSON.stringify(committed);
  useEffect(() => {
    setDraft(committed);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [committedKey]);
  return [draft, setDraft];
}

/* ------------------------------------------------------------------ */
/* Workspace shell                                                      */
/* ------------------------------------------------------------------ */

export function ColorWorkspace() {
  const { summary, selectedClipId, setSelectedClipId, playhead, setPlayhead, revision } = useProject();
  const { byId: mediaById } = useMediaList();

  const videoClips = useMemo(() => {
    if (!summary) return [];
    return summary.tracks
      .filter((t) => t.kind === 'video')
      .flatMap((t) => t.clips.map((c) => ({ ...c, trackName: t.name })));
  }, [summary]);

  // Only a clip actually on a video track is gradable here — a clip id
  // selected elsewhere (e.g. an audio clip in the Edit workspace) falls back
  // to the "no clip selected" empty state rather than half-showing controls.
  const selectedClip = useMemo(
    () => videoClips.find((c) => c.id === selectedClipId) ?? null,
    [videoClips, selectedClipId],
  );
  const effectiveClipId = selectedClip?.id ?? null;

  const selectClip = (clipId: string, startSeconds: number, durationSeconds: number): void => {
    setSelectedClipId(clipId);
    setPlayhead(startSeconds + durationSeconds / 2);
  };

  const fx = useClipEffects(effectiveClipId);
  const { loading: fxLoading, error: fxError } = fx;

  const [basicDraft, setBasicDraft] = useDraft<BasicParams>(fx.basic.params, DEFAULT_BASIC, effectiveClipId);
  const [creativeDraft, setCreativeDraft] = useDraft<CreativeParams>(
    fx.creative.params,
    DEFAULT_CREATIVE,
    effectiveClipId,
  );
  const [curvesDraft, setCurvesDraft] = useDraft<CurvesParams>(fx.curves.params, DEFAULT_CURVES, effectiveClipId);
  const [hueCurvesDraft, setHueCurvesDraft] = useDraft<HueCurvesParams>(
    fx.hueCurves.params,
    DEFAULT_HUE_CURVES,
    effectiveClipId,
  );
  const [wheelsDraft, setWheelsDraft] = useDraft<WheelsParams>(fx.wheels.params, DEFAULT_WHEELS, effectiveClipId);
  const [hslDraft, setHslDraft] = useDraft<HslSecondaryParams>(
    fx.hslSecondary.params,
    DEFAULT_HSL_SECONDARY,
    effectiveClipId,
  );
  const [vignetteDraft, setVignetteDraft] = useDraft<VignetteParams>(
    fx.vignette.params,
    DEFAULT_VIGNETTE,
    effectiveClipId,
  );
  const [keyDraft, setKeyDraft] = useDraft<KeyParams>(fx.key.params, DEFAULT_KEY, effectiveClipId);

  const monitorEnabled = effectiveClipId !== null;
  const { frame, loading: frameLoading, error: frameError } = useColorFrame(
    playhead,
    640,
    revision,
    monitorEnabled,
    400,
  );

  const [scopeTab, setScopeTab] = useState<ScopeKind>('waveform');
  const { src: scopeSrc, loading: scopeLoading } = useScopeImage(playhead, scopeTab, revision, monitorEnabled, 400);

  /* ---------------- Input LUT ---------------- */

  const [luts, setLuts] = useState<Array<{ fileName: string; path: string }>>([]);
  const [lutListRev, setLutListRev] = useState(0);
  const [lutBusy, setLutBusy] = useState(false);
  const [lutError, setLutError] = useState<string | null>(null);

  useEffect(() => {
    if (!monitorEnabled) return;
    let cancelled = false;
    void invoke('list_luts', {})
      .then((res) => {
        if (!cancelled) setLuts(res.luts);
      })
      .catch(() => {
        // The LUT catalog is a convenience — uploading still works without it.
      });
    return () => {
      cancelled = true;
    };
  }, [monitorEnabled, lutListRev]);

  const applyLutPath = useCallback(
    async (path: string): Promise<void> => {
      setLutError(null);
      await fx.lut.commit({ path });
    },
    [fx.lut],
  );

  const handleLutUpload = async (file: File): Promise<void> => {
    setLutBusy(true);
    setLutError(null);
    try {
      const base64 = await fileToBase64(file);
      const imported = await invoke('import_lut', { fileName: file.name, base64 });
      await fx.lut.commit({ path: imported.path });
      setLutListRev((n) => n + 1);
    } catch (err) {
      setLutError(describeError(err));
    } finally {
      setLutBusy(false);
    }
  };

  /* ---------------- section commit helpers ---------------- */

  const resetBasicField = (key: keyof BasicParams): void => {
    const merged: BasicParams = { ...basicDraft, [key]: 0 };
    setBasicDraft(merged);
    void fx.basic.commit(merged);
  };
  const resetAllBasic = (): void => {
    setBasicDraft(DEFAULT_BASIC);
    void fx.basic.commit(DEFAULT_BASIC);
  };

  const commitKeyColor = (): void => {
    if (HEX_RE.test(keyDraft.keyColor)) {
      void fx.key.commit(keyDraft);
    } else {
      setKeyDraft((prev) => ({ ...prev, keyColor: fx.key.params.keyColor }));
    }
  };

  /* ---------------- Color match ---------------- */

  const [matchRef, setMatchRef] = useState<string>('');
  const [matchBusy, setMatchBusy] = useState(false);
  const [matchError, setMatchError] = useState<string | null>(null);
  const [matchExplain, setMatchExplain] = useState<string[] | null>(null);

  // Any other video clip can be the reference shot.
  const referenceChoices = useMemo(
    () => videoClips.filter((c) => c.id !== effectiveClipId),
    [videoClips, effectiveClipId],
  );

  /**
   * Ask the engine for the Basic Correction that moves this clip towards the
   * reference, then apply it as a NORMAL color.basic effect — the match is a
   * starting point the user keeps editing, never a baked result.
   */
  const runMatch = async (): Promise<void> => {
    if (effectiveClipId === null || matchRef === '') return;
    setMatchBusy(true);
    setMatchError(null);
    try {
      const res = await invoke('match_color', { clipId: effectiveClipId, referenceClipId: matchRef });
      setMatchExplain(res.explain);
      setBasicDraft(res.params);
      await fx.basic.commit(res.params);
    } catch (err) {
      setMatchError(describeError(err));
      setMatchExplain(null);
    } finally {
      setMatchBusy(false);
    }
  };

  if (summary === null) {
    return (
      <div className="workspace-grid" style={{ gridTemplateColumns: '1fr' }}>
        <div className="panel">
          <div className="empty-state">
            <Palette size={20} />
            <span>No project open.</span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="workspace-grid color-ws">
      <div className="panel color-clips">
        <div className="panel-header">Clips</div>
        <div className="panel-body color-clip-list">
          {videoClips.length === 0 ? (
            <div className="empty-state">
              <Film size={18} />
              <span>No video clips on the timeline yet.</span>
            </div>
          ) : (
            videoClips.map((c) => (
              <button
                key={c.id}
                className={`color-clip-item ${c.id === selectedClipId ? 'selected' : ''}`}
                onClick={() => selectClip(c.id, c.startSeconds, c.durationSeconds)}
              >
                <Film size={13} className="color-clip-icon" />
                <span className="color-clip-text">
                  <span className="color-clip-name">{baseName(mediaById.get(c.media)?.path ?? c.media)}</span>
                  <span className="muted color-clip-meta">
                    <span className="timecode">
                      {formatClock(c.startSeconds)}–{formatClock(c.startSeconds + c.durationSeconds)}
                    </span>
                    <span>{c.id}</span>
                  </span>
                </span>
              </button>
            ))
          )}
        </div>
      </div>

      <div className="color-center">
        <div className="panel color-monitor">
          <div className="panel-header">
            Program monitor
            {frame && (
              <span className="timecode" style={{ marginLeft: 'auto' }}>
                {frame.atSeconds.toFixed(2)}s
              </span>
            )}
          </div>
          <div className="color-monitor-stage">
            {!monitorEnabled && <span className="muted">Select a clip to grade — or ask Claude to match colors.</span>}
            {monitorEnabled && frameLoading && !frame && <span className="muted">Loading…</span>}
            {monitorEnabled && frame && <img src={frame.src} alt="Graded frame at the playhead" />}
            {monitorEnabled && frameError && <span className="color-error">{frameError}</span>}
          </div>
        </div>

        <div className="panel color-scopes">
          <div className="panel-header color-scope-tabs">
            {SCOPE_TABS.map((tab) => (
              <button
                key={tab.id}
                className={`color-scope-tab ${scopeTab === tab.id ? 'active' : ''}`}
                onClick={() => setScopeTab(tab.id)}
                disabled={!monitorEnabled}
              >
                {tab.label}
              </button>
            ))}
          </div>
          <div className="color-scope-stage">
            {!monitorEnabled && <span className="muted">No scope to show.</span>}
            {monitorEnabled && scopeLoading && !scopeSrc && <span className="muted">Loading…</span>}
            {monitorEnabled && scopeSrc && <img src={scopeSrc} alt={`${scopeTab} scope`} />}
          </div>
        </div>
      </div>

      <div className="color-controls">
        {!monitorEnabled ? (
          <div className="panel">
            <div className="empty-state">
              <Palette size={18} />
              <span>Select a clip to grade — or ask Claude to match colors.</span>
            </div>
          </div>
        ) : (
          <>
            <Section icon={<FileUp size={13} />} title="Input LUT">
              <label className="color-lut-upload">
                <input
                  type="file"
                  accept=".cube"
                  aria-label="Upload .cube"
                  disabled={lutBusy || fxLoading}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = '';
                    if (file) void handleLutUpload(file);
                  }}
                />
                <span className="color-lut-upload-btn">{lutBusy ? 'Importing…' : 'Upload .cube'}</span>
              </label>
              <select
                aria-label="Imported LUTs"
                value=""
                disabled={lutBusy || fxLoading || luts.length === 0}
                onChange={(e) => {
                  if (e.target.value !== '') void applyLutPath(e.target.value);
                }}
              >
                <option value="">{luts.length > 0 ? 'Apply an imported LUT…' : 'No LUTs imported yet'}</option>
                {luts.map((l) => (
                  <option key={l.path} value={l.path}>
                    {l.fileName}
                  </option>
                ))}
              </select>
              {fx.lut.hasEffect ? (
                <div className="color-lut-applied">
                  <span className="color-param-label">Applied</span>
                  <span className="color-lut-name">{baseName(fx.lut.params.path)}</span>
                  <button
                    className="ghost color-lut-remove"
                    aria-label="Remove LUT"
                    disabled={fxLoading}
                    onClick={() => void fx.lut.remove()}
                  >
                    Remove
                  </button>
                </div>
              ) : (
                <p className="muted color-hint">No LUT on this clip — upload a .cube or pick one above.</p>
              )}
              {lutError && (
                <div className="color-error-row">
                  <Droplet size={13} />
                  <span>{lutError}</span>
                </div>
              )}
            </Section>

            <Section
              icon={<Palette size={13} />}
              title="Basic Correction"
              defaultOpen
              headerExtra={
                <button className="ghost color-reset-all" onClick={resetAllBasic} disabled={fxLoading}>
                  Reset All
                </button>
              }
            >
              {BASIC_SLIDERS.map((s) => (
                <ParamSlider
                  key={s.key}
                  label={s.label}
                  min={s.min}
                  max={s.max}
                  step={s.step}
                  value={basicDraft[s.key]}
                  disabled={fxLoading}
                  onChange={(v) => setBasicDraft((prev) => ({ ...prev, [s.key]: v }))}
                  onCommit={() => void fx.basic.commit(basicDraft)}
                  onReset={() => resetBasicField(s.key)}
                />
              ))}
              <p className="muted color-hint">Double-click a slider to reset it to 0.</p>
            </Section>

            <Section icon={<Pipette size={13} />} title="Color Match">
              <p className="muted color-hint">
                Measures a reference shot and this clip, then writes the Basic Correction that closes
                the gap — as ordinary sliders you can keep editing.
              </p>
              <select
                aria-label="Reference clip"
                value={matchRef}
                disabled={matchBusy || fxLoading || referenceChoices.length === 0}
                onChange={(e) => setMatchRef(e.target.value)}
              >
                <option value="">
                  {referenceChoices.length > 0 ? 'Pick a reference clip…' : 'No other clip to match against'}
                </option>
                {referenceChoices.map((c) => (
                  <option key={c.id} value={c.id}>
                    {baseName(mediaById.get(c.media)?.path ?? c.media)} · {formatClock(c.startSeconds)}
                  </option>
                ))}
              </select>
              <button
                className="ghost color-reset-all"
                disabled={matchBusy || fxLoading || matchRef === ''}
                onClick={() => void runMatch()}
              >
                {matchBusy ? 'Matching…' : 'Match to reference'}
              </button>
              {matchExplain && (
                <ul className="muted color-hint">
                  {matchExplain.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              )}
              {matchError && (
                <div className="color-error-row">
                  <Droplet size={13} />
                  <span>{matchError}</span>
                </div>
              )}
            </Section>

            <Section
              icon={<Sparkles size={13} />}
              title="Creative"
              headerExtra={
                <button
                  className="ghost color-reset-all"
                  disabled={fxLoading || !fx.creative.hasEffect}
                  onClick={() => {
                    setCreativeDraft(DEFAULT_CREATIVE);
                    void fx.creative.commit(DEFAULT_CREATIVE);
                  }}
                >
                  Reset
                </button>
              }
            >
              {CREATIVE_SLIDERS.map((s) => (
                <ParamSlider
                  key={s.key}
                  label={s.label}
                  min={s.min}
                  max={s.max}
                  step={1}
                  value={creativeDraft[s.key]}
                  disabled={fxLoading}
                  onChange={(v) => setCreativeDraft((prev) => ({ ...prev, [s.key]: v }))}
                  onCommit={() => void fx.creative.commit(creativeDraft)}
                  onReset={() => {
                    const merged: CreativeParams = { ...creativeDraft, [s.key]: 0 };
                    setCreativeDraft(merged);
                    void fx.creative.commit(merged);
                  }}
                />
              ))}
            </Section>

            <Section
              icon={<Spline size={13} />}
              title="Curves"
              headerExtra={
                <button
                  className="ghost color-reset-all"
                  disabled={fxLoading || !fx.curves.hasEffect}
                  onClick={() => {
                    setCurvesDraft(DEFAULT_CURVES);
                    void fx.curves.commit(DEFAULT_CURVES);
                  }}
                >
                  Reset
                </button>
              }
            >
              <p className="muted color-hint">Bends a 5-point master luma curve — blacks through whites.</p>
              {CURVES_SLIDERS.map((s) => (
                <ParamSlider
                  key={s.key}
                  label={s.label}
                  min={-100}
                  max={100}
                  step={1}
                  value={curvesDraft[s.key]}
                  disabled={fxLoading}
                  onChange={(v) => setCurvesDraft((prev) => ({ ...prev, [s.key]: v }))}
                  onCommit={() => void fx.curves.commit(curvesDraft)}
                  onReset={() => {
                    const merged: CurvesParams = { ...curvesDraft, [s.key]: 0 };
                    setCurvesDraft(merged);
                    void fx.curves.commit(merged);
                  }}
                />
              ))}
            </Section>

            <Section
              icon={<Rainbow size={13} />}
              title="Hue Curves"
              headerExtra={
                <button
                  className="ghost color-reset-all"
                  disabled={fxLoading || !fx.hueCurves.hasEffect}
                  onClick={() => {
                    setHueCurvesDraft(DEFAULT_HUE_CURVES);
                    void fx.hueCurves.commit(DEFAULT_HUE_CURVES);
                  }}
                >
                  Reset
                </button>
              }
            >
              {HUE_CURVE_GROUPS.map((group) => (
                <div key={group.prefix} className="color-wheel-block">
                  <span className="color-param-label">{group.title}</span>
                  <p className="muted color-hint">{group.hint}</p>
                  {HUE_NODE_LABELS.map((node) => {
                    const key = `${group.prefix}${node.suffix}` as keyof HueCurvesParams;
                    return (
                      <ParamSlider
                        key={key}
                        label={`${group.title} ${node.label}`}
                        min={-100}
                        max={100}
                        step={1}
                        value={hueCurvesDraft[key]}
                        disabled={fxLoading}
                        onChange={(v) => setHueCurvesDraft((prev) => ({ ...prev, [key]: v }))}
                        onCommit={() => void fx.hueCurves.commit(hueCurvesDraft)}
                        onReset={() => {
                          const merged: HueCurvesParams = { ...hueCurvesDraft, [key]: 0 };
                          setHueCurvesDraft(merged);
                          void fx.hueCurves.commit(merged);
                        }}
                      />
                    );
                  })}
                </div>
              ))}
            </Section>

            <Section
              icon={<CircleDot size={13} />}
              title="Color Wheels"
              headerExtra={
                <button
                  className="ghost color-reset-all"
                  disabled={fxLoading || !fx.wheels.hasEffect}
                  onClick={() => {
                    setWheelsDraft(DEFAULT_WHEELS);
                    void fx.wheels.commit(DEFAULT_WHEELS);
                  }}
                >
                  Reset
                </button>
              }
            >
              {WHEEL_GROUPS.map((group) => (
                <div key={group.title} className="color-wheel-block">
                  <span className="color-param-label">{group.title}</span>
                  <div className="color-wheel-group">
                    {group.keys.map((s) => (
                      <ParamSlider
                        key={s.key}
                        label={`${group.title} ${s.label}`}
                        min={-100}
                        max={100}
                        step={1}
                        value={wheelsDraft[s.key]}
                        disabled={fxLoading}
                        onChange={(v) => setWheelsDraft((prev) => ({ ...prev, [s.key]: v }))}
                        onCommit={() => void fx.wheels.commit(wheelsDraft)}
                        onReset={() => {
                          const merged: WheelsParams = { ...wheelsDraft, [s.key]: 0 };
                          setWheelsDraft(merged);
                          void fx.wheels.commit(merged);
                        }}
                      />
                    ))}
                  </div>
                </div>
              ))}
            </Section>

            <Section
              icon={<Contrast size={13} />}
              title="HSL Secondary"
              headerExtra={
                <button
                  className="ghost color-reset-all"
                  aria-label="Remove HSL Secondary"
                  disabled={fxLoading || !fx.hslSecondary.hasEffect}
                  onClick={() => void fx.hslSecondary.remove()}
                >
                  Remove
                </button>
              }
            >
              <p className="muted color-hint">
                Keys a hue/saturation/lightness range, then corrects only that region. Show Mask
                renders the matte itself so you can dial the key in by looking at it.
              </p>
              <label className="color-key-enable">
                <input
                  type="checkbox"
                  aria-label="Show Mask"
                  checked={hslDraft.showMask}
                  disabled={fxLoading}
                  onChange={(e) => {
                    const merged: HslSecondaryParams = { ...hslDraft, showMask: e.target.checked };
                    setHslDraft(merged);
                    void fx.hslSecondary.commit(merged);
                  }}
                />
                Show Mask
              </label>
              <div className="color-wheel-block">
                <span className="color-param-label">Key</span>
                {HSL_KEY_SLIDERS.map((s) => (
                  <ParamSlider
                    key={s.key}
                    label={s.label}
                    min={s.min}
                    max={s.max}
                    step={1}
                    value={hslDraft[s.key] as number}
                    disabled={fxLoading}
                    onChange={(v) => setHslDraft((prev) => ({ ...prev, [s.key]: v }))}
                    onCommit={() => void fx.hslSecondary.commit(hslDraft)}
                  />
                ))}
              </div>
              <div className="color-wheel-block">
                <span className="color-param-label">Refine</span>
                {HSL_REFINE_SLIDERS.map((s) => (
                  <ParamSlider
                    key={s.key}
                    label={s.label}
                    min={0}
                    max={100}
                    step={1}
                    value={hslDraft[s.key] as number}
                    disabled={fxLoading}
                    onChange={(v) => setHslDraft((prev) => ({ ...prev, [s.key]: v }))}
                    onCommit={() => void fx.hslSecondary.commit(hslDraft)}
                  />
                ))}
              </div>
              <div className="color-wheel-block">
                <span className="color-param-label">Correction</span>
                {HSL_CORRECTION_SLIDERS.map((s) => (
                  <ParamSlider
                    key={s.key}
                    label={`Secondary ${s.label}`}
                    min={s.min}
                    max={s.max}
                    step={1}
                    value={hslDraft[s.key] as number}
                    disabled={fxLoading}
                    onChange={(v) => setHslDraft((prev) => ({ ...prev, [s.key]: v }))}
                    onCommit={() => void fx.hslSecondary.commit(hslDraft)}
                  />
                ))}
              </div>
            </Section>

            <Section
              icon={<Aperture size={13} />}
              title="Vignette"
              headerExtra={
                <button
                  className="ghost color-reset-all"
                  disabled={fxLoading || !fx.vignette.hasEffect}
                  onClick={() => {
                    setVignetteDraft(DEFAULT_VIGNETTE);
                    void fx.vignette.commit(DEFAULT_VIGNETTE);
                  }}
                >
                  Reset
                </button>
              }
            >
              <ParamSlider
                label="Amount"
                min={0}
                max={100}
                step={1}
                value={vignetteDraft.amount}
                disabled={fxLoading}
                onChange={(v) => setVignetteDraft({ amount: v })}
                onCommit={() => void fx.vignette.commit(vignetteDraft)}
                onReset={() => {
                  setVignetteDraft(DEFAULT_VIGNETTE);
                  void fx.vignette.commit(DEFAULT_VIGNETTE);
                }}
              />
            </Section>

            <Section
              icon={<Wand2 size={13} />}
              title="Ultra Key"
              headerExtra={
                <label className="color-key-enable">
                  <input
                    type="checkbox"
                    checked={fx.key.hasEffect}
                    disabled={fx.key.hasEffect || fxLoading}
                    onChange={() => void fx.key.commit(keyDraft)}
                  />
                  Enabled
                </label>
              }
            >
              {!fx.key.hasEffect && (
                <p className="muted color-hint">
                  Enable Ultra Key to apply chroma keying to this clip with the defaults below.
                </p>
              )}
              {fx.key.hasEffect && (
                <div className="color-lut-applied">
                  <p className="muted color-hint">Ultra Key applied — Remove takes it off this clip.</p>
                  <button
                    className="ghost color-lut-remove"
                    aria-label="Remove Ultra Key"
                    disabled={fxLoading}
                    onClick={() => void fx.key.remove()}
                  >
                    Remove
                  </button>
                </div>
              )}
              <label className="color-key-color">
                <span className="color-param-label">Key Color</span>
                <span className="color-key-color-row">
                  <span
                    className="color-swatch"
                    style={{ background: HEX_RE.test(keyDraft.keyColor) ? keyDraft.keyColor : '#000' }}
                  />
                  <input
                    type="text"
                    aria-label="Key Color"
                    value={keyDraft.keyColor}
                    disabled={!fx.key.hasEffect || fxLoading}
                    onChange={(e) => setKeyDraft((prev) => ({ ...prev, keyColor: e.target.value }))}
                    onBlur={commitKeyColor}
                  />
                </span>
              </label>
              <div className="color-key-presets">
                <span className="color-param-label">Preset</span>
                {Object.keys(KEY_PRESETS).map((name) => (
                  <button
                    key={name}
                    className="ghost color-reset-all"
                    disabled={!fx.key.hasEffect || fxLoading}
                    onClick={() => {
                      const merged: KeyParams = { ...keyDraft, ...KEY_PRESETS[name] };
                      setKeyDraft(merged);
                      void fx.key.commit(merged);
                    }}
                  >
                    {name}
                  </button>
                ))}
              </div>
              <label className="color-key-enable">
                <input
                  type="checkbox"
                  aria-label="Alpha matte view"
                  checked={keyDraft.output === 'alpha'}
                  disabled={!fx.key.hasEffect || fxLoading}
                  onChange={(e) => {
                    const merged: KeyParams = { ...keyDraft, output: e.target.checked ? 'alpha' : 'composite' };
                    setKeyDraft(merged);
                    void fx.key.commit(merged);
                  }}
                />
                Alpha matte view
              </label>
              {KEY_GROUPS.map((group) => (
                <div key={group.title} className="color-wheel-block">
                  <span className="color-param-label">{group.title}</span>
                  {group.keys.map((s) => (
                    <ParamSlider
                      key={s.key}
                      label={`${group.title} ${s.label}`}
                      min={s.min}
                      max={s.max}
                      step={1}
                      value={keyDraft[s.key] as number}
                      disabled={!fx.key.hasEffect || fxLoading}
                      onChange={(v) => setKeyDraft((prev) => ({ ...prev, [s.key]: v }))}
                      onCommit={() => void fx.key.commit(keyDraft)}
                    />
                  ))}
                </div>
              ))}
            </Section>
          </>
        )}
        {fxError && (
          <div className="color-error-row">
            <Droplet size={13} />
            <span>{fxError}</span>
          </div>
        )}
        {!selectedClip && selectedClipId !== null && (
          <p className="muted color-hint">
            The selected clip isn't a video clip on this timeline — pick one from the list on the left.
          </p>
        )}
      </div>
    </div>
  );
}
