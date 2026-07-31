/**
 * Color workspace (Doc 04 §3 — "Color: Lumetri-class + scopes"): a Premiere
 * Color-page-style three-column layout over the color.basic / key.ultra
 * effect models in engine/src/render/effects.ts.
 *
 *   LEFT    clip selector — every video clip on the timeline
 *   CENTER  preview monitor (get_frame, includeCaptions:false) + a
 *           Waveform / Vectorscope / Histogram scope row (get_scope)
 *   RIGHT   Basic Correction sliders + an Ultra Key panel
 *
 * Persistence: the command surface is frozen and has no get_clip / effect
 * reader, so the current params come from parsing project.sangam via
 * read_preview_file (see hooks/useClipEffects.ts — same pattern as
 * CaptionsWorkspace) and writes go through add_effect (first create) or the
 * small additive set_effect_params command after that.
 *
 * Sliders update local state on every drag tick but only COMMIT (and only
 * then re-render the frame/scopes) on release — this build does not attempt
 * client-side preview of uncommitted params; the frame always reflects the
 * last-committed document, matching every other workspace's refresh model.
 */

import { useEffect, useMemo, useState } from 'react';
import { Droplet, Film, Palette, Wand2 } from 'lucide-react';
import { invoke } from '../api.ts';
import { useProject } from '../store.tsx';
import { useMediaList, baseName } from '../hooks/useMediaList.ts';
import { describeError } from '../hooks/errors.ts';
import {
  useClipEffects,
  DEFAULT_BASIC,
  DEFAULT_KEY,
  type BasicParams,
  type KeyParams,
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

const KEY_SLIDERS: Array<{ key: 'tolerance' | 'softness' | 'spill'; label: string }> = [
  { key: 'tolerance', label: 'Tolerance' },
  { key: 'softness', label: 'Softness' },
  { key: 'spill', label: 'Spill' },
];

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

function formatClock(seconds: number): string {
  const s = Math.max(0, seconds);
  const m = Math.floor(s / 60);
  const rem = (s - m * 60).toFixed(1).padStart(4, '0');
  return `${m}:${rem}`;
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

  const {
    loading: fxLoading,
    error: fxError,
    basicParams,
    keyParams,
    hasKeyEffect,
    commitBasic,
    commitKey,
  } = useClipEffects(effectiveClipId);

  const [basicDraft, setBasicDraft] = useState<BasicParams>(DEFAULT_BASIC);
  const [keyDraft, setKeyDraft] = useState<KeyParams>(DEFAULT_KEY);

  // Reset the draft immediately on clip switch so the panel never shows the
  // previous clip's values while the new clip's document read is in flight.
  useEffect(() => {
    setBasicDraft(DEFAULT_BASIC);
    setKeyDraft(DEFAULT_KEY);
  }, [effectiveClipId]);

  // Resync from the document whenever the COMMITTED values actually change
  // (a fresh doc read after a mutation) — keyed on the primitive fields, not
  // the params object identity, so this never fights an in-progress drag.
  useEffect(() => {
    setBasicDraft(basicParams);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    basicParams.temperature,
    basicParams.tint,
    basicParams.exposure,
    basicParams.contrast,
    basicParams.saturation,
  ]);
  useEffect(() => {
    setKeyDraft(keyParams);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keyParams.keyColor, keyParams.tolerance, keyParams.softness, keyParams.spill]);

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

  const handleBasicField = (key: keyof BasicParams, value: number): void => {
    setBasicDraft((prev) => ({ ...prev, [key]: value }));
  };
  const commitBasicDraft = (): void => {
    void commitBasic(basicDraft);
  };
  const resetBasicField = (key: keyof BasicParams): void => {
    const merged: BasicParams = { ...basicDraft, [key]: 0 };
    setBasicDraft(merged);
    void commitBasic(merged);
  };
  const resetAllBasic = (): void => {
    setBasicDraft(DEFAULT_BASIC);
    void commitBasic(DEFAULT_BASIC);
  };

  const handleKeyField = (key: 'tolerance' | 'softness' | 'spill', value: number): void => {
    setKeyDraft((prev) => ({ ...prev, [key]: value }));
  };
  const commitKeyDraft = (): void => {
    void commitKey(keyDraft);
  };
  const commitKeyColor = (): void => {
    if (HEX_RE.test(keyDraft.keyColor)) {
      void commitKey(keyDraft);
    } else {
      setKeyDraft((prev) => ({ ...prev, keyColor: keyParams.keyColor }));
    }
  };
  const enableKey = (): void => {
    void commitKey(keyDraft);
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
            <div className="panel color-section">
              <div className="panel-header">
                <Palette size={13} />
                Basic Correction
                <button className="ghost color-reset-all" onClick={resetAllBasic} disabled={fxLoading}>
                  Reset All
                </button>
              </div>
              <div className="panel-body color-section-body">
                {BASIC_SLIDERS.map((s) => (
                  <ParamSlider
                    key={s.key}
                    label={s.label}
                    min={s.min}
                    max={s.max}
                    step={s.step}
                    value={basicDraft[s.key]}
                    disabled={fxLoading}
                    onChange={(v) => handleBasicField(s.key, v)}
                    onCommit={commitBasicDraft}
                    onReset={() => resetBasicField(s.key)}
                  />
                ))}
                <p className="muted color-hint">Double-click a slider to reset it to 0.</p>
              </div>
            </div>

            <div className="panel color-section">
              <div className="panel-header">
                <Wand2 size={13} />
                Ultra Key
                <label className="color-key-enable">
                  <input
                    type="checkbox"
                    checked={hasKeyEffect}
                    disabled={hasKeyEffect || fxLoading}
                    onChange={enableKey}
                  />
                  Enabled
                </label>
              </div>
              <div className="panel-body color-section-body">
                {!hasKeyEffect && (
                  <p className="muted color-hint">
                    Enable Ultra Key to apply chroma keying to this clip with the defaults below.
                  </p>
                )}
                {hasKeyEffect && (
                  <p className="muted color-hint">
                    Ultra Key applied — Sangam has no remove-effect op yet; use Undo (Cmd/Ctrl+Z) to take it off.
                  </p>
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
                      disabled={!hasKeyEffect || fxLoading}
                      onChange={(e) => setKeyDraft((prev) => ({ ...prev, keyColor: e.target.value }))}
                      onBlur={commitKeyColor}
                    />
                  </span>
                </label>
                {KEY_SLIDERS.map((s) => (
                  <ParamSlider
                    key={s.key}
                    label={s.label}
                    min={0}
                    max={100}
                    step={1}
                    value={keyDraft[s.key]}
                    disabled={!hasKeyEffect || fxLoading}
                    onChange={(v) => handleKeyField(s.key, v)}
                    onCommit={commitKeyDraft}
                  />
                ))}
              </div>
            </div>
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
