/**
 * `.sgfx` — effects as DATA.
 *
 * Doc 01 §7 puts the plugin ecosystem here: `.sgfx` instead of the After
 * Effects SDK. The leverage is not any one effect, it is that after this the
 * 45th effect costs what the 5th did — a manifest, not a code change, not a new
 * op, not a new tool. `describe_capabilities` picks them up for free, and
 * because "anything animatable is an effect param", every one is keyframable
 * the day it lands.
 *
 * WHAT IS BUILT AND WHAT IS NOT. `engine/src/render/transitions.ts` has said
 * for a while that "the .sgfx WGSL programs replace this table when the GPU
 * path lands". The GPU path is not here yet, so a manifest's implementation is
 * an **ffmpeg filter chain** and the `shader` field is reserved for the wgpu
 * program that will replace it. That ordering is deliberate: effects become
 * data now, on the lane that actually renders, and the shader half arrives
 * later without the format changing.
 *
 * ── THE SAFETY PROBLEM, because this is the whole reason the format looks
 * like this ──────────────────────────────────────────────────────────────
 *
 * A manifest turns into an ffmpeg filtergraph string. ffmpeg's graph syntax
 * uses `,` `;` `[` `]` `=` `:` as structure, so a value interpolated carelessly
 * is an injection: a `.sgfx` shipped by somebody else, or a colour param typed
 * by a user, could close the filter and open another — and ffmpeg has filters
 * that read and write files (`movie`, `lut3d`, `ass`).
 *
 * So interpolation is NOT string templating. Three rules, enforced here:
 *
 *  1. A template may only reference `${paramId}` for a param the manifest
 *     declares. An unknown reference is a load-time error, not a runtime one.
 *  2. Every value is rendered by its TYPE, never by `String(v)` — numbers are
 *     clamped to the declared range and printed with fixed precision, colours
 *     must match `^0x[0-9a-f]{6}$` after normalising, choices must be one of
 *     the declared literals. There is no free-text param type that reaches a
 *     filter string.
 *  3. The rendered value is checked against a conservative allow-list
 *     (`SAFE_VALUE`) as a backstop, so a bug in a formatter cannot become an
 *     injection.
 *
 * Guards are structured (`{param, gt}`), not expressions, for the same reason:
 * an expression language would be another parser to get wrong.
 */

import type { Effect } from '@sangam/formats';
import type { ParamSpec } from './catalog.js';

/** A condition under which a step is emitted at all. */
export interface SgfxGuard {
  param: string;
  /** Exactly one of these. */
  gt?: number;
  lt?: number;
  ne?: number | string;
  eq?: number | string;
}

export interface SgfxStep {
  /** Emitted only when this holds. Absent means always. */
  when?: SgfxGuard;
  /** A filter chain fragment; `${param}` is substituted by type. */
  filter: string;
}

export interface SgfxManifest {
  id: string;
  name: string;
  category: string;
  purpose: string;
  params: readonly ParamSpec[];
  /** The ffmpeg lane's implementation. */
  ffmpeg: readonly SgfxStep[];
  /**
   * Reserved for the wgpu program that replaces `ffmpeg` when the GPU path
   * lands. Nothing reads it yet; it is here so the format does not change when
   * something does.
   */
  shader?: string;
  /**
   * Something this effect cannot do on the ffmpeg lane, in the user's words.
   * Surfaced by describe_capabilities. A limitation nobody wrote down is a
   * limitation somebody discovers in an export.
   */
  ffmpegNote?: string;
}

/**
 * What a rendered value is allowed to look like once formatted. Deliberately
 * narrower than "what ffmpeg accepts": digits, sign, decimal point, and the
 * `0x` colour form. No separators, no brackets, no quotes, no whitespace.
 */
const SAFE_VALUE = /^-?(?:\d+(?:\.\d+)?|0x[0-9a-f]{6}|[a-z_]+)$/;

export class SgfxError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/** Render one param value as a filter-safe string, by its declared TYPE. */
function renderValue(spec: ParamSpec, raw: unknown): string {
  switch (spec.type) {
    case 'number': {
      const n = typeof raw === 'number' && Number.isFinite(raw)
        ? raw
        : typeof spec.default === 'number'
          ? spec.default
          : 0;
      const lo = spec.min ?? -1e9;
      const hi = spec.max ?? 1e9;
      // Clamping rather than refusing: a document from a newer build may carry
      // a value this build's range does not cover, and rendering the nearest
      // legal picture beats failing the whole frame.
      return clamp(n, lo, hi).toFixed(6);
    }
    case 'color': {
      const s = typeof raw === 'string' ? raw : String(spec.default ?? '0x000000');
      const hex = s.replace(/^#/, '').replace(/^0x/i, '').slice(0, 6).toLowerCase();
      if (!/^[0-9a-f]{6}$/.test(hex)) {
        throw new SgfxError('sgfx.bad_color', `"${s}" is not a #RRGGBB or 0xRRGGBB colour`);
      }
      return `0x${hex}`;
    }
    case 'choice': {
      const s = typeof raw === 'string' ? raw : String(spec.default ?? '');
      if (!(spec.choices ?? []).includes(s)) {
        throw new SgfxError(
          'sgfx.bad_choice',
          `"${s}" is not one of ${(spec.choices ?? []).join(', ')} for ${spec.id}`,
        );
      }
      return s;
    }
    default:
      // 'string' and 'path' deliberately never reach a filter template. A
      // free-text value in a filtergraph is the injection this format exists
      // to prevent; effects that need one (text.basic, color.lut) are built in
      // TypeScript where the escaping is explicit and reviewed.
      throw new SgfxError(
        'sgfx.unsafe_param_type',
        `param ${spec.id} is type "${spec.type}", which cannot be interpolated into a filter`,
      );
  }
}

/** Does this step's guard hold for these params? */
function guardHolds(guard: SgfxGuard, spec: ParamSpec, raw: unknown): boolean {
  const value =
    spec.type === 'number'
      ? typeof raw === 'number' && Number.isFinite(raw)
        ? raw
        : typeof spec.default === 'number'
          ? spec.default
          : 0
      : typeof raw === 'string'
        ? raw
        : (spec.default ?? '');
  if (guard.gt !== undefined) return typeof value === 'number' && value > guard.gt;
  if (guard.lt !== undefined) return typeof value === 'number' && value < guard.lt;
  if (guard.eq !== undefined) return value === guard.eq;
  if (guard.ne !== undefined) return value !== guard.ne;
  // A guard naming no comparison is a manifest bug; emitting the step would be
  // a guess, so it is skipped and validateManifest catches it at load.
  return false;
}

/**
 * Check a manifest before it is ever used.
 *
 * Called for every built-in at test time, and it is what a disk loader would
 * call on a user's file. Every failure names the manifest and the field.
 */
export function validateManifest(m: SgfxManifest): void {
  const where = `sgfx ${m.id}`;
  if (!/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/.test(m.id)) {
    throw new SgfxError('sgfx.bad_id', `${where}: id must look like "category.name"`);
  }
  if (m.params.length === 0) throw new SgfxError('sgfx.no_params', `${where}: no params`);
  const ids = new Set(m.params.map((p) => p.id));
  if (ids.size !== m.params.length) {
    throw new SgfxError('sgfx.duplicate_param', `${where}: duplicate param id`);
  }
  if (m.ffmpeg.length === 0) {
    throw new SgfxError('sgfx.no_implementation', `${where}: no ffmpeg steps`);
  }
  for (const step of m.ffmpeg) {
    for (const ref of step.filter.matchAll(/\$\{([^}]*)\}/g)) {
      const id = ref[1] ?? '';
      if (!ids.has(id)) {
        throw new SgfxError('sgfx.unknown_param', `${where}: filter references unknown param "${id}"`);
      }
      const spec = m.params.find((p) => p.id === id)!;
      if (spec.type === 'string' || spec.type === 'path') {
        throw new SgfxError(
          'sgfx.unsafe_param_type',
          `${where}: param "${id}" is type "${spec.type}" and cannot be interpolated`,
        );
      }
    }
    if (step.when !== undefined) {
      if (!ids.has(step.when.param)) {
        throw new SgfxError(
          'sgfx.unknown_param',
          `${where}: guard references unknown param "${step.when.param}"`,
        );
      }
      const comparisons = [step.when.gt, step.when.lt, step.when.eq, step.when.ne].filter(
        (v) => v !== undefined,
      );
      if (comparisons.length !== 1) {
        throw new SgfxError(
          'sgfx.bad_guard',
          `${where}: a guard needs exactly one of gt/lt/eq/ne, found ${comparisons.length}`,
        );
      }
    }
  }
}

/** Compile a manifest plus an effect's params into filter chain steps. */
export function compileSgfx(m: SgfxManifest, effect: Effect): string[] {
  const specById = new Map(m.params.map((p) => [p.id, p]));
  const out: string[] = [];
  for (const step of m.ffmpeg) {
    if (step.when !== undefined) {
      const spec = specById.get(step.when.param);
      if (spec === undefined) continue;
      if (!guardHolds(step.when, spec, effect.params[step.when.param])) continue;
    }
    const filter = step.filter.replace(/\$\{([^}]*)\}/g, (_all, id: string) => {
      const spec = specById.get(id);
      if (spec === undefined) {
        throw new SgfxError('sgfx.unknown_param', `${m.id}: unknown param "${id}"`);
      }
      const rendered = renderValue(spec, effect.params[id]);
      // The backstop. A formatter bug must not become a filtergraph injection.
      if (!SAFE_VALUE.test(rendered)) {
        throw new SgfxError(
          'sgfx.unsafe_value',
          `${m.id}: rendered value for "${id}" is not filter-safe`,
        );
      }
      return rendered;
    });
    out.push(filter);
  }
  return out;
}
