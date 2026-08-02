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

/**
 * ffmpeg's `blend` modes, as an allow-list.
 *
 * A merge mode reaches the filter string as text, so it is the one place a
 * manifest could otherwise write anything it liked. Enumerated rather than
 * pattern-matched: the list is short, it is exactly what `blend` accepts, and
 * a typo becomes a load-time error naming the manifest instead of an ffmpeg
 * failure three layers down.
 */
export const SGFX_BLEND_MODES = [
  'addition', 'and', 'average', 'darken', 'difference', 'divide', 'dodge',
  'exclusion', 'freeze', 'glow', 'hardlight', 'hardmix', 'heat', 'lighten',
  'linearlight', 'multiply', 'negation', 'normal', 'or', 'overlay',
  'phoenix', 'pinlight', 'reflect', 'screen', 'softlight', 'subtract',
  'vividlight', 'xor',
] as const;

/** How a branched copy comes back together with the stream it came from. */
export type SgfxMerge =
  | {
      kind: 'blend';
      /** One of SGFX_BLEND_MODES. */
      mode: string;
      /** Template for `all_opacity` (0..1); defaults to fully applied. */
      opacity?: string;
    }
  | {
      kind: 'overlay';
      /**
       * Put the BRANCH underneath the original instead of on top. This is what
       * a drop shadow is: the copy becomes the base and the untouched layer
       * composites over it.
       */
      under?: boolean;
    };

export interface SgfxStep {
  /** Emitted only when this holds. Absent means always. */
  when?: SgfxGuard;
  /** A filter chain fragment; `${param}` is substituted by type. */
  filter?: string;
  /**
   * A GRAPH step: these filters run on a COPY of the stream, and `merge` says
   * how the copy comes back. Glow, drop shadow and every soft-focus look are
   * this shape and cannot be written as a linear chain — they need the
   * original AND a processed version of it at the same time.
   *
   * Exactly one of `filter` / `branch` per step. `branch` requires `merge`.
   */
  branch?: string;
  merge?: SgfxMerge;
}

export interface SgfxManifest {
  id: string;
  name: string;
  category: string;
  purpose: string;
  params: readonly ParamSpec[];
  /**
   * WHERE in the layer pipeline this runs.
   *
   * `'clip'` (the default) is where every ordinary effect goes: on the source,
   * before the fit, the crop and the mask. A grade belongs there — it is a
   * property of the footage.
   *
   * `'post_geometry'` runs AFTER the fit, crop and mask and before the
   * transform, which is where After Effects puts layer styles. A drop shadow
   * has to be here or it is useless: at `'clip'` it sees a full-frame opaque
   * picture with no silhouette to cast, and the crop that WOULD have given it
   * one has not happened yet.
   */
  stage?: 'clip' | 'post_geometry';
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
  /**
   * An ffmpeg filter this effect cannot work without.
   *
   * When the build does not have it, the effect emits NOTHING and is recorded
   * (see filter-caps.ts) instead of contributing a filter name ffmpeg will
   * refuse. That distinction is the whole point: a missing filter does not
   * degrade the effect, it fails the parse of the entire graph and takes the
   * frame with it. Set this for anything GPL-gated or otherwise optional in a
   * normal libavfilter build.
   */
  requiresFilter?: string;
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
  /*
   * SHAPE FIRST, because this is the boundary for a file somebody else wrote.
   * Every check below indexes into `m` as if it were a manifest; a JSON object
   * with `params: "hi"` would otherwise read `.length` off a string and sail
   * through, and one with no `ffmpeg` key would throw a TypeError the disk
   * loader would report as "unreadable" instead of "malformed".
   */
  const id: unknown = (m as { id?: unknown }).id;
  if (typeof id !== 'string') {
    throw new SgfxError('sgfx.bad_id', 'sgfx: id must be a string');
  }
  const where = `sgfx ${id}`;
  if (!/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/.test(id)) {
    throw new SgfxError('sgfx.bad_id', `${where}: id must look like "category.name"`);
  }
  for (const key of ['name', 'category', 'purpose'] as const) {
    if (typeof (m as unknown as Record<string, unknown>)[key] !== 'string') {
      throw new SgfxError('sgfx.bad_field', `${where}: ${key} must be a string`);
    }
  }
  if (!Array.isArray(m.params)) {
    throw new SgfxError('sgfx.bad_field', `${where}: params must be an array`);
  }
  for (const p of m.params) {
    if (typeof p?.id !== 'string' || typeof p?.type !== 'string') {
      throw new SgfxError('sgfx.bad_param', `${where}: every param needs an id and a type`);
    }
  }
  if (!Array.isArray(m.ffmpeg)) {
    throw new SgfxError('sgfx.bad_field', `${where}: ffmpeg must be an array of steps`);
  }
  for (const step of m.ffmpeg) {
    if (typeof step !== 'object' || step === null) {
      throw new SgfxError('sgfx.bad_step', `${where}: a step must be an object`);
    }
    for (const key of ['filter', 'branch'] as const) {
      if (step[key] !== undefined && typeof step[key] !== 'string') {
        throw new SgfxError('sgfx.bad_step', `${where}: step.${key} must be a string`);
      }
    }
  }
  if (m.stage !== undefined && m.stage !== 'clip' && m.stage !== 'post_geometry') {
    throw new SgfxError('sgfx.bad_stage', `${where}: stage must be "clip" or "post_geometry"`);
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
    // Exactly one implementation per step. A step with both would silently
    // run one of them; a step with neither renders nothing and looks like a
    // working effect that does not work.
    const bodies = [step.filter, step.branch].filter((v) => v !== undefined);
    if (bodies.length !== 1) {
      throw new SgfxError(
        'sgfx.bad_step',
        `${where}: a step needs exactly one of filter/branch, found ${bodies.length}`,
      );
    }
    if (step.branch !== undefined && step.merge === undefined) {
      throw new SgfxError('sgfx.no_merge', `${where}: a branch step needs a merge`);
    }
    if (step.filter !== undefined && step.merge !== undefined) {
      throw new SgfxError('sgfx.stray_merge', `${where}: a linear step cannot carry a merge`);
    }
    if (step.merge !== undefined) {
      if (step.merge.kind === 'blend') {
        if (!(SGFX_BLEND_MODES as readonly string[]).includes(step.merge.mode)) {
          throw new SgfxError(
            'sgfx.bad_blend_mode',
            `${where}: "${step.merge.mode}" is not one of ${SGFX_BLEND_MODES.join(', ')}`,
          );
        }
      }
    }
    // Every template on the step, not just the body: `opacity` is
    // interpolated too, so it is exactly as much of an injection surface.
    const templates = [step.filter, step.branch, step.merge?.kind === 'blend' ? step.merge.opacity : undefined]
      .filter((v): v is string => v !== undefined);
    for (const template of templates) {
      for (const ref of template.matchAll(/\$\{([^}]*)\}/g)) {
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

/**
 * Compile a manifest plus an effect's params into filter chain steps.
 *
 * `scope` makes branch labels unique. Two clips carrying the same effect id
 * land in one `filter_complex`, so a label built from the effect alone would
 * collide and ffmpeg would reject the whole graph — the same reason
 * `EffectBuildOptions.scope` exists for the hand-written branching effects.
 */
export function compileSgfx(m: SgfxManifest, effect: Effect, scope = 'g'): string[] {
  const specById = new Map(m.params.map((p) => [p.id, p]));
  const interpolate = (template: string): string =>
    template.replace(/\$\{([^}]*)\}/g, (_all, id: string) => {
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

  const out: string[] = [];
  let branchIndex = 0;
  for (const step of m.ffmpeg) {
    if (step.when !== undefined) {
      const spec = specById.get(step.when.param);
      if (spec === undefined) continue;
      if (!guardHolds(step.when, spec, effect.params[step.when.param])) continue;
    }
    if (step.filter !== undefined) {
      out.push(interpolate(step.filter));
      continue;
    }
    if (step.branch === undefined || step.merge === undefined) continue;

    /*
     * The graph shape, which is the same one `hslSecondaryBuild` and the Ultra
     * Key already emit by hand: `;` opens a new chain inside the clip's own
     * chain, and the LAST chain here has no output label, so whatever the
     * caller appends (`,nextFilter…[out]`) continues from it. That is why a
     * branch step is still just a string in `steps[]` and nothing upstream had
     * to learn a new shape.
     */
    const L = `sx_${effect.id}_${scope}_${branchIndex++}`;
    /*
     * A `blend` merge is forced into planar RGB, and this is not a taste call.
     *
     * ffmpeg's `blend` applies the mode to EVERY plane it is handed. On a YUV
     * stream that includes U and V, which are centred at 128 — so screening a
     * blurred copy pushes both toward 255 and the whole frame swings violet.
     * Rendered through the frame server (where the clip chain is YUV) a
     * "spotlight" effect came back purple; the same manifest run against an
     * RGB PNG looked perfect, which is how it survived a first look.
     *
     * A manifest author cannot be expected to know that, and the intent of
     * "screen a blurred copy back" is unambiguous, so the compiler pins the
     * format rather than each manifest remembering to. `gbrap` and not `gbrp`:
     * a text or shape layer carries alpha, and dropping it here would make a
     * glow on a title composite as an opaque rectangle.
     *
     * `overlay` needs none of this — it composites by alpha and already
     * handles YUV correctly.
     */
    const merged =
      step.merge.kind === 'blend'
        ? `[${L}a][${L}p]blend=all_mode=${step.merge.mode}` +
          (step.merge.opacity !== undefined
            ? `:all_opacity=${interpolate(step.merge.opacity)}`
            : '')
        : step.merge.under === true
          ? `[${L}p][${L}a]overlay=x=0:y=0`
          : `[${L}a][${L}p]overlay=x=0:y=0`;
    const rgb = step.merge.kind === 'blend';
    const head = rgb ? 'format=gbrap,split=2' : 'split=2';
    const branch = rgb
      ? `${interpolate(step.branch)},format=gbrap`
      : interpolate(step.branch);
    out.push(`${head}[${L}a][${L}c];[${L}c]${branch}[${L}p];${merged}`);
  }
  return out;
}
