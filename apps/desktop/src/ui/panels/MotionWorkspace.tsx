/**
 * Motion workspace (Doc 04 §3 · Doc 01 §4.10 — the AE-class capability set):
 * the keyframe editor for the selected clip.
 *
 *   TOP     a Layers bar — add a text layer or a shape layer at the playhead,
 *           each on its own new video track (Premiere's own habit for titles) —
 *           and, directly under it, the Templates section: a `.sgt` design is
 *           the MULTI-layer version of those buttons (TemplatesPanel.tsx has
 *           the full argument for the placement).
 *   LEFT    the program monitor (the same <Viewer/> the Edit workspace uses),
 *           so the frame at the playhead is right next to the numbers being
 *           keyed — and its transport is how you move the playhead in here.
 *   RIGHT   property sections for whatever the clip actually carries:
 *           Transform always · Shape when it is a shape layer · Text plus one
 *           section per TEXT ANIMATOR when it is a text layer. Every numeric
 *           row shows the value AT THE PLAYHEAD (evaluated off the curve when
 *           animated, the static param otherwise), an After-Effects-style
 *           stopwatch, and a one-click "keyframe at playhead".
 *   BOTTOM  one keyframe lane per animated property, spanning the clip's
 *           duration: diamonds you can select, drag to retime, ease and
 *           delete, with the red playhead line drawn through them.
 *
 * All times sent to the engine are CLIP-RELATIVE seconds (playhead minus the
 * clip's start) — that is the document's contract, so animation survives
 * moves, ripples and trims (formats/src/animate.ts).
 *
 * Persistence follows the Color workspace exactly: the summary carries the
 * animations but not effect params, so effect ids and static values are read
 * out of project.sangam through useClipEffects, and every mutation goes out as
 * apply_edits (or the additive set_effect_params command) plus the store's
 * refresh.
 *
 * NOTE: the browser may only take TYPES from '@sangam/formats' — its runtime
 * module chain imports node:crypto. Enum lists the panel needs are spelled out
 * here and covered by a test that keeps them in step with the engine.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { AlertTriangle, Diamond, Plus, Shapes, Sliders, Square, Timer, Trash2, Type, Wand2 } from 'lucide-react';
import type { TimelineSummary } from '@sangam/engine';
import { invoke } from '../api.ts';
import { useProject } from '../store.tsx';
import { describeError, describeIssues } from '../hooks/errors.ts';
import {
  useClipEffects,
  controlName,
  CONTROL_TYPES,
  DEFAULT_TRANSFORM,
  type DocEffect,
  type TransformParams,
} from '../hooks/useClipEffects.ts';
import {
  keyframeValueAt,
  upsertKeyframe,
  KEYFRAME_EPSILON,
  type SummaryKeyframe,
} from '../hooks/keyframeValue.ts';
import { TemplatesPanel } from './TemplatesPanel.tsx';
import { Viewer } from './Viewer.tsx';
import type { WireEditOp } from '../../shared/commands.ts';
import { translate, useT, type StringKey, type Translator } from '../i18n.ts';
import './motion.css';

type SummaryAnimation = TimelineSummary['animations'][number];

/** Mirrors formats/src/types.ts SHAPE_KINDS. */
export const SHAPE_KIND_OPTIONS = ['rectangle', 'ellipse', 'polygon', 'star'] as const;
/** Mirrors formats/src/textanim.ts RANGE_SHAPES / RANGE_UNITS. */
export const RANGE_SHAPE_OPTIONS = ['square', 'ramp_up', 'ramp_down', 'triangle', 'smooth'] as const;
export const RANGE_UNIT_OPTIONS = ['characters', 'percent'] as const;

/**
 * One editable property. `slot` rows are owned by useClipEffects' managed
 * slot table (Transform is created on demand when a stopwatch is armed);
 * `effect` rows address an effect that already exists on the clip, which is
 * every shape/text/animator param — those effects are minted complete by
 * add_shape_clip / add_text_clip / add_text_animator.
 */
interface Row {
  /** Unique per (effect, param) so lanes and selection never collide. */
  key: string;
  param: string;
  /** Display name. Op DESCRIPTIONS use the English one (they land in the
   *  document's history, which agents read), the UI uses `t(labelKey)`. */
  labelKey: StringKey;
  unit: string;
  step: number;
  /** Present for rows whose effect already exists. */
  effectId: string | null;
  /** Set for the Transform section, which may still need creating. */
  slot?: 'transform';
  /** Non-numeric rows are edited but never keyframed. */
  choices?: readonly string[];
}

interface Section {
  /** Stable React key and the discriminator behaviour switches on — never
   *  the rendered title, which changes with the UI language. */
  id: string;
  kind: 'transform' | 'shape' | 'text' | 'animator';
  /** 1-based, animator sections only. */
  index?: number;
  /** The text layer's own words: data, not a translatable string. */
  content?: string;
  rows: Row[];
}

/** The English label, for an op description the history keeps. */
const enLabel = (row: Row): string => translate('en', row.labelKey);

function sectionTitle(t: Translator, section: Section): string {
  if (section.kind === 'animator') return t('motion.section.animator', { n: section.index ?? 1 });
  if (section.kind === 'shape') return t('motion.section.shape');
  if (section.kind === 'text') return t('motion.section.text');
  return t('motion.section.transform');
}

function sectionNote(t: Translator, section: Section): string | undefined {
  if (section.kind === 'shape') return t('motion.shape.note');
  if (section.kind === 'animator') return t('motion.animator.note');
  if (section.kind === 'text' && section.content !== undefined) return `\u201c${section.content}\u201d`;
  return undefined;
}

/** Fixed choice values, which are enum members in the format, not free text. */
const CHOICE_LABELS: Record<string, StringKey> = {
  rectangle: 'motion.shape.rectangle',
  ellipse: 'motion.shape.ellipse',
  polygon: 'motion.shape.polygon',
  star: 'motion.shape.star',
  characters: 'motion.units.characters',
  percent: 'motion.units.percent',
  square: 'motion.rangeShape.square',
  ramp_up: 'motion.rangeShape.rampUp',
  ramp_down: 'motion.rangeShape.rampDown',
  triangle: 'motion.rangeShape.triangle',
  smooth: 'motion.rangeShape.smooth',
};

function choiceLabel(t: Translator, choice: string): string {
  const key = CHOICE_LABELS[choice];
  return key === undefined ? choice.replace(/_/g, ' ') : t(key);
}

/** The params engine/src/render/effects.ts' `transform` understands. */
const TRANSFORM_ROWS: Array<{
  param: keyof TransformParams;
  labelKey: StringKey;
  unit: string;
  step: number;
}> = [
  // Anchor first, because it changes what every row below it MEANS: position
  // moves the anchor, and scale and rotation are measured from it.
  { param: 'anchorX', labelKey: 'motion.prop.anchorX', unit: '', step: 0.05 },
  { param: 'anchorY', labelKey: 'motion.prop.anchorY', unit: '', step: 0.05 },
  { param: 'x', labelKey: 'motion.prop.x', unit: 'px', step: 1 },
  { param: 'y', labelKey: 'motion.prop.y', unit: 'px', step: 1 },
  { param: 'scale', labelKey: 'motion.prop.scale', unit: '%', step: 1 },
  // Per-axis multipliers ON scale, so all three stay live at once.
  { param: 'scaleX', labelKey: 'motion.prop.scaleX', unit: '%', step: 1 },
  { param: 'scaleY', labelKey: 'motion.prop.scaleY', unit: '%', step: 1 },
  { param: 'rotation', labelKey: 'motion.prop.rotation', unit: '°', step: 1 },
  { param: 'opacity', labelKey: 'motion.prop.opacity', unit: '%', step: 1 },
];

/** `shape.basic`, in the order a shape is usually dialled in. */
const SHAPE_ROWS: Array<{
  param: string;
  labelKey: StringKey;
  unit: string;
  step: number;
  choices?: readonly string[];
}> = [
  { param: 'shape', labelKey: 'motion.prop.kind', unit: '', step: 1, choices: SHAPE_KIND_OPTIONS },
  { param: 'width', labelKey: 'motion.prop.width', unit: 'px', step: 1 },
  { param: 'height', labelKey: 'motion.prop.height', unit: 'px', step: 1 },
  { param: 'x', labelKey: 'motion.prop.x', unit: 'px', step: 1 },
  { param: 'y', labelKey: 'motion.prop.y', unit: 'px', step: 1 },
  { param: 'rotation', labelKey: 'motion.prop.rotation', unit: '°', step: 1 },
  { param: 'opacity', labelKey: 'motion.prop.opacity', unit: '%', step: 1 },
  { param: 'fillOpacity', labelKey: 'motion.prop.fillOpacity', unit: '%', step: 1 },
  { param: 'strokeWidth', labelKey: 'motion.prop.strokeWidth', unit: 'px', step: 1 },
  { param: 'radiusTopLeft', labelKey: 'motion.prop.radiusTL', unit: 'px', step: 1 },
  { param: 'radiusTopRight', labelKey: 'motion.prop.radiusTR', unit: 'px', step: 1 },
  { param: 'radiusBottomRight', labelKey: 'motion.prop.radiusBR', unit: 'px', step: 1 },
  { param: 'radiusBottomLeft', labelKey: 'motion.prop.radiusBL', unit: 'px', step: 1 },
  { param: 'points', labelKey: 'motion.prop.points', unit: '', step: 1 },
  { param: 'innerRadius', labelKey: 'motion.prop.innerRadius', unit: '%', step: 1 },
];

/** `text.basic` — the layer's own values, before any animator. */
const TEXT_ROWS: Array<{ param: string; labelKey: StringKey; unit: string; step: number }> = [
  { param: 'fontSize', labelKey: 'motion.prop.fontSize', unit: 'px', step: 1 },
  { param: 'x', labelKey: 'motion.prop.x', unit: 'px', step: 1 },
  { param: 'y', labelKey: 'motion.prop.y', unit: 'px', step: 1 },
  { param: 'opacity', labelKey: 'motion.prop.opacity', unit: '%', step: 1 },
  { param: 'borderWidth', labelKey: 'motion.prop.border', unit: 'px', step: 1 },
];

/**
 * `text.animator` — the range selector first (its numbers are what get
 * keyframed to make kinetic type), then the property deltas the selector
 * scales per character.
 */
const ANIMATOR_ROWS: Array<{
  param: string;
  labelKey: StringKey;
  unit: string;
  step: number;
  choices?: readonly string[];
}> = [
  { param: 'selectorStart', labelKey: 'motion.prop.rangeStart', unit: '', step: 1 },
  { param: 'selectorEnd', labelKey: 'motion.prop.rangeEnd', unit: '', step: 1 },
  { param: 'selectorOffset', labelKey: 'motion.prop.offset', unit: '', step: 1 },
  { param: 'selectorUnits', labelKey: 'motion.prop.rangeUnits', unit: '', step: 1, choices: RANGE_UNIT_OPTIONS },
  { param: 'selectorShape', labelKey: 'motion.prop.rangeShape', unit: '', step: 1, choices: RANGE_SHAPE_OPTIONS },
  { param: 'selectorEaseHigh', labelKey: 'motion.prop.easeHigh', unit: '%', step: 1 },
  { param: 'selectorEaseLow', labelKey: 'motion.prop.easeLow', unit: '%', step: 1 },
  { param: 'x', labelKey: 'motion.prop.x', unit: 'px', step: 1 },
  { param: 'y', labelKey: 'motion.prop.y', unit: 'px', step: 1 },
  { param: 'scale', labelKey: 'motion.prop.scale', unit: '%', step: 1 },
  { param: 'rotation', labelKey: 'motion.prop.rotation', unit: '°', step: 1 },
  { param: 'opacity', labelKey: 'motion.prop.opacity', unit: '%', step: 1 },
  { param: 'tracking', labelKey: 'motion.prop.tracking', unit: 'px', step: 1 },
];

/** Only the eases a user picks by hand; 'bezier' needs the graph editor (2.0). */
const EASES = ['hold', 'linear', 'ease_in', 'ease_out', 'ease_in_out'] as const;

const EASE_LABELS: Record<string, StringKey> = {
  hold: 'motion.ease.hold',
  linear: 'motion.ease.linear',
  ease_in: 'motion.ease.easeIn',
  ease_out: 'motion.ease.easeOut',
  ease_in_out: 'motion.ease.easeInOut',
  bezier: 'motion.ease.bezier',
};

function easeLabel(t: Translator, ease: string): string {
  const key = EASE_LABELS[ease];
  return key === undefined ? ease : t(key);
}

const round3 = (n: number): number => Math.round(n * 1000) / 1000;

const fmt = (n: number): string =>
  Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100);

/** Which keyframe the lane strip has selected, addressed by row key + TIME
 *  (not index — retiming and inserting both reorder the array). */
interface KeyframeSelection {
  rowKey: string;
  atSeconds: number;
}

interface DragState {
  rowKey: string;
  /** The keyframe's committed time, so a cancelled drag can snap back. */
  fromSeconds: number;
  atSeconds: number;
  startClientX: number;
  pxPerSecond: number;
}

export function MotionWorkspace() {
  const t = useT();
  const { summary, selectedClipId, setSelectedClipId, playhead, mutate } = useProject();
  const [issue, setIssue] = useState<string | null>(null);
  const [selection, setSelection] = useState<KeyframeSelection | null>(null);
  const [drag, setDrag] = useState<DragState | null>(null);
  const [newShape, setNewShape] = useState<string>('rectangle');
  const [busyLayer, setBusyLayer] = useState(false);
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
  const transformId = fx.transform.effectId;
  const params: TransformParams = fx.transform.params;

  /** Static params by effect id, for rows that address an existing effect. */
  const effectParams = useMemo(() => {
    const map = new Map<string, Record<string, number | string | boolean>>();
    for (const effect of fx.effects) map.set(effect.id, effect.params);
    return map;
  }, [fx.effects]);

  /**
   * (effect|param) → the control driving it. Read off the clip's own effects,
   * because a link is stored on the DRIVEN side — which is also why unlinking
   * needs nothing from the control.
   */
  const linkByKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const effect of fx.effects) {
      for (const link of effect.links ?? []) map.set(`${effect.id}|${link.param}`, link.effect);
    }
    return map;
  }, [fx.effects]);

  /** Clip-relative playhead, clamped into the clip (keyframes outside it can
   *  never be reached by the renderer, so writing one would be a lie). */
  const tInClip = clip === null ? 0 : round3(Math.min(Math.max(playhead - clip.startSeconds, 0), clip.durationSeconds));
  const playheadOutside =
    clip !== null && (playhead < clip.startSeconds - 1e-6 || playhead > clip.startSeconds + clip.durationSeconds + 1e-6);

  /* ---------------- sections ---------------- */

  const sections: Section[] = useMemo(() => {
    const out: Section[] = [];
    out.push({
      id: 'transform',
      kind: 'transform',
      rows: TRANSFORM_ROWS.map((r) => ({
        key: `${transformId ?? 'transform'}|${r.param}`,
        param: r.param,
        labelKey: r.labelKey,
        unit: r.unit,
        step: r.step,
        effectId: transformId,
        slot: 'transform' as const,
      })),
    });

    const shape = fx.effects.find((e) => e.type === 'shape.basic');
    if (shape) {
      out.push({
        id: `shape:${shape.id}`,
        kind: 'shape',
        rows: SHAPE_ROWS.map((r) => ({
          key: `${shape.id}|${r.param}`,
          param: r.param,
          labelKey: r.labelKey,
          unit: r.unit,
          step: r.step,
          effectId: shape.id,
          ...(r.choices !== undefined ? { choices: r.choices } : {}),
        })),
      });
    }

    const text = fx.effects.find((e) => e.type === 'text.basic');
    if (text) {
      const content = typeof text.params['text'] === 'string' ? String(text.params['text']) : '';
      out.push({
        id: `text:${text.id}`,
        kind: 'text',
        ...(content !== '' ? { content } : {}),
        rows: TEXT_ROWS.map((r) => ({
          key: `${text.id}|${r.param}`,
          param: r.param,
          labelKey: r.labelKey,
          unit: r.unit,
          step: r.step,
          effectId: text.id,
        })),
      });
      fx.effects
        .filter((e) => e.type === 'text.animator')
        .forEach((animator, i) => {
          out.push({
            id: `animator:${animator.id}`,
            kind: 'animator',
            index: i + 1,
            rows: ANIMATOR_ROWS.map((r) => ({
              key: `${animator.id}|${r.param}`,
              param: r.param,
              labelKey: r.labelKey,
              unit: r.unit,
              step: r.step,
              effectId: animator.id,
              ...(r.choices !== undefined ? { choices: r.choices } : {}),
            })),
          });
        });
    }
    return out;
  }, [fx.effects, transformId]);

  const rowsByKey = useMemo(() => {
    const map = new Map<string, Row>();
    for (const section of sections) for (const row of section.rows) map.set(row.key, row);
    return map;
  }, [sections]);

  /** Animations on THIS clip's effects, keyed the same way rows are. */
  const animByKey = useMemo(() => {
    const map = new Map<string, SummaryAnimation>();
    if (summary === null) return map;
    const mine = new Set<string>(fx.effects.map((e) => String(e.id)));
    if (transformId !== null) mine.add(transformId);
    for (const anim of summary.animations) {
      if (mine.has(anim.effect)) map.set(`${anim.effect}|${anim.param}`, anim);
    }
    return map;
  }, [summary, fx.effects, transformId]);

  const staticValue = useCallback(
    (row: Row): number => {
      if (row.slot === 'transform') {
        return params[row.param as keyof TransformParams] ?? DEFAULT_TRANSFORM[row.param as keyof TransformParams];
      }
      const value = row.effectId === null ? undefined : effectParams.get(row.effectId)?.[row.param];
      return typeof value === 'number' && Number.isFinite(value) ? value : 0;
    },
    [params, effectParams],
  );

  const valueAt = useCallback(
    (row: Row): number => {
      const anim = animByKey.get(row.key);
      if (anim && anim.keyframes.length > 0) return keyframeValueAt(anim.keyframes, tInClip);
      return staticValue(row);
    },
    [animByKey, staticValue, tInClip],
  );

  const choiceValue = useCallback(
    (row: Row): string => {
      const value = row.effectId === null ? undefined : effectParams.get(row.effectId)?.[row.param];
      return typeof value === 'string' ? value : (row.choices?.[0] ?? '');
    },
    [effectParams],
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
      param: string,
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

  /** Update one param of an effect that already exists, in place. */
  const writeParam = useCallback(
    async (effectId: string, param: string, value: number | string): Promise<void> => {
      const current = effectParams.get(effectId);
      if (current === undefined) return;
      setIssue(null);
      try {
        const res = await mutate(() =>
          invoke('set_effect_params', { effectId, params: { ...current, [param]: value } }),
        );
        if (!res.ok) setIssue(t('motion.err.param'));
      } catch (err) {
        setIssue(describeError(err));
      }
    },
    [effectParams, mutate, t],
  );

  /* ---------------- the rig ---------------- */

  /**
   * Wire (or unwire) one property to a control.
   *
   * Goes out as the same `set_param_link` op the MCP surface exposes — the
   * one-command-API rule. A Transform row may not have its effect yet, so it
   * is created first exactly as a stopwatch would.
   */
  const setLink = useCallback(
    async (row: Row, controlId: string | null): Promise<void> => {
      let effectId = row.effectId;
      if (effectId === null && row.slot === 'transform') effectId = await fx.transform.ensure();
      if (effectId === null) {
        setIssue(t('motion.err.effect'));
        return;
      }
      const ok = await applyOps(
        [{ op: 'set_param_link', effect: effectId, param: row.param, from: controlId }],
        controlId === null
          ? `unlink ${enLabel(row)}`
          : `drive ${enLabel(row)} from control ${controlId}`,
      );
      if (!ok) setIssue(t('motion.err.link'));
    },
    [applyOps, fx.transform, t],
  );

  /**
   * Write ONE param of a control — its name, or the value the rig turns on.
   *
   * `merge: true` rather than the whole params object, because a control may
   * live on a clip that is not the selected one, so this panel does not hold
   * its other params to send back. Sending a partial set without merge would
   * silently delete the control's label and slider bounds.
   */
  const writeControl = useCallback(
    async (controlId: string, param: string, value: number | string): Promise<void> => {
      const ok = await applyOps(
        [{ op: 'set_effect_params', effect: controlId, params: { [param]: value }, merge: true }],
        `set control ${param}`,
      );
      if (!ok) setIssue(t('motion.err.param'));
    },
    [applyOps, t],
  );

  /** A control goes on the SELECTED clip; it draws nothing, so it costs nothing. */
  const addControl = useCallback(
    async (type: (typeof CONTROL_TYPES)[number]): Promise<void> => {
      if (clipId === null) return;
      const params: Record<string, number | string | boolean> =
        type === 'control.color'
          ? { value: '#E5484D', label: '' }
          : type === 'control.checkbox'
            ? { value: 'off', label: '' }
            : type === 'control.point'
              ? { x: 0, y: 0, label: '' }
              : { value: 0, label: '', min: 0, max: 100 };
      await applyOps([{ op: 'add_effect', clip: clipId, type, params }], `add ${type}`);
    },
    [applyOps, clipId],
  );

  /* ---------------- layers ---------------- */

  /** A layer goes on its own new video track, like a Premiere title. */
  const addLayer = useCallback(
    async (op: WireEditOp, description: string): Promise<void> => {
      setBusyLayer(true);
      try {
        const trackRes = await mutate(() =>
          invoke('apply_edits', { ops: [{ op: 'add_track', kind: 'video' }], description: `${description} track` }),
        );
        const trackId = trackRes.ok ? trackRes.results?.[0]?.created[0] : undefined;
        if (trackId === undefined) {
          setIssue(t('motion.err.track'));
          return;
        }
        const res = await mutate(() =>
          invoke('apply_edits', {
            ops: [{ ...op, track: trackId, start: round3(Math.max(0, playhead)) }],
            description,
          }),
        );
        if (!res.ok) {
          setIssue(describeIssues(res.issues));
          return;
        }
        // Select the new clip so its properties are right there to edit.
        const created = res.results?.at(-1)?.created ?? [];
        const newClip = created.find((id) => id.startsWith('c_'));
        if (newClip !== undefined) setSelectedClipId(newClip);
      } catch (err) {
        setIssue(describeError(err));
      } finally {
        setBusyLayer(false);
      }
    },
    [mutate, playhead, setSelectedClipId, t],
  );

  const addAnimator = useCallback(async (): Promise<void> => {
    if (clipId === null) return;
    await applyOps([{ op: 'add_text_animator', clip: clipId }], 'add text animator');
  }, [applyOps, clipId]);

  const removeEffect = useCallback(
    async (effectId: string, description: string): Promise<void> => {
      await applyOps([{ op: 'remove_effect', effect: effectId }], description);
    },
    [applyOps],
  );

  /* ---------------- property actions ---------------- */

  /** Stopwatch ON: create the effect if needed, key the current value. */
  const startAnimating = useCallback(
    async (row: Row): Promise<void> => {
      let fxId = row.effectId;
      if (fxId === null && row.slot === 'transform') fxId = await fx.transform.ensure();
      if (fxId === null) {
        setIssue(t('motion.err.effect'));
        return;
      }
      const ok = await writeCurve(
        fxId,
        row.param,
        [{ atSeconds: tInClip, value: valueAt(row), ease: 'linear' }],
        `animate ${enLabel(row)}`,
      );
      if (ok) setSelection({ rowKey: `${fxId}|${row.param}`, atSeconds: tInClip });
    },
    [fx.transform, writeCurve, tInClip, valueAt, t],
  );

  const toggleStopwatch = useCallback(
    async (row: Row): Promise<void> => {
      const anim = animByKey.get(row.key);
      if (anim === undefined) {
        await startAnimating(row);
        return;
      }
      // OFF — an empty keyframe list is how the engine removes an animation.
      await writeCurve(anim.effect, row.param, [], `stop animating ${enLabel(row)}`);
      setSelection((s) => (s?.rowKey === row.key ? null : s));
    },
    [animByKey, startAnimating, writeCurve],
  );

  const addKeyframe = useCallback(
    async (row: Row): Promise<void> => {
      const anim = animByKey.get(row.key);
      if (anim === undefined) {
        await startAnimating(row);
        return;
      }
      const next = upsertKeyframe(anim.keyframes, tInClip, valueAt(row));
      const ok = await writeCurve(anim.effect, row.param, next, `keyframe ${enLabel(row)}`);
      if (ok) setSelection({ rowKey: row.key, atSeconds: tInClip });
    },
    [animByKey, startAnimating, writeCurve, tInClip, valueAt],
  );

  /**
   * Editing a number: animated → add/replace the keyframe at the playhead
   * (the rest of the curve is preserved); not animated → it is a plain static
   * param write on the effect.
   */
  const commitValue = useCallback(
    async (row: Row, next: number): Promise<void> => {
      if (clipId === null || !Number.isFinite(next)) return;
      const anim = animByKey.get(row.key);
      if (anim !== undefined) {
        const curve = upsertKeyframe(anim.keyframes, tInClip, next);
        const ok = await writeCurve(anim.effect, row.param, curve, `set ${enLabel(row)}`);
        if (ok) setSelection({ rowKey: row.key, atSeconds: tInClip });
        return;
      }
      setIssue(null);
      if (row.slot === 'transform') {
        await fx.transform.commit({ ...params, [row.param]: next });
        return;
      }
      if (row.effectId !== null) await writeParam(row.effectId, row.param, next);
    },
    [clipId, animByKey, tInClip, writeCurve, fx.transform, params, writeParam],
  );

  /* ---------------- keyframe actions ---------------- */

  const deleteKeyframe = useCallback(
    async (rowKey: string, atSeconds: number): Promise<void> => {
      const anim = animByKey.get(rowKey);
      if (anim === undefined) return;
      const next = anim.keyframes.filter((k) => Math.abs(k.atSeconds - atSeconds) >= KEYFRAME_EPSILON);
      if (next.length === anim.keyframes.length) return;
      await writeCurve(
        anim.effect,
        anim.param,
        next,
        next.length === 0 ? 'remove animation' : 'delete keyframe',
      );
      setSelection(null);
    },
    [animByKey, writeCurve],
  );

  const setKeyframeEase = useCallback(
    async (rowKey: string, atSeconds: number, ease: string): Promise<void> => {
      const anim = animByKey.get(rowKey);
      if (anim === undefined) return;
      const next = anim.keyframes.map((k) =>
        Math.abs(k.atSeconds - atSeconds) < KEYFRAME_EPSILON ? { ...k, ease } : k,
      );
      await writeCurve(anim.effect, anim.param, next, `set keyframe easing to ${ease}`);
    },
    [animByKey, writeCurve],
  );

  /** Delete/Backspace removes the selected diamond (never while typing). */
  useEffect(() => {
    if (selection === null) return;
    const onKey = (e: KeyboardEvent): void => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      if (e.key !== 'Delete' && e.key !== 'Backspace') return;
      e.preventDefault();
      void deleteKeyframe(selection.rowKey, selection.atSeconds);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selection, deleteKeyframe]);

  /* ---------------- retime drag ---------------- */

  const commitDrag = useCallback(
    async (state: DragState): Promise<void> => {
      const anim = animByKey.get(state.rowKey);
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
        setIssue(t('motion.err.collide'));
        return;
      }
      const next = anim.keyframes
        .map((k) =>
          Math.abs(k.atSeconds - state.fromSeconds) < KEYFRAME_EPSILON
            ? { ...k, atSeconds: round3(state.atSeconds) }
            : k,
        )
        .sort((a, b) => a.atSeconds - b.atSeconds);
      const ok = await writeCurve(anim.effect, anim.param, next, 'retime keyframe');
      if (ok) setSelection({ rowKey: state.rowKey, atSeconds: round3(state.atSeconds) });
    },
    [animByKey, writeCurve, t],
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
    rowKey: string,
    atSeconds: number,
  ): void => {
    if (e.button !== 0 || clip === null) return;
    const lane = e.currentTarget.parentElement;
    const width = lane?.getBoundingClientRect().width ?? 0;
    if (width <= 0 || clip.durationSeconds <= 0) return;
    const state: DragState = {
      rowKey,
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
            <span>{t('common.noProject')}</span>
          </div>
        </div>
      </div>
    );
  }

  const animatedRows = [...rowsByKey.values()].filter((r) => animByKey.has(r.key));
  const duration = clip?.durationSeconds ?? 0;
  const pct = (seconds: number): number => (duration > 0 ? (seconds / duration) * 100 : 0);
  const playheadPct = clip !== null && !playheadOutside ? pct(tInClip) : null;

  const selectedAnim = selection !== null ? animByKey.get(selection.rowKey) : undefined;
  const selectedKeyframe =
    selectedAnim?.keyframes.find((k) => Math.abs(k.atSeconds - (selection?.atSeconds ?? -1)) < KEYFRAME_EPSILON) ??
    null;
  const hasTextLayer = fx.effects.some((e) => e.type === 'text.basic');

  return (
    <div className="workspace-grid motion-ws">
      <div className="panel motion-viewer">
        <Viewer />
      </div>

      <div className="panel motion-props">
        <div className="panel-header">
          {t('motion.effectControls')}
          {clip !== null && (
            <span className="timecode" style={{ marginLeft: 'auto' }}>
              {t('motion.inClip', { time: tInClip.toFixed(2) })}
            </span>
          )}
        </div>
        <div className="panel-body motion-props-body">
          <div className="motion-layers" role="group" aria-label={t('motion.addLayer')}>
            <button
              className="ghost motion-layer-btn"
              aria-label={t('motion.addTextLayer')}
              title={t('motion.addTextLayer.title')}
              disabled={busyLayer}
              onClick={() =>
                void addLayer({ op: 'add_text_clip', text: 'Your text', fontSize: 84 }, 'add text layer')
              }
            >
              <Type size={13} />
              <span>{t('motion.textLayer')}</span>
            </button>
            <button
              className="ghost motion-layer-btn"
              aria-label={t('motion.addShapeLayer')}
              title={t('motion.addShapeLayer.title')}
              disabled={busyLayer}
              onClick={() => void addLayer({ op: 'add_shape_clip', shape: newShape }, 'add shape layer')}
            >
              <Shapes size={13} />
              <span>{t('motion.shapeLayer')}</span>
            </button>
            {/* A solid takes no options here: it is a full-frame colour, and
                the colour is a row in the section it creates. */}
            <button
              className="ghost motion-layer-btn"
              aria-label={t('motion.addSolidLayer')}
              title={t('motion.addSolidLayer.title')}
              disabled={busyLayer}
              onClick={() => void addLayer({ op: 'add_solid_clip' }, 'add solid layer')}
            >
              <Square size={13} />
              <span>{t('motion.solidLayer')}</span>
            </button>
            <select
              aria-label={t('motion.newShapeKind')}
              value={newShape}
              disabled={busyLayer}
              onChange={(e) => setNewShape(e.target.value)}
            >
              {SHAPE_KIND_OPTIONS.map((kind) => (
                <option key={kind} value={kind}>
                  {choiceLabel(t, kind)}
                </option>
              ))}
            </select>
          </div>

          <TemplatesPanel />

          {clip === null ? (
            <div className="empty-state">
              <Wand2 size={18} />
              <span>{t('motion.selectClip')}</span>
              {selectedClipId !== null && (
                <span className="muted motion-hint">{t('motion.notVideo')}</span>
              )}
            </div>
          ) : (
            <>
              {playheadOutside && (
                <p className="muted motion-hint">
                  {t('motion.playheadOutside', { time: tInClip.toFixed(2) })}
                </p>
              )}
              {sections.map((section) => {
                const title = sectionTitle(t, section);
                const note = sectionNote(t, section);
                return (
                <div key={section.id} className="motion-section">
                  <div className="motion-section-title">
                    <Wand2 size={13} />
                    <span>{title}</span>
                    {section.kind === 'animator' && (
                      <button
                        className="ghost motion-section-remove"
                        aria-label={t('motion.removeSection', { name: title })}
                        title={t('motion.removeAnimator')}
                        onClick={() =>
                          void removeEffect(section.rows[0]?.effectId ?? '', 'remove text animator')
                        }
                      >
                        <Trash2 size={12} />
                      </button>
                    )}
                  </div>
                  {note !== undefined && <p className="muted motion-hint">{note}</p>}
                  {section.kind === 'transform' && !fx.transform.hasEffect && (
                    <p className="muted motion-hint">{t('motion.noTransform')}</p>
                  )}
                  {section.rows.map((row) =>
                    row.choices !== undefined ? (
                      <ChoiceRow
                        key={row.key}
                        row={row}
                        label={t(row.labelKey)}
                        renderChoice={(choice) => choiceLabel(t, choice)}
                        value={choiceValue(row)}
                        busy={fx.loading}
                        onCommit={(next) => {
                          if (row.effectId !== null) void writeParam(row.effectId, row.param, next);
                        }}
                      />
                    ) : (
                      <PropertyRow
                        key={row.key}
                        row={row}
                        label={t(row.labelKey)}
                        t={t}
                        value={valueAt(row)}
                        animated={animByKey.has(row.key)}
                        busy={fx.loading}
                        controls={fx.controls}
                        linkedTo={
                          row.effectId === null
                            ? null
                            : (linkByKey.get(`${row.effectId}|${row.param}`) ?? null)
                        }
                        onLink={(controlId) => void setLink(row, controlId)}
                        onCommit={(next) => void commitValue(row, next)}
                        onToggleStopwatch={() => void toggleStopwatch(row)}
                        onAddKeyframe={() => void addKeyframe(row)}
                      />
                    ),
                  )}
                </div>
                );
              })}
              {hasTextLayer && (
                <button className="ghost motion-add-animator" onClick={() => void addAnimator()}>
                  <Plus size={12} />
                  <span>{t('motion.addAnimator')}</span>
                </button>
              )}

              {/* The rig. Last, because it drives the sections above it. */}
              <div className="motion-section motion-rig">
                <div className="motion-section-title">
                  <Sliders size={13} />
                  <span>{t('motion.section.rig')}</span>
                </div>
                <p className="muted motion-hint">{t('motion.rig.note')}</p>
                {fx.controls.length === 0 && <p className="muted motion-hint">{t('motion.rig.none')}</p>}
                {fx.controls.map((control) => (
                  <ControlRow
                    key={control.id}
                    control={control}
                    t={t}
                    busy={fx.loading}
                    onWrite={(param, value) => void writeControl(control.id, param, value)}
                    onRemove={() => void removeEffect(control.id, 'remove control')}
                  />
                ))}
                <div className="motion-rig-add" role="group" aria-label={t('motion.rig.add')}>
                  {CONTROL_TYPES.map((type) => {
                    const kind = t(`motion.rig.kind.${type.slice('control.'.length)}` as StringKey);
                    return (
                      <button
                        key={type}
                        className="ghost"
                        title={t('motion.rig.addKind', { kind })}
                        aria-label={t('motion.rig.addKind', { kind })}
                        disabled={fx.loading}
                        onClick={() => void addControl(type)}
                      >
                        <Plus size={12} />
                        <span>{kind}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
              <p className="muted motion-hint">{t('motion.footnote')}</p>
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
          {t('motion.keyframes')}
          {selectedKeyframe !== null && selection !== null && (
            <span className="motion-kf-inspector">
              <span className="muted">
                {(() => {
                  const key = rowsByKey.get(selection.rowKey)?.labelKey;
                  return key === undefined ? '' : t(key);
                })()}
              </span>
              <span className="timecode">{selection.atSeconds.toFixed(2)}s</span>
              <select
                aria-label={t('motion.easing')}
                value={selectedKeyframe.ease}
                onChange={(e) => void setKeyframeEase(selection.rowKey, selection.atSeconds, e.target.value)}
              >
                {(EASES as readonly string[]).includes(selectedKeyframe.ease) ? null : (
                  <option value={selectedKeyframe.ease}>{easeLabel(t, selectedKeyframe.ease)}</option>
                )}
                {EASES.map((e) => (
                  <option key={e} value={e}>
                    {easeLabel(t, e)}
                  </option>
                ))}
              </select>
              <button
                className="ghost"
                aria-label={t('motion.deleteKeyframe')}
                title={t('motion.deleteKeyframe.title')}
                onClick={() => void deleteKeyframe(selection.rowKey, selection.atSeconds)}
              >
                <Trash2 size={13} />
              </button>
            </span>
          )}
        </div>
        <div className="panel-body motion-lane-list">
          {clip === null ? (
            <p className="muted motion-hint">{t('motion.noClip')}</p>
          ) : animatedRows.length === 0 ? (
            <p className="muted motion-hint">{t('motion.nothingAnimated')}</p>
          ) : (
            animatedRows.map((row) => {
              const anim = animByKey.get(row.key)!;
              return (
                <div className="motion-lane-row" key={row.key}>
                  <span className="motion-lane-label">{t(row.labelKey)}</span>
                  <div
                    className="motion-lane"
                    role="group"
                    aria-label={t('motion.laneKeyframes', { name: t(row.labelKey) })}
                  >
                    {playheadPct !== null && (
                      <span className="motion-lane-playhead" style={{ left: `${playheadPct}%` }} />
                    )}
                    {anim.keyframes.map((k) => {
                      const dragging =
                        drag !== null &&
                        drag.rowKey === row.key &&
                        Math.abs(drag.fromSeconds - k.atSeconds) < KEYFRAME_EPSILON;
                      const at = dragging ? drag.atSeconds : k.atSeconds;
                      const isSelected =
                        selection !== null &&
                        selection.rowKey === row.key &&
                        Math.abs(selection.atSeconds - k.atSeconds) < KEYFRAME_EPSILON;
                      return (
                        <button
                          key={`${k.atSeconds}`}
                          className={`motion-kf ${isSelected ? 'selected' : ''} ${k.ease === 'hold' ? 'hold' : ''}`}
                          style={{ left: `${pct(at)}%` }}
                          aria-label={t('motion.keyframeAt', {
                            name: t(row.labelKey),
                            time: k.atSeconds.toFixed(2),
                          })}
                          aria-pressed={isSelected}
                          title={t('motion.keyframeTip', {
                            value: `${fmt(k.value)}${row.unit}`,
                            ease: easeLabel(t, k.ease),
                          })}
                          onMouseDown={(e) => startDrag(e, row.key, k.atSeconds)}
                          onClick={() => setSelection({ rowKey: row.key, atSeconds: k.atSeconds })}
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
  label,
  t,
  value,
  animated,
  busy,
  onCommit,
  onToggleStopwatch,
  onAddKeyframe,
  controls,
  linkedTo,
  onLink,
}: {
  row: Row;
  label: string;
  /** Named `t` deliberately — the outer translator, passed down, not shadowed. */
  t: Translator;
  value: number;
  animated: boolean;
  busy: boolean;
  onCommit: (next: number) => void;
  onToggleStopwatch: () => void;
  onAddKeyframe: () => void;
  /** Every control in the project, for the link picker. */
  controls: DocEffect[];
  /** The control driving this property, or null. */
  linkedTo: string | null;
  onLink: (controlId: string | null) => void;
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

  const driver = controls.find((c) => c.id === linkedTo) ?? null;

  return (
    <div
      className={`motion-row ${animated ? 'animated' : ''} ${driver !== null ? 'linked' : ''} ${
        controls.length > 0 ? 'has-link' : ''
      }`}
    >
      <button
        className={`motion-stopwatch ${animated ? 'on' : ''}`}
        aria-label={t('motion.animate', { name: label })}
        aria-pressed={animated}
        title={animated ? t('motion.stopAnimating', { name: label }) : t('motion.animate', { name: label })}
        disabled={busy}
        onClick={onToggleStopwatch}
      >
        <Timer size={13} />
      </button>
      <span className="motion-row-label">{label}</span>
      <input
        className="motion-row-input timecode"
        type="number"
        step={row.step}
        aria-label={label}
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
      {controls.length > 0 && (
        <select
          className="motion-row-link"
          aria-label={t('motion.rig.link', { name: label })}
          title={
            driver === null
              ? t('motion.rig.link', { name: label })
              : t('motion.rig.linked', { control: controlName(driver) })
          }
          value={linkedTo ?? ''}
          disabled={busy}
          onChange={(e) => onLink(e.target.value === '' ? null : e.target.value)}
        >
          <option value="">{t('motion.rig.unlinked')}</option>
          {controls.map((c) => (
            <option key={c.id} value={c.id}>
              {controlName(c)}
            </option>
          ))}
        </select>
      )}
      <button
        className="ghost motion-row-add"
        aria-label={t('motion.addKeyframe', { name: label })}
        title={t('motion.addKeyframe.title', { name: label })}
        disabled={busy}
        onClick={onAddKeyframe}
      >
        {animated ? <Diamond size={12} /> : <Plus size={12} />}
      </button>
    </div>
  );
}

/**
 * One control in the rig: its name, the value it exposes, and a way to remove
 * it. Deliberately NOT a keyframe row — a control's own animation is keyed
 * with the same stopwatch as anything else once it is on the selected clip,
 * and duplicating that here would be a second path to the same edit.
 *
 * A point control shows two fields, a checkbox a real checkbox, a colour a
 * colour well: the whole reason a rig has typed controls rather than a bag of
 * numbers is that the panel can draw the right thing.
 */
function ControlRow({
  control,
  t,
  busy,
  onWrite,
  onRemove,
}: {
  control: DocEffect;
  t: Translator;
  busy: boolean;
  onWrite: (param: string, value: number | string) => void;
  onRemove: () => void;
}) {
  const name = controlName(control);
  const num = (param: string): number => {
    const v = control.params[param];
    return typeof v === 'number' ? v : 0;
  };
  const str = (param: string, fallback: string): string => {
    const v = control.params[param];
    return typeof v === 'string' ? v : fallback;
  };

  return (
    <div className="motion-row motion-control-row">
      <input
        className="motion-row-input motion-control-name"
        aria-label={t('motion.rig.label')}
        placeholder={control.id}
        defaultValue={str('label', '')}
        disabled={busy}
        onBlur={(e) => {
          if (e.target.value !== str('label', '')) onWrite('label', e.target.value);
        }}
      />
      {control.type === 'control.number' && (
        <input
          className="motion-row-input timecode"
          type="number"
          aria-label={t('motion.rig.value', { name })}
          defaultValue={num('value')}
          disabled={busy}
          key={`${control.id}-${num('value')}`}
          onBlur={(e) => {
            const next = Number(e.target.value);
            if (Number.isFinite(next) && next !== num('value')) onWrite('value', next);
          }}
        />
      )}
      {control.type === 'control.color' && (
        <input
          className="motion-row-input"
          type="text"
          aria-label={t('motion.rig.value', { name })}
          defaultValue={str('value', '#E5484D')}
          disabled={busy}
          key={`${control.id}-${str('value', '')}`}
          onBlur={(e) => {
            if (e.target.value !== str('value', '#E5484D')) onWrite('value', e.target.value);
          }}
        />
      )}
      {control.type === 'control.checkbox' && (
        <input
          type="checkbox"
          aria-label={t('motion.rig.value', { name })}
          checked={str('value', 'off') === 'on'}
          disabled={busy}
          onChange={(e) => onWrite('value', e.target.checked ? 'on' : 'off')}
        />
      )}
      {control.type === 'control.point' && (
        <>
          <input
            className="motion-row-input timecode"
            type="number"
            aria-label={`${t('motion.rig.value', { name })} X`}
            defaultValue={num('x')}
            disabled={busy}
            key={`${control.id}-x-${num('x')}`}
            onBlur={(e) => {
              const next = Number(e.target.value);
              if (Number.isFinite(next) && next !== num('x')) onWrite('x', next);
            }}
          />
          <input
            className="motion-row-input timecode"
            type="number"
            aria-label={`${t('motion.rig.value', { name })} Y`}
            defaultValue={num('y')}
            disabled={busy}
            key={`${control.id}-y-${num('y')}`}
            onBlur={(e) => {
              const next = Number(e.target.value);
              if (Number.isFinite(next) && next !== num('y')) onWrite('y', next);
            }}
          />
        </>
      )}
      <button
        className="ghost motion-section-remove"
        aria-label={t('motion.rig.remove', { name })}
        disabled={busy}
        onClick={onRemove}
      >
        <Trash2 size={12} />
      </button>
    </div>
  );
}

/**
 * A row whose value is one of a fixed set (shape kind, selector units,
 * selector shape). These are not numbers, so they have no stopwatch — the
 * animation core drives numeric effect params only.
 */
function ChoiceRow({
  row,
  label,
  renderChoice,
  value,
  busy,
  onCommit,
}: {
  row: Row;
  label: string;
  renderChoice: (choice: string) => string;
  value: string;
  busy: boolean;
  onCommit: (next: string) => void;
}) {
  return (
    <div className="motion-row motion-row-choice">
      <span className="motion-stopwatch-spacer" />
      <span className="motion-row-label">{label}</span>
      <select aria-label={label} value={value} disabled={busy} onChange={(e) => onCommit(e.target.value)}>
        {(row.choices ?? []).map((choice) => (
          <option key={choice} value={choice}>
            {renderChoice(choice)}
          </option>
        ))}
      </select>
    </div>
  );
}
