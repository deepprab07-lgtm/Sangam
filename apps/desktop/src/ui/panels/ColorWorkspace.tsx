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
import { useT, type StringKey, type Translator } from '../i18n.ts';
import './color.css';

type ScopeKind = CommandMap['get_scope']['args']['kind'];

const SCOPE_TABS: Array<{ id: ScopeKind; labelKey: StringKey }> = [
  { id: 'waveform', labelKey: 'color.scope.waveform' },
  { id: 'vectorscope', labelKey: 'color.scope.vectorscope' },
  { id: 'histogram', labelKey: 'color.scope.histogram' },
];

const BASIC_SLIDERS: Array<{
  key: keyof BasicParams;
  labelKey: StringKey;
  min: number;
  max: number;
  step: number;
}> = [
  { key: 'temperature', labelKey: 'color.basic.temperature', min: -100, max: 100, step: 1 },
  { key: 'tint', labelKey: 'color.basic.tint', min: -100, max: 100, step: 1 },
  { key: 'exposure', labelKey: 'color.basic.exposure', min: -5, max: 5, step: 0.1 },
  { key: 'contrast', labelKey: 'color.basic.contrast', min: -100, max: 100, step: 1 },
  { key: 'saturation', labelKey: 'color.basic.saturation', min: -100, max: 100, step: 1 },
];

const CREATIVE_SLIDERS: Array<{ key: keyof CreativeParams; labelKey: StringKey; min: number; max: number }> = [
  { key: 'fadedFilm', labelKey: 'color.creative.fadedFilm', min: 0, max: 100 },
  { key: 'sharpen', labelKey: 'color.creative.sharpen', min: 0, max: 100 },
  { key: 'vibrance', labelKey: 'color.creative.vibrance', min: -100, max: 100 },
];

const CURVES_SLIDERS: Array<{ key: keyof CurvesParams; labelKey: StringKey }> = [
  { key: 'blacks', labelKey: 'color.curves.blacks' },
  { key: 'shadows', labelKey: 'color.curves.shadows' },
  { key: 'mids', labelKey: 'color.curves.mids' },
  { key: 'highlights', labelKey: 'color.curves.highlights' },
  { key: 'whites', labelKey: 'color.curves.whites' },
];

/** `id` is the React key and never changes with the language; `titleKey` is
 *  what the user reads. R/G/B stay literal — a channel letter is the same in
 *  every language, and the group name beside it carries the meaning. */
const WHEEL_GROUPS: Array<{
  id: string;
  titleKey: StringKey;
  keys: Array<{ key: keyof WheelsParams; label: string }>;
}> = [
  {
    id: 'shadows',
    titleKey: 'color.wheels.shadows',
    keys: [
      { key: 'shadowR', label: 'R' },
      { key: 'shadowG', label: 'G' },
      { key: 'shadowB', label: 'B' },
    ],
  },
  {
    id: 'midtones',
    titleKey: 'color.wheels.midtones',
    keys: [
      { key: 'midR', label: 'R' },
      { key: 'midG', label: 'G' },
      { key: 'midB', label: 'B' },
    ],
  },
  {
    id: 'highlights',
    titleKey: 'color.wheels.highlights',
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
const HUE_NODE_LABELS: Array<{ suffix: string; labelKey: StringKey }> = [
  { suffix: 'R', labelKey: 'color.hue.red' },
  { suffix: 'Y', labelKey: 'color.hue.yellow' },
  { suffix: 'G', labelKey: 'color.hue.green' },
  { suffix: 'C', labelKey: 'color.hue.cyan' },
  { suffix: 'B', labelKey: 'color.hue.blue' },
  { suffix: 'M', labelKey: 'color.hue.magenta' },
];

const HUE_CURVE_GROUPS: Array<{
  prefix: 'sat' | 'hue' | 'luma';
  titleKey: StringKey;
  hintKey: StringKey;
}> = [
  { prefix: 'sat', titleKey: 'color.hue.sat', hintKey: 'color.hue.sat.hint' },
  { prefix: 'hue', titleKey: 'color.hue.hue', hintKey: 'color.hue.hue.hint' },
  { prefix: 'luma', titleKey: 'color.hue.luma', hintKey: 'color.hue.luma.hint' },
];

const HSL_KEY_SLIDERS: Array<{
  key: keyof HslSecondaryParams;
  labelKey: StringKey;
  min: number;
  max: number;
}> = [
  { key: 'hue', labelKey: 'color.hsl.hue', min: 0, max: 360 },
  { key: 'hueRange', labelKey: 'color.hsl.hueRange', min: 0, max: 180 },
  { key: 'satMin', labelKey: 'color.hsl.satMin', min: 0, max: 100 },
  { key: 'satMax', labelKey: 'color.hsl.satMax', min: 0, max: 100 },
  { key: 'lumaMin', labelKey: 'color.hsl.lumaMin', min: 0, max: 100 },
  { key: 'lumaMax', labelKey: 'color.hsl.lumaMax', min: 0, max: 100 },
  { key: 'softness', labelKey: 'color.hsl.softness', min: 0, max: 100 },
];

const HSL_REFINE_SLIDERS: Array<{ key: keyof HslSecondaryParams; labelKey: StringKey }> = [
  { key: 'denoise', labelKey: 'color.hsl.denoise' },
  { key: 'blur', labelKey: 'color.hsl.blur' },
];

const HSL_CORRECTION_SLIDERS: Array<{
  key: keyof HslSecondaryParams;
  labelKey: StringKey;
  min: number;
  max: number;
}> = [
  { key: 'temperature', labelKey: 'color.basic.temperature', min: -100, max: 100 },
  { key: 'tint', labelKey: 'color.basic.tint', min: -100, max: 100 },
  { key: 'contrast', labelKey: 'color.basic.contrast', min: -100, max: 100 },
  { key: 'saturation', labelKey: 'color.basic.saturation', min: -100, max: 100 },
  { key: 'sharpen', labelKey: 'color.creative.sharpen', min: 0, max: 100 },
];

/** Ultra Key, Premiere's three groups in Premiere's order. */
const KEY_GROUPS: Array<{
  id: string;
  titleKey: StringKey;
  keys: Array<{ key: keyof KeyParams; labelKey: StringKey; min: number; max: number }>;
}> = [
  {
    id: 'generation',
    titleKey: 'color.key.group.generation',
    keys: [
      { key: 'transparency', labelKey: 'color.key.transparency', min: 0, max: 100 },
      { key: 'highlight', labelKey: 'color.key.highlight', min: 0, max: 100 },
      { key: 'shadow', labelKey: 'color.key.shadow', min: 0, max: 100 },
      { key: 'tolerance', labelKey: 'color.key.tolerance', min: 0, max: 100 },
      { key: 'pedestal', labelKey: 'color.key.pedestal', min: 0, max: 100 },
    ],
  },
  {
    id: 'cleanup',
    titleKey: 'color.key.group.cleanup',
    keys: [
      { key: 'choke', labelKey: 'color.key.choke', min: -100, max: 100 },
      { key: 'soften', labelKey: 'color.key.soften', min: 0, max: 100 },
      { key: 'contrast', labelKey: 'color.key.contrast', min: 0, max: 100 },
      { key: 'midPoint', labelKey: 'color.key.midPoint', min: 0, max: 100 },
    ],
  },
  {
    id: 'spill',
    titleKey: 'color.key.group.spill',
    keys: [
      { key: 'desaturate', labelKey: 'color.key.desaturate', min: 0, max: 100 },
      { key: 'range', labelKey: 'color.key.range', min: 0, max: 100 },
      { key: 'spill', labelKey: 'color.key.spill', min: 0, max: 100 },
      { key: 'luma', labelKey: 'color.key.luma', min: 0, max: 100 },
    ],
  },
  {
    id: 'edge',
    titleKey: 'color.key.group.edge',
    keys: [{ key: 'softness', labelKey: 'color.key.softness', min: 0, max: 100 }],
  },
];

/**
 * KEY_PRESETS is keyed by name in hooks/useClipEffects.ts (which this panel
 * does not own), so the display name is looked up here and falls back to the
 * raw name if a preset is ever added without a string.
 */
const KEY_PRESET_LABELS: Record<string, StringKey> = {
  Default: 'color.key.preset.default',
  Relaxed: 'color.key.preset.relaxed',
  Aggressive: 'color.key.preset.aggressive',
};

function presetLabel(t: Translator, name: string): string {
  const key = KEY_PRESET_LABELS[name];
  return key === undefined ? name : t(key);
}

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
  const t = useT();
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
            <span>{t('common.noProject')}</span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="workspace-grid color-ws">
      <div className="panel color-clips">
        <div className="panel-header">{t('color.clips')}</div>
        <div className="panel-body color-clip-list">
          {videoClips.length === 0 ? (
            <div className="empty-state">
              <Film size={18} />
              <span>{t('color.noVideoClips')}</span>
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
            {t('color.monitor')}
            {frame && (
              <span className="timecode" style={{ marginLeft: 'auto' }}>
                {frame.atSeconds.toFixed(2)}s
              </span>
            )}
          </div>
          <div className="color-monitor-stage">
            {!monitorEnabled && <span className="muted">{t('color.selectClip')}</span>}
            {monitorEnabled && frameLoading && !frame && <span className="muted">{t('common.loading')}</span>}
            {monitorEnabled && frame && <img src={frame.src} alt={t('color.frameAlt')} />}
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
                {t(tab.labelKey)}
              </button>
            ))}
          </div>
          <div className="color-scope-stage">
            {!monitorEnabled && <span className="muted">{t('color.noScope')}</span>}
            {monitorEnabled && scopeLoading && !scopeSrc && <span className="muted">{t('common.loading')}</span>}
            {monitorEnabled && scopeSrc && (
              <img
                src={scopeSrc}
                alt={t('color.scopeAlt', {
                  kind: t(SCOPE_TABS.find((tab) => tab.id === scopeTab)!.labelKey),
                })}
              />
            )}
          </div>
        </div>
      </div>

      <div className="color-controls">
        {!monitorEnabled ? (
          <div className="panel">
            <div className="empty-state">
              <Palette size={18} />
              <span>{t('color.selectClip')}</span>
            </div>
          </div>
        ) : (
          <>
            <Section icon={<FileUp size={13} />} title={t('color.section.lut')}>
              <label className="color-lut-upload">
                <input
                  type="file"
                  accept=".cube"
                  aria-label={t('color.lut.upload')}
                  disabled={lutBusy || fxLoading}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = '';
                    if (file) void handleLutUpload(file);
                  }}
                />
                <span className="color-lut-upload-btn">
                  {lutBusy ? t('color.lut.importing') : t('color.lut.upload')}
                </span>
              </label>
              <select
                aria-label={t('color.lut.list')}
                value=""
                disabled={lutBusy || fxLoading || luts.length === 0}
                onChange={(e) => {
                  if (e.target.value !== '') void applyLutPath(e.target.value);
                }}
              >
                <option value="">
                  {luts.length > 0 ? t('color.lut.apply') : t('color.lut.none')}
                </option>
                {luts.map((l) => (
                  <option key={l.path} value={l.path}>
                    {l.fileName}
                  </option>
                ))}
              </select>
              {fx.lut.hasEffect ? (
                <div className="color-lut-applied">
                  <span className="color-param-label">{t('color.lut.applied')}</span>
                  <span className="color-lut-name">{baseName(fx.lut.params.path)}</span>
                  <button
                    className="ghost color-lut-remove"
                    aria-label={t('color.lut.remove')}
                    disabled={fxLoading}
                    onClick={() => void fx.lut.remove()}
                  >
                    {t('common.remove')}
                  </button>
                </div>
              ) : (
                <p className="muted color-hint">{t('color.lut.empty')}</p>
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
              title={t('color.section.basic')}
              defaultOpen
              headerExtra={
                <button className="ghost color-reset-all" onClick={resetAllBasic} disabled={fxLoading}>
                  {t('common.resetAll')}
                </button>
              }
            >
              {BASIC_SLIDERS.map((s) => (
                <ParamSlider
                  key={s.key}
                  label={t(s.labelKey)}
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
              <p className="muted color-hint">{t('color.basic.doubleClick')}</p>
            </Section>

            <Section icon={<Pipette size={13} />} title={t('color.section.match')}>
              <p className="muted color-hint">{t('color.match.hint')}</p>
              <select
                aria-label={t('color.match.reference')}
                value={matchRef}
                disabled={matchBusy || fxLoading || referenceChoices.length === 0}
                onChange={(e) => setMatchRef(e.target.value)}
              >
                <option value="">
                  {referenceChoices.length > 0 ? t('color.match.pick') : t('color.match.noOther')}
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
                {matchBusy ? t('color.match.running') : t('color.match.run')}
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
              title={t('color.section.creative')}
              headerExtra={
                <button
                  className="ghost color-reset-all"
                  disabled={fxLoading || !fx.creative.hasEffect}
                  onClick={() => {
                    setCreativeDraft(DEFAULT_CREATIVE);
                    void fx.creative.commit(DEFAULT_CREATIVE);
                  }}
                >
                  {t('common.reset')}
                </button>
              }
            >
              {CREATIVE_SLIDERS.map((s) => (
                <ParamSlider
                  key={s.key}
                  label={t(s.labelKey)}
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
              title={t('color.section.curves')}
              headerExtra={
                <button
                  className="ghost color-reset-all"
                  disabled={fxLoading || !fx.curves.hasEffect}
                  onClick={() => {
                    setCurvesDraft(DEFAULT_CURVES);
                    void fx.curves.commit(DEFAULT_CURVES);
                  }}
                >
                  {t('common.reset')}
                </button>
              }
            >
              <p className="muted color-hint">{t('color.curves.hint')}</p>
              {CURVES_SLIDERS.map((s) => (
                <ParamSlider
                  key={s.key}
                  label={t(s.labelKey)}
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
              title={t('color.section.hueCurves')}
              headerExtra={
                <button
                  className="ghost color-reset-all"
                  disabled={fxLoading || !fx.hueCurves.hasEffect}
                  onClick={() => {
                    setHueCurvesDraft(DEFAULT_HUE_CURVES);
                    void fx.hueCurves.commit(DEFAULT_HUE_CURVES);
                  }}
                >
                  {t('common.reset')}
                </button>
              }
            >
              {HUE_CURVE_GROUPS.map((group) => (
                <div key={group.prefix} className="color-wheel-block">
                  <span className="color-param-label">{t(group.titleKey)}</span>
                  <p className="muted color-hint">{t(group.hintKey)}</p>
                  {HUE_NODE_LABELS.map((node) => {
                    const key = `${group.prefix}${node.suffix}` as keyof HueCurvesParams;
                    return (
                      <ParamSlider
                        key={key}
                        label={t('color.groupedParam', {
                          group: t(group.titleKey),
                          param: t(node.labelKey),
                        })}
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
              title={t('color.section.wheels')}
              headerExtra={
                <button
                  className="ghost color-reset-all"
                  disabled={fxLoading || !fx.wheels.hasEffect}
                  onClick={() => {
                    setWheelsDraft(DEFAULT_WHEELS);
                    void fx.wheels.commit(DEFAULT_WHEELS);
                  }}
                >
                  {t('common.reset')}
                </button>
              }
            >
              {WHEEL_GROUPS.map((group) => (
                <div key={group.id} className="color-wheel-block">
                  <span className="color-param-label">{t(group.titleKey)}</span>
                  <div className="color-wheel-group">
                    {group.keys.map((s) => (
                      <ParamSlider
                        key={s.key}
                        label={t('color.groupedParam', { group: t(group.titleKey), param: s.label })}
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
              title={t('color.section.hsl')}
              headerExtra={
                <button
                  className="ghost color-reset-all"
                  aria-label={t('color.hsl.remove')}
                  disabled={fxLoading || !fx.hslSecondary.hasEffect}
                  onClick={() => void fx.hslSecondary.remove()}
                >
                  {t('common.remove')}
                </button>
              }
            >
              <p className="muted color-hint">{t('color.hsl.hint')}</p>
              <label className="color-key-enable">
                <input
                  type="checkbox"
                  aria-label={t('color.hsl.showMask')}
                  checked={hslDraft.showMask}
                  disabled={fxLoading}
                  onChange={(e) => {
                    const merged: HslSecondaryParams = { ...hslDraft, showMask: e.target.checked };
                    setHslDraft(merged);
                    void fx.hslSecondary.commit(merged);
                  }}
                />
                {t('color.hsl.showMask')}
              </label>
              <div className="color-wheel-block">
                <span className="color-param-label">{t('color.hsl.key')}</span>
                {HSL_KEY_SLIDERS.map((s) => (
                  <ParamSlider
                    key={s.key}
                    label={t(s.labelKey)}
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
                <span className="color-param-label">{t('color.hsl.refine')}</span>
                {HSL_REFINE_SLIDERS.map((s) => (
                  <ParamSlider
                    key={s.key}
                    label={t(s.labelKey)}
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
                <span className="color-param-label">{t('color.hsl.correction')}</span>
                {HSL_CORRECTION_SLIDERS.map((s) => (
                  <ParamSlider
                    key={s.key}
                    label={t('color.hsl.secondaryParam', { param: t(s.labelKey) })}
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
              title={t('color.section.vignette')}
              headerExtra={
                <button
                  className="ghost color-reset-all"
                  disabled={fxLoading || !fx.vignette.hasEffect}
                  onClick={() => {
                    setVignetteDraft(DEFAULT_VIGNETTE);
                    void fx.vignette.commit(DEFAULT_VIGNETTE);
                  }}
                >
                  {t('common.reset')}
                </button>
              }
            >
              <ParamSlider
                label={t('color.vignette.amount')}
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
              title={t('color.section.key')}
              headerExtra={
                <label className="color-key-enable">
                  <input
                    type="checkbox"
                    checked={fx.key.hasEffect}
                    disabled={fx.key.hasEffect || fxLoading}
                    onChange={() => void fx.key.commit(keyDraft)}
                  />
                  {t('color.key.enabled')}
                </label>
              }
            >
              {!fx.key.hasEffect && (
                <p className="muted color-hint">{t('color.key.enableHint')}</p>
              )}
              {fx.key.hasEffect && (
                <div className="color-lut-applied">
                  <p className="muted color-hint">{t('color.key.applied')}</p>
                  <button
                    className="ghost color-lut-remove"
                    aria-label={t('color.key.remove')}
                    disabled={fxLoading}
                    onClick={() => void fx.key.remove()}
                  >
                    {t('common.remove')}
                  </button>
                </div>
              )}
              <label className="color-key-color">
                <span className="color-param-label">{t('color.key.color')}</span>
                <span className="color-key-color-row">
                  <span
                    className="color-swatch"
                    style={{ background: HEX_RE.test(keyDraft.keyColor) ? keyDraft.keyColor : '#000' }}
                  />
                  <input
                    type="text"
                    aria-label={t('color.key.color')}
                    value={keyDraft.keyColor}
                    disabled={!fx.key.hasEffect || fxLoading}
                    onChange={(e) => setKeyDraft((prev) => ({ ...prev, keyColor: e.target.value }))}
                    onBlur={commitKeyColor}
                  />
                </span>
              </label>
              <div className="color-key-presets">
                <span className="color-param-label">{t('color.key.preset')}</span>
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
                    {presetLabel(t, name)}
                  </button>
                ))}
              </div>
              <label className="color-key-enable">
                <input
                  type="checkbox"
                  aria-label={t('color.key.alphaView')}
                  checked={keyDraft.output === 'alpha'}
                  disabled={!fx.key.hasEffect || fxLoading}
                  onChange={(e) => {
                    const merged: KeyParams = { ...keyDraft, output: e.target.checked ? 'alpha' : 'composite' };
                    setKeyDraft(merged);
                    void fx.key.commit(merged);
                  }}
                />
                {t('color.key.alphaView')}
              </label>
              {KEY_GROUPS.map((group) => (
                <div key={group.id} className="color-wheel-block">
                  <span className="color-param-label">{t(group.titleKey)}</span>
                  {group.keys.map((s) => (
                    <ParamSlider
                      key={s.key}
                      label={t('color.groupedParam', {
                        group: t(group.titleKey),
                        param: t(s.labelKey),
                      })}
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
          <p className="muted color-hint">{t('color.notVideoClip')}</p>
        )}
      </div>
    </div>
  );
}
