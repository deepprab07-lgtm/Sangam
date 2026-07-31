/**
 * Motion workspace (Doc 04 §3 · Doc 01 §4.10 — the AE-class animation core):
 * the keyframe editor for the selected clip's `transform` effect.
 *
 *   LEFT    the program monitor (the same <Viewer/> the Edit workspace uses),
 *           so the frame at the playhead is right next to the numbers being
 *           keyed — and its transport is how you move the playhead in here.
 *   RIGHT   a Transform property list: Position X/Y · Scale · Rotation ·
 *           Opacity. Every row shows the value AT THE PLAYHEAD (evaluated off
 *           the curve when animated, the static param otherwise), an
 *           After-Effects-style stopwatch that turns animation on/off, and a
 *           one-click "keyframe at playhead".
 *   BOTTOM  one keyframe lane per animated property, spanning the clip's
 *           duration: diamonds you can select, drag to retime, ease and
 *           delete, with the red playhead line drawn through them.
 *
 * All times sent to the engine are CLIP-RELATIVE seconds (playhead minus the
 * clip's start) — that is the document's contract, so animation survives
 * moves, ripples and trims (formats/src/animate.ts).
 *
 * Persistence follows the Color workspace exactly: the summary carries the
 * animations but not effect params, so the transform effect's id and static
 * values are read out of project.sangam through useClipEffects, and every
 * mutation goes out as apply_edits + the store's refresh.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { AlertTriangle, Diamond, Plus, Timer, Trash2, Wand2 } from 'lucide-react';
import type { TimelineSummary } from '@sangam/engine';
import { invoke } from '../api.ts';
import { useProject } from '../store.tsx';
import { describeError, describeIssues } from '../hooks/errors.ts';
import {
  useClipEffects,
  DEFAULT_TRANSFORM,
  type TransformParams,
} from '../hooks/useClipEffects.ts';
import {
  keyframeValueAt,
  upsertKeyframe,
  KEYFRAME_EPSILON,
  type SummaryKeyframe,
} from '../hooks/keyframeValue.ts';
import { Viewer } from './Viewer.tsx';
import type { WireEditOp } from '../../shared/commands.ts';
import './motion.css';

type SummaryAnimation = TimelineSummary['animations'][number];
type TransformParam = keyof TransformParams;

interface Row {
  param: TransformParam;
  label: string;
  unit: string;
  step: number;
}

/** The five params engine/src/render/effects.ts' `transform` understands. */
const ROWS: Row[] = [
  { param: 'x', label: 'Position X', unit: 'px', step: 1 },
  { param: 'y', label: 'Position Y', unit: 'px', step: 1 },
  { param: 'scale', label: 'Scale', unit: '%', step: 1 },
  { param: 'rotation', label: 'Rotation', unit: '°', step: 1 },
  { param: 'opacity', label: 'Opacity', unit: '%', step: 1 },
];

/** Only the eases a user picks by hand; 'bezier' needs the graph editor (2.0). */
const EASES = ['hold', 'linear', 'ease_in', 'ease_out', 'ease_in_out'] as const;

const EASE_LABELS: Record<string, string> = {
  hold: 'Hold',
  linear: 'Linear',
  ease_in: 'Ease In',
  ease_out: 'Ease Out',
  ease_in_out: 'Ease In/Out',
  bezier: 'Bezier',
};

const round3 = (n: number): number => Math.round(n * 1000) / 1000;

const fmt = (n: number): string =>
  Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100);

/** Which keyframe the lane strip has selected, addressed by TIME (not index —
 *  retiming and inserting both reorder the array). */
interface KeyframeSelection {
  param: TransformParam;
  atSeconds: number;
}

interface DragState {
  param: TransformParam;
  /** The keyframe's committed time, so a cancelled drag can snap back. */
  fromSeconds: number;
  atSeconds: number;
  startClientX: number;
  pxPerSecond: number;
}

export function MotionWorkspace() {
  const { summary, selectedClipId, playhead, mutate } = useProject();
  const [issue, setIssue] = useState<string | null>(null);
  const [selection, setSelection] = useState<KeyframeSelection | null>(null);
  const [drag, setDrag] = useState<DragState | null>(null);
  const dragRef = useRef<DragState | null>(null);

  /* ---------------- the clip under the panel ---------------- */

  const clip = useMemo(() => {
    if (summary === null || selectedClipId === null) return null;
    for (const track of summary.tracks) {
      if (track.kind !== 'video') continue;
      const found = track.clips.find((c) => c.id === selectedClipId);
      if (found) return found;
    }
    return null;
  }, [summary, selectedClipId]);

  const clipId = clip?.id ?? null;
  const fx = useClipEffects(clipId);
  const effectId = fx.transform.effectId;
  const params: TransformParams = fx.transform.params;

  /** Clip-relative playhead, clamped into the clip (keyframes outside it can
   *  never be reached by the renderer, so writing one would be a lie). */
  const tInClip = clip === null ? 0 : round3(Math.min(Math.max(playhead - clip.startSeconds, 0), clip.durationSeconds));
  const playheadOutside =
    clip !== null && (playhead < clip.startSeconds - 1e-6 || playhead > clip.startSeconds + clip.durationSeconds + 1e-6);

  /** Animations on THIS clip's transform effect, by param. */
  const animByParam = useMemo(() => {
    const map = new Map<string, SummaryAnimation>();
    if (summary === null || effectId === null) return map;
    for (const anim of summary.animations) {
      if (anim.effect === effectId) map.set(anim.param, anim);
    }
    return map;
  }, [summary, effectId]);

  const valueAt = useCallback(
    (param: TransformParam): number => {
      const anim = animByParam.get(param);
      if (anim && anim.keyframes.length > 0) return keyframeValueAt(anim.keyframes, tInClip);
      return params[param] ?? DEFAULT_TRANSFORM[param];
    },
    [animByParam, params, tInClip],
  );

  /* ---------------- command plumbing ---------------- */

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

  /**
   * set_animation replaces the WHOLE curve for one (effect, param) — an empty
   * list removes the animation, which is also what deleting the last keyframe
   * means.
   */
  const writeCurve = useCallback(
    async (
      fxId: string,
      param: TransformParam,
      keyframes: readonly SummaryKeyframe[],
      description: string,
    ): Promise<boolean> =>
      applyOps(
        [
          {
            op: 'set_animation',
            effect: fxId,
            param,
            keyframes: keyframes.map((k) => ({
              t: round3(k.atSeconds),
              value: k.value,
              ease: k.ease,
            })),
          },
        ],
        description,
      ),
    [applyOps],
  );

  /* ---------------- property actions ---------------- */

  /** Stopwatch ON: create the transform effect if needed, key the current value. */
  const startAnimating = useCallback(
    async (row: Row): Promise<void> => {
      const fxId = await fx.transform.ensure();
      if (fxId === null) {
        setIssue('Could not add a Transform effect to this clip.');
        return;
      }
      const ok = await writeCurve(
        fxId,
        row.param,
        [{ atSeconds: tInClip, value: valueAt(row.param), ease: 'linear' }],
        `animate ${row.label}`,
      );
      if (ok) setSelection({ param: row.param, atSeconds: tInClip });
    },
    [fx.transform, writeCurve, tInClip, valueAt],
  );

  const toggleStopwatch = useCallback(
    async (row: Row): Promise<void> => {
      const anim = animByParam.get(row.param);
      if (anim === undefined) {
        await startAnimating(row);
        return;
      }
      // OFF — an empty keyframe list is how the engine removes an animation.
      await writeCurve(anim.effect, row.param, [], `stop animating ${row.label}`);
      setSelection((s) => (s?.param === row.param ? null : s));
    },
    [animByParam, startAnimating, writeCurve],
  );

  const addKeyframe = useCallback(
    async (row: Row): Promise<void> => {
      const anim = animByParam.get(row.param);
      if (anim === undefined) {
        await startAnimating(row);
        return;
      }
      const next = upsertKeyframe(anim.keyframes, tInClip, valueAt(row.param));
      const ok = await writeCurve(anim.effect, row.param, next, `keyframe ${row.label}`);
      if (ok) setSelection({ param: row.param, atSeconds: tInClip });
    },
    [animByParam, startAnimating, writeCurve, tInClip, valueAt],
  );

  /**
   * Editing a number: animated → add/replace the keyframe at the playhead
   * (the rest of the curve is preserved); not animated → it is a plain static
   * param write on the transform effect.
   */
  const commitValue = useCallback(
    async (row: Row, next: number): Promise<void> => {
      if (clipId === null || !Number.isFinite(next)) return;
      const anim = animByParam.get(row.param);
      if (anim !== undefined) {
        const curve = upsertKeyframe(anim.keyframes, tInClip, next);
        const ok = await writeCurve(anim.effect, row.param, curve, `set ${row.label}`);
        if (ok) setSelection({ param: row.param, atSeconds: tInClip });
        return;
      }
      setIssue(null);
      await fx.transform.commit({ ...params, [row.param]: next });
    },
    [clipId, animByParam, tInClip, writeCurve, fx.transform, params],
  );

  /* ---------------- keyframe actions ---------------- */

  const deleteKeyframe = useCallback(
    async (param: TransformParam, atSeconds: number): Promise<void> => {
      const anim = animByParam.get(param);
      if (anim === undefined) return;
      const next = anim.keyframes.filter((k) => Math.abs(k.atSeconds - atSeconds) >= KEYFRAME_EPSILON);
      if (next.length === anim.keyframes.length) return;
      await writeCurve(
        anim.effect,
        param,
        next,
        next.length === 0 ? 'remove animation' : 'delete keyframe',
      );
      setSelection(null);
    },
    [animByParam, writeCurve],
  );

  const setKeyframeEase = useCallback(
    async (param: TransformParam, atSeconds: number, ease: string): Promise<void> => {
      const anim = animByParam.get(param);
      if (anim === undefined) return;
      const next = anim.keyframes.map((k) =>
        Math.abs(k.atSeconds - atSeconds) < KEYFRAME_EPSILON ? { ...k, ease } : k,
      );
      await writeCurve(anim.effect, param, next, `set keyframe easing to ${ease}`);
    },
    [animByParam, writeCurve],
  );

  /** Delete/Backspace removes the selected diamond (never while typing). */
  useEffect(() => {
    if (selection === null) return;
    const onKey = (e: KeyboardEvent): void => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      if (e.key !== 'Delete' && e.key !== 'Backspace') return;
      e.preventDefault();
      void deleteKeyframe(selection.param, selection.atSeconds);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selection, deleteKeyframe]);

  /* ---------------- retime drag ---------------- */

  const commitDrag = useCallback(
    async (state: DragState): Promise<void> => {
      const anim = animByParam.get(state.param);
      setDrag(null);
      dragRef.current = null;
      if (anim === undefined) return;
      if (Math.abs(state.atSeconds - state.fromSeconds) < KEYFRAME_EPSILON) return;
      const collides = anim.keyframes.some(
        (k) =>
          Math.abs(k.atSeconds - state.fromSeconds) >= KEYFRAME_EPSILON &&
          Math.abs(k.atSeconds - state.atSeconds) < KEYFRAME_EPSILON,
      );
      if (collides) {
        setIssue('Another keyframe already sits at that time — two keys cannot share one instant.');
        return;
      }
      const next = anim.keyframes
        .map((k) =>
          Math.abs(k.atSeconds - state.fromSeconds) < KEYFRAME_EPSILON
            ? { ...k, atSeconds: round3(state.atSeconds) }
            : k,
        )
        .sort((a, b) => a.atSeconds - b.atSeconds);
      const ok = await writeCurve(anim.effect, state.param, next, 'retime keyframe');
      if (ok) setSelection({ param: state.param, atSeconds: round3(state.atSeconds) });
    },
    [animByParam, writeCurve],
  );

  useEffect(() => {
    if (drag === null) return;
    const onMove = (e: MouseEvent): void => {
      const state = dragRef.current;
      if (state === null || clip === null) return;
      const delta = (e.clientX - state.startClientX) / Math.max(1, state.pxPerSecond);
      const at = Math.min(Math.max(state.fromSeconds + delta, 0), clip.durationSeconds);
      const next = { ...state, atSeconds: round3(at) };
      dragRef.current = next;
      setDrag(next);
    };
    const onUp = (): void => {
      const state = dragRef.current;
      if (state !== null) void commitDrag(state);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [drag !== null, clip, commitDrag]); // eslint-disable-line react-hooks/exhaustive-deps

  const startDrag = (
    e: ReactMouseEvent<HTMLButtonElement>,
    param: TransformParam,
    atSeconds: number,
  ): void => {
    if (e.button !== 0 || clip === null) return;
    const lane = e.currentTarget.parentElement;
    const width = lane?.getBoundingClientRect().width ?? 0;
    if (width <= 0 || clip.durationSeconds <= 0) return;
    const state: DragState = {
      param,
      fromSeconds: atSeconds,
      atSeconds,
      startClientX: e.clientX,
      pxPerSecond: width / clip.durationSeconds,
    };
    dragRef.current = state;
    setDrag(state);
  };

  /* ---------------- render ---------------- */

  if (summary === null) {
    return (
      <div className="workspace-grid" style={{ gridTemplateColumns: '1fr' }}>
        <div className="panel">
          <div className="empty-state">
            <Wand2 size={20} />
            <span>No project open.</span>
          </div>
        </div>
      </div>
    );
  }

  const animatedRows = ROWS.filter((r) => animByParam.has(r.param));
  const duration = clip?.durationSeconds ?? 0;
  const pct = (seconds: number): number => (duration > 0 ? (seconds / duration) * 100 : 0);
  const playheadPct = clip !== null && !playheadOutside ? pct(tInClip) : null;

  const selectedAnim = selection !== null ? animByParam.get(selection.param) : undefined;
  const selectedKeyframe =
    selectedAnim?.keyframes.find((k) => Math.abs(k.atSeconds - (selection?.atSeconds ?? -1)) < KEYFRAME_EPSILON) ??
    null;

  return (
    <div className="workspace-grid motion-ws">
      <div className="panel motion-viewer">
        <Viewer />
      </div>

      <div className="panel motion-props">
        <div className="panel-header">
          Effect Controls
          {clip !== null && (
            <span className="timecode" style={{ marginLeft: 'auto' }}>
              {tInClip.toFixed(2)}s in clip
            </span>
          )}
        </div>
        <div className="panel-body motion-props-body">
          {clip === null ? (
            <div className="empty-state">
              <Wand2 size={18} />
              <span>Select a clip in the Edit timeline to animate it.</span>
              {selectedClipId !== null && (
                <span className="muted motion-hint">
                  The selected clip isn't on a video track — Transform animates picture, not audio.
                </span>
              )}
            </div>
          ) : (
            <>
              <div className="motion-section-title">
                <Wand2 size={13} />
                <span>Transform</span>
              </div>
              {!fx.transform.hasEffect && (
                <p className="muted motion-hint">
                  No Transform effect on this clip yet — a stopwatch or a value edit adds one.
                </p>
              )}
              {playheadOutside && (
                <p className="muted motion-hint">
                  The playhead is outside this clip; keyframes land at{' '}
                  <span className="timecode">{tInClip.toFixed(2)}s</span>, the nearest point inside it.
                </p>
              )}
              {ROWS.map((row) => (
                <PropertyRow
                  key={row.param}
                  row={row}
                  value={valueAt(row.param)}
                  animated={animByParam.has(row.param)}
                  busy={fx.loading}
                  onCommit={(next) => void commitValue(row, next)}
                  onToggleStopwatch={() => void toggleStopwatch(row)}
                  onAddKeyframe={() => void addKeyframe(row)}
                />
              ))}
              <p className="muted motion-hint">
                Values are read at the playhead. Keyframe times are relative to the clip's start, so animation
                travels with the clip.
              </p>
            </>
          )}
          {(issue !== null || fx.error !== null) && (
            <div className="motion-issue" role="status">
              <AlertTriangle size={13} />
              <span>{issue ?? fx.error}</span>
            </div>
          )}
        </div>
      </div>

      <div className="panel motion-lanes">
        <div className="panel-header">
          Keyframes
          {selectedKeyframe !== null && selection !== null && (
            <span className="motion-kf-inspector">
              <span className="muted">{ROWS.find((r) => r.param === selection.param)?.label}</span>
              <span className="timecode">{selection.atSeconds.toFixed(2)}s</span>
              <select
                aria-label="Keyframe easing"
                value={selectedKeyframe.ease}
                onChange={(e) => void setKeyframeEase(selection.param, selection.atSeconds, e.target.value)}
              >
                {(EASES as readonly string[]).includes(selectedKeyframe.ease) ? null : (
                  <option value={selectedKeyframe.ease}>
                    {EASE_LABELS[selectedKeyframe.ease] ?? selectedKeyframe.ease}
                  </option>
                )}
                {EASES.map((e) => (
                  <option key={e} value={e}>
                    {EASE_LABELS[e]}
                  </option>
                ))}
              </select>
              <button
                className="ghost"
                aria-label="Delete keyframe"
                title="Delete the selected keyframe (Delete)"
                onClick={() => void deleteKeyframe(selection.param, selection.atSeconds)}
              >
                <Trash2 size={13} />
              </button>
            </span>
          )}
        </div>
        <div className="panel-body motion-lane-list">
          {clip === null ? (
            <p className="muted motion-hint">No clip selected.</p>
          ) : animatedRows.length === 0 ? (
            <p className="muted motion-hint">
              Nothing animated on this clip yet — click a stopwatch to key a property.
            </p>
          ) : (
            animatedRows.map((row) => {
              const anim = animByParam.get(row.param)!;
              return (
                <div className="motion-lane-row" key={row.param}>
                  <span className="motion-lane-label">{row.label}</span>
                  <div className="motion-lane" role="group" aria-label={`${row.label} keyframes`}>
                    {playheadPct !== null && (
                      <span className="motion-lane-playhead" style={{ left: `${playheadPct}%` }} />
                    )}
                    {anim.keyframes.map((k) => {
                      const dragging =
                        drag !== null &&
                        drag.param === row.param &&
                        Math.abs(drag.fromSeconds - k.atSeconds) < KEYFRAME_EPSILON;
                      const at = dragging ? drag.atSeconds : k.atSeconds;
                      const isSelected =
                        selection !== null &&
                        selection.param === row.param &&
                        Math.abs(selection.atSeconds - k.atSeconds) < KEYFRAME_EPSILON;
                      return (
                        <button
                          key={`${k.atSeconds}`}
                          className={`motion-kf ${isSelected ? 'selected' : ''} ${k.ease === 'hold' ? 'hold' : ''}`}
                          style={{ left: `${pct(at)}%` }}
                          aria-label={`${row.label} keyframe at ${k.atSeconds.toFixed(2)}s`}
                          aria-pressed={isSelected}
                          title={`${fmt(k.value)}${row.unit} · ${EASE_LABELS[k.ease] ?? k.ease} — drag to retime`}
                          onMouseDown={(e) => startDrag(e, row.param, k.atSeconds)}
                          onClick={() => setSelection({ param: row.param, atSeconds: k.atSeconds })}
                        />
                      );
                    })}
                  </div>
                  <span className="timecode motion-lane-dur">{duration.toFixed(1)}s</span>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* One property row                                                    */
/* ------------------------------------------------------------------ */

function PropertyRow({
  row,
  value,
  animated,
  busy,
  onCommit,
  onToggleStopwatch,
  onAddKeyframe,
}: {
  row: Row;
  value: number;
  animated: boolean;
  busy: boolean;
  onCommit: (next: number) => void;
  onToggleStopwatch: () => void;
  onAddKeyframe: () => void;
}) {
  const [text, setText] = useState(fmt(value));
  const [editing, setEditing] = useState(false);

  // Follow the document (and the playhead) whenever the field isn't being
  // typed into — never yank a half-typed number out from under the user.
  useEffect(() => {
    if (!editing) setText(fmt(value));
  }, [value, editing]);

  const commit = (): void => {
    const next = Number(text);
    if (!Number.isFinite(next)) {
      setText(fmt(value));
      return;
    }
    if (Math.abs(next - value) < 1e-9) return;
    onCommit(next);
  };

  return (
    <div className={`motion-row ${animated ? 'animated' : ''}`}>
      <button
        className={`motion-stopwatch ${animated ? 'on' : ''}`}
        aria-label={`Animate ${row.label}`}
        aria-pressed={animated}
        title={animated ? `Stop animating ${row.label} (removes its keyframes)` : `Animate ${row.label}`}
        disabled={busy}
        onClick={onToggleStopwatch}
      >
        <Timer size={13} />
      </button>
      <span className="motion-row-label">{row.label}</span>
      <input
        className="motion-row-input timecode"
        type="number"
        step={row.step}
        aria-label={row.label}
        value={text}
        disabled={busy}
        onFocus={() => setEditing(true)}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => {
          setEditing(false);
          commit();
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            setEditing(false);
            commit();
            e.currentTarget.blur();
          }
        }}
      />
      <span className="muted motion-row-unit">{row.unit}</span>
      <button
        className="ghost motion-row-add"
        aria-label={`Add ${row.label} keyframe at playhead`}
        title={`Add a ${row.label} keyframe at the playhead`}
        disabled={busy}
        onClick={onAddKeyframe}
      >
        {animated ? <Diamond size={12} /> : <Plus size={12} />}
      </button>
    </div>
  );
}
