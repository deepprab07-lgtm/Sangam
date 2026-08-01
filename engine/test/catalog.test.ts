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
import { EFFECT_CATALOG, effectSpec, undescribedParams } from '../src/render/catalog.js';
import { buildEffect, exportLane } from '../src/render/effects.js';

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
   *  - `audio.gain` produces no picture at all. It is applied in the export's
   *    audio pass (see ffmpeg.ts), which is why it is invisible to a function
   *    that returns video filter steps.
   *
   * The first version of this test simply filtered `text.animator` out and it
   * failed on `audio.gain` immediately, which is the gate doing its job.
   */
  const NO_VIDEO_CASE = ['text.animator', 'audio.gain'];

  it('describes every effect the renderer builds', () => {
    const described = new Set(EFFECT_CATALOG.map((e) => e.type));
    const missing = renderedTypes().filter((t) => !described.has(t));
    expect(missing).toEqual([]);
  });

  it('describes nothing the renderer cannot build', () => {
    const rendered = new Set([...renderedTypes(), ...NO_VIDEO_CASE]);
    const extra = EFFECT_CATALOG.map((e) => e.type).filter((t) => !rendered.has(t));
    expect(extra).toEqual([]);
  });

  it('gives every param an id, a type and a purpose', () => {
    for (const spec of EFFECT_CATALOG) {
      expect(spec.params.length).toBeGreaterThan(0);
      for (const p of spec.params) {
        expect(p.id).toMatch(/^[a-zA-Z][a-zA-Z0-9]*$/);
        expect(p.purpose.length).toBeGreaterThan(8);
        if (p.type === 'choice') expect(p.choices?.length).toBeGreaterThan(1);
        if (p.min !== undefined && p.max !== undefined) expect(p.min).toBeLessThan(p.max);
      }
    }
  });

  it('has no duplicate types or duplicate params within a type', () => {
    const types = EFFECT_CATALOG.map((e) => e.type);
    expect(new Set(types).size).toBe(types.length);
    for (const spec of EFFECT_CATALOG) {
      const ids = spec.params.map((p) => p.id);
      expect(new Set(ids).size).toBe(ids.length);
    }
  });

  it('can answer the export lane for every described param', () => {
    // The honest answer to "will animating this survive an export?" is read
    // from exportLane() at call time rather than stored here, so the two
    // cannot disagree. This checks it answers at all.
    for (const spec of EFFECT_CATALOG) {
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
    // An entirely unknown effect type: every param is undescribed.
    expect(undescribedParams({ id: 'f', type: 'blur.gaussian', params: { radius: 8 } })).toEqual([
      'radius',
    ]);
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
});
