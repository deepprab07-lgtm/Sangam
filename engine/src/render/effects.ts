/**
 * Effect translation: known effect types become ffmpeg filter steps in a
 * clip's chain. Unknown types are ignored (forward compatibility — a document
 * written by a newer Sangam still renders, minus the effects this build does
 * not know). Filter order within one effect is fixed for determinism.
 *
 * color.basic — the Lumetri "Basic Correction" section, v1 subset:
 *   temperature  -100..100  (cool..warm; 0 = neutral 6500K)
 *   tint         -100..100  (green..magenta)
 *   exposure       -5..5    (stops)
 *   contrast     -100..100
 *   saturation   -100..100  (-100 = grayscale)
 */

import type { Effect } from '@sangam/formats';

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

function num(params: Effect['params'], key: string): number {
  const v = params[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function colorBasicFilters(effect: Effect): string[] {
  const steps: string[] = [];

  const temperature = clamp(num(effect.params, 'temperature'), -100, 100);
  if (temperature !== 0) {
    // 6500K neutral; ±100 sweeps ~3000K..10000K, matching the Lumetri slider feel.
    const kelvin = Math.round(6500 + temperature * 35);
    steps.push(`colortemperature=temperature=${kelvin}`);
  }

  const tint = clamp(num(effect.params, 'tint'), -100, 100);
  if (tint !== 0) {
    // Positive = magenta (pull midtone green down), negative = green.
    const gm = (-tint / 100) * 0.3;
    steps.push(`colorbalance=gm=${gm.toFixed(4)}`);
  }

  const exposure = clamp(num(effect.params, 'exposure'), -5, 5);
  if (exposure !== 0) {
    steps.push(`exposure=exposure=${exposure.toFixed(4)}`);
  }

  const contrast = clamp(num(effect.params, 'contrast'), -100, 100);
  const saturation = clamp(num(effect.params, 'saturation'), -100, 100);
  if (contrast !== 0 || saturation !== 0) {
    const eq: string[] = [];
    if (contrast !== 0) eq.push(`contrast=${(1 + contrast / 100).toFixed(4)}`);
    if (saturation !== 0) eq.push(`saturation=${clamp(1 + saturation / 100, 0, 3).toFixed(4)}`);
    steps.push(`eq=${eq.join(':')}`);
  }

  return steps;
}

/** Filter steps for one effect; empty when the type is unknown or a no-op. */
export function effectFilters(effect: Effect): string[] {
  switch (effect.type) {
    case 'color.basic':
      return colorBasicFilters(effect);
    default:
      return [];
  }
}
