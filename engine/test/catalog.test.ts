/**
 * The catalogue and the renderer must agree.
 *
 * `describe_capabilities` is how Claude learns that `solid.basic` takes a
 * `color`, because the tool budget means effects can never be tools. A
 * catalogue written by hand beside a switch statement drifts within a month,
 * and a drifted catalogue is worse than none: it tells an agent to set a param
 * that does nothing, and the agent believes it.
 *
 * So this is the gate. Adding an effect without describing it fails here.
 */

import { describe, expect, it } from 'vitest';
import { EFFECT_CATALOG, allEffectSpecs, effectSpec, undescribedParams } from '../src/render/catalog.js';
import { allSgfx } from '../src/render/sgfx-registry.js';
import { compileSgfx, validateManifest } from '../src/render/sgfx.js';
import { buildEffect, exportLane } from '../src/render/effects.js';
import { AUDIO_EFFECT_TYPES } from '../src/render/audio-fx.js';

/**
 * Every type `buildEffect` handles. Read off the SOURCE rather than a second
 * hand-written list, so the two cannot be kept in sync incorrectly.
 */
function renderedTypes(): string[] {
  const src = buildEffect.toString();
  return [...src.matchAll(/case ['"]([a-z][a-z._]*)['"]/g)].map((m) => m[1]!);
}

describe('effect catalogue', () => {
  /**
   * Two real effects have no `case` in `buildEffect`, for reasons worth
   * naming rather than papering over — this list is the whole exception
   * surface, and anything else missing a case is a bug.
   *
   *  - `text.animator` draws nothing on its own. The renderer collects a
   *    clip's animators and hands them to the text layer they modify.
   *  - every `audio.*` effect produces no picture at all. They are applied in
   *    the export's audio pass (`audio-fx.ts` plus `audioGainSteps`), which is
   *    why they are invisible to a function that returns video filter steps.
   *
   * The first version of this test simply filtered `text.animator` out and it
   * failed on `audio.gain` immediately, which is the gate doing its job. The
   * list is now taken FROM the audio module rather than retyped, so adding a
   * processor cannot desynchronise it.
   */
  const NO_VIDEO_CASE = ['text.animator', ...AUDIO_EFFECT_TYPES];

  it('describes every effect the renderer builds', () => {
    const described = new Set(allEffectSpecs().map((e) => e.type));
    const missing = renderedTypes().filter((t) => !described.has(t));
    expect(missing).toEqual([]);
  });

  it('describes nothing the renderer cannot build', () => {
    const rendered = new Set([...renderedTypes(), ...NO_VIDEO_CASE]);
    // .sgfx effects have no `case` by design — that is the entire point of the
    // format — so they are legitimately "rendered" via the registry.
    const bySgfx = new Set(allSgfx().map((m) => m.id));
    const extra = allEffectSpecs()
      .map((e) => e.type)
      .filter((t) => !rendered.has(t) && !bySgfx.has(t));
    expect(extra).toEqual([]);
  });

  it('gives every param an id, a type and a purpose', () => {
    for (const spec of allEffectSpecs()) {
      expect(spec.params.length).toBeGreaterThan(0);
      for (const p of spec.params) {
        expect(p.id).toMatch(/^[a-zA-Z][a-zA-Z0-9]*$/);
        expect(p.purpose.length, `${spec.type}.${p.id}`).toBeGreaterThan(8);
        if (p.type === 'choice') expect(p.choices?.length).toBeGreaterThan(1);
        if (p.min !== undefined && p.max !== undefined) expect(p.min).toBeLessThan(p.max);
      }
    }
  });

  it('has no duplicate types or duplicate params within a type', () => {
    const types = allEffectSpecs().map((e) => e.type);
    expect(new Set(types).size).toBe(types.length);
    for (const spec of allEffectSpecs()) {
      const ids = spec.params.map((p) => p.id);
      expect(new Set(ids).size).toBe(ids.length);
    }
  });

  it('can answer the export lane for every described param', () => {
    // The honest answer to "will animating this survive an export?" is read
    // from exportLane() at call time rather than stored here, so the two
    // cannot disagree. This checks it answers at all.
    for (const spec of allEffectSpecs()) {
      for (const p of spec.params) {
        expect(['sendcmd', 'expression', 'baked']).toContain(exportLane(spec.type, p.id));
      }
    }
  });

  it('reports params it does not describe rather than implying it knows them', () => {
    expect(undescribedParams({ id: 'f', type: 'transform', params: { scale: 50 } })).toEqual([]);
    // A newer document's unknown param must be named, not silently swallowed.
    expect(
      undescribedParams({ id: 'f', type: 'transform', params: { scale: 50, skewX: 10 } }),
    ).toEqual(['skewX']);
    // An entirely unknown effect type: every param is undescribed. This used
    // to name `blur.gaussian`, and the effect library made it real — which is
    // the nicest way a test can fail.
    expect(undescribedParams({ id: 'f', type: 'simulation.shatter', params: { force: 8 } })).toEqual([
      'force',
    ]);
    // …and the now-real one is fully described.
    expect(undescribedParams({ id: 'f', type: 'blur.gaussian', params: { radius: 8 } })).toEqual([]);
  });

  it('describes the anchor, the per-axis scale and the solid', () => {
    // The three things wave A added. A catalogue that forgot them would leave
    // Claude unable to use features the UI has.
    const t = effectSpec('transform')!;
    const ids = t.params.map((p) => p.id);
    expect(ids).toContain('anchorX');
    expect(ids).toContain('scaleY');
    expect(effectSpec('solid.basic')?.params.map((p) => p.id)).toEqual(['color', 'opacity']);
  });
  it('every built-in .sgfx manifest validates and compiles', () => {
    for (const m of allSgfx()) {
      validateManifest(m);
      // At its DEFAULTS, which is the state a freshly added effect is in — a
      // manifest that only compiles once somebody moves a slider is broken.
      const params = Object.fromEntries(
        m.params.map((p) => [p.id, p.default ?? (p.type === 'number' ? 0 : '')]),
      );
      expect(() => compileSgfx(m, { id: 'f', type: m.id, params })).not.toThrow();
    }
  });

  it('the .sgfx effects are in the catalogue without a second description', () => {
    // The manifest IS the catalogue entry. If this ever needs a hand-written
    // copy, the format has stopped paying for itself.
    const types = allEffectSpecs().map((e) => e.type);
    expect(types).toContain('blur.gaussian');
    expect(types).toContain('distort.corner_pin');
    expect(effectSpec('blur.gaussian')?.params.map((p) => p.id)).toEqual(['radius', 'steps']);
  });

  it('carries a manifest ffmpegNote into the purpose, where a reader will see it', () => {
    // A caveat nobody reads is a caveat somebody discovers in an export.
    expect(effectSpec('blur.motion_smear')?.purpose).toMatch(/NOT a directional motion blur/);
    expect(effectSpec('blur.box')?.purpose).toMatch(/NOT bit-compatible/);
  });

  it('states corner pin\'s interpolation cost, which is not a manifest note', () => {
    // Hand-written effects have no `ffmpegNote` field to fold in, so the
    // caveat has to be part of `purpose` itself or it reaches nobody. This one
    // matters: `remap` fetches nearest-neighbour where the GPL `perspective`
    // interpolated, and a tracking receiver is exactly where that shows.
    expect(effectSpec('distort.corner_pin')?.purpose).toMatch(/NEAREST-NEIGHBOUR/);
  });
});
