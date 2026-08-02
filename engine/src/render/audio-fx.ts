/**
 * The audio processors, and the mixer chain a track runs through.
 *
 * `feature-spec.md` Part 7 listed six missing audio effects and §12.10 called
 * the routing that makes them worth having "the architecture". The two belong
 * in one file because they are one idea: an EQ you can only put on a clip is a
 * toy, and a bus with nothing to put on it is plumbing.
 *
 * ── WHY THESE LIVE HERE AND NOT IN `effects.ts` ────────────────────────────
 *
 * `buildEffect` compiles VIDEO filters. Audio is a separate ffmpeg graph with
 * a separate filter vocabulary, and the two have never shared a builder —
 * `audioGainSteps` was already off on its own for exactly this reason. What is
 * shared is the CATALOGUE: an audio effect is described by `describe_capabilities`
 * beside every other effect, because an agent choosing a compressor should not
 * have to know which half of the renderer it lands in.
 *
 * ── WHAT IS AND IS NOT ANIMATABLE ──────────────────────────────────────────
 *
 * `audio.gain` is keyframable because `volume` re-evaluates per frame with
 * `eval=frame`. None of the processors here do: `acompressor`, `alimiter`,
 * `equalizer` and `pan` read their options once at graph build. So every param
 * on them reports `exportLane: 'baked'` and is resolved at the clip midpoint,
 * exactly like a shape's geometry. Saying so is the point — a threshold that
 * silently froze halfway through a duck is the kind of thing nobody hears
 * until the client does.
 */

import type { Effect, SangamDocument, Track } from '@sangam/formats';

/** Clamp helper: ffmpeg rejects out-of-range options with a graph error. */
function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function num(params: Effect['params'], key: string, fallback: number): number {
  const v = params[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/** Every effect type this module renders. Kept beside the builder it drives. */
export const AUDIO_EFFECT_TYPES = [
  'audio.gain',
  'audio.eq',
  'audio.compressor',
  'audio.limiter',
  'audio.pan',
] as const;

export function isAudioEffect(type: string): boolean {
  return (AUDIO_EFFECT_TYPES as readonly string[]).includes(type);
}

/**
 * One audio effect as ffmpeg filter steps. `audio.gain` is NOT here — it is
 * keyframable and its builder needs the document and a lead-in offset, so it
 * stays in `ffmpeg.ts` beside the clip chain that owns those.
 */
export function audioEffectSteps(effect: Effect): string[] {
  switch (effect.type) {
    case 'audio.eq': {
      // Three shelves and a bell, which is what a dialogue EQ actually is.
      // `bass`/`treble` are shelving filters and `equalizer` is a peaking one;
      // all three are LGPL ffmpeg built-ins with no extra library.
      const steps: string[] = [];
      const lowGain = clamp(num(effect.params, 'lowGain', 0), -24, 24);
      const midGain = clamp(num(effect.params, 'midGain', 0), -24, 24);
      const highGain = clamp(num(effect.params, 'highGain', 0), -24, 24);
      const lowFreq = clamp(num(effect.params, 'lowFreq', 120), 20, 1000);
      const midFreq = clamp(num(effect.params, 'midFreq', 1000), 100, 12000);
      const midQ = clamp(num(effect.params, 'midQ', 1), 0.1, 10);
      const highFreq = clamp(num(effect.params, 'highFreq', 8000), 1000, 20000);
      const highPass = clamp(num(effect.params, 'highPass', 0), 0, 500);
      // A high-pass first: rumble removed before anything boosts it.
      if (highPass > 0) steps.push(`highpass=f=${highPass.toFixed(1)}`);
      if (lowGain !== 0) steps.push(`bass=g=${lowGain.toFixed(2)}:f=${lowFreq.toFixed(1)}`);
      if (midGain !== 0) {
        steps.push(
          `equalizer=f=${midFreq.toFixed(1)}:t=q:w=${midQ.toFixed(3)}:g=${midGain.toFixed(2)}`,
        );
      }
      if (highGain !== 0) steps.push(`treble=g=${highGain.toFixed(2)}:f=${highFreq.toFixed(1)}`);
      return steps;
    }
    case 'audio.compressor': {
      // ffmpeg's acompressor takes threshold as a LINEAR amplitude, not dB,
      // and refuses anything below 0.000097. A user thinks in dB, so the
      // param is dB and the conversion happens here — the alternative is a
      // knob whose numbers mean nothing to anyone who has used a compressor.
      const thresholdDb = clamp(num(effect.params, 'threshold', -18), -60, 0);
      const ratio = clamp(num(effect.params, 'ratio', 4), 1, 20);
      const attack = clamp(num(effect.params, 'attack', 20), 0.01, 2000);
      const release = clamp(num(effect.params, 'release', 250), 0.01, 9000);
      const makeup = clamp(num(effect.params, 'makeup', 0), 0, 24);
      const knee = clamp(num(effect.params, 'knee', 2.8), 1, 8);
      const threshold = Math.max(0.000098, 10 ** (thresholdDb / 20));
      return [
        `acompressor=threshold=${threshold.toFixed(6)}:ratio=${ratio.toFixed(3)}:` +
          `attack=${attack.toFixed(3)}:release=${release.toFixed(3)}:` +
          `makeup=${(10 ** (makeup / 20)).toFixed(6)}:knee=${knee.toFixed(3)}`,
      ];
    }
    case 'audio.limiter': {
      const ceilingDb = clamp(num(effect.params, 'ceiling', -1), -24, 0);
      const attack = clamp(num(effect.params, 'attack', 5), 0.1, 80);
      const release = clamp(num(effect.params, 'release', 50), 1, 8000);
      return [
        `alimiter=limit=${(10 ** (ceilingDb / 20)).toFixed(6)}:` +
          `attack=${attack.toFixed(3)}:release=${release.toFixed(3)}:level=disabled`,
      ];
    }
    case 'audio.pan':
      return panSteps(num(effect.params, 'pan', 0));
    default:
      return [];
  }
}

/**
 * Constant-power stereo balance, -100 hard left to +100 hard right.
 *
 * `pan` rather than `stereotools`: it is a channel-matrix filter, present in
 * every LGPL build, and the coefficients are visible in the graph so a dump is
 * readable. Constant power (the sin/cos law) rather than linear, because a
 * linear pan loses 3 dB in the middle and a caption bed panned to centre would
 * quietly drop under the dialogue.
 */
export function panSteps(pan: number): string[] {
  const p = clamp(pan, -100, 100);
  if (p === 0) return [];
  // 0 → 45°, giving equal L/R; -100 → 0°, +100 → 90°.
  const theta = ((p + 100) / 200) * (Math.PI / 2);
  const l = Math.cos(theta) * Math.SQRT2;
  const r = Math.sin(theta) * Math.SQRT2;
  // `\\,` in the source is a literal `\,` in the string: ffmpeg splits filter
  // options on a bare comma, and `pan`'s channel spec is full of them. The
  // pipe separators inside the layout do not need escaping; the commas do not
  // appear here at all because each output channel is one term.
  return [`pan=stereo|c0=${l.toFixed(6)}*c0|c1=${r.toFixed(6)}*c1`];
}

/**
 * The chain a TRACK runs after its clips are summed: its effects, then its
 * fader, then its pan. Order is the mixer's, not ours — you process, then set
 * the level, then place it in the field.
 */
export function trackChainSteps(doc: SangamDocument, track: Track): string[] {
  const steps: string[] = [];
  for (const fxId of track.fx ?? []) {
    const effect = doc.effects[fxId];
    if (!effect) continue;
    steps.push(...audioEffectSteps(effect));
  }
  const gainDb = track.gainDb ?? 0;
  if (gainDb !== 0) steps.push(`volume=${(10 ** (gainDb / 20)).toFixed(6)}`);
  steps.push(...panSteps(track.pan ?? 0));
  return steps;
}

/**
 * Effects on a track that this renderer cannot apply, by name.
 *
 * A VIDEO effect dropped onto an audio track's `fx` is a real mistake somebody
 * will make (the op accepts any effect id), and rendering it as silence with
 * no word said is exactly the failure this project refuses.
 */
export function unrenderableTrackFx(doc: SangamDocument, track: Track): string[] {
  const bad: string[] = [];
  for (const fxId of track.fx ?? []) {
    const effect = doc.effects[fxId];
    if (!effect) continue;
    if (!isAudioEffect(effect.type)) bad.push(`${effect.id} (${effect.type})`);
  }
  return bad;
}

/**
 * Bus ids in an order where everything feeding a bus is built before it.
 *
 * A plain Kahn topological sort over `output` edges, restricted to buses
 * because only a bus can receive. It cannot fail on a cycle here — the cycle
 * is refused where the route is SET (`set_track_props`, `track.output_cycle`),
 * so by the time a document reaches the renderer the graph is a forest. Any
 * bus left over after the sort (which would mean a cycle slipped through an
 * old or hand-edited file) is appended, so the worst case is a mix in an odd
 * order rather than a lost track.
 */
export function routeOrder(seq: { tracks: readonly Track[] }): string[] {
  const buses = seq.tracks.filter((t) => t.bus === true).map((t) => t.id);
  const busSet = new Set<string>(buses);
  /** bus → the buses that feed it. */
  const feeders = new Map<string, string[]>();
  for (const id of buses) feeders.set(id, []);
  for (const t of seq.tracks) {
    if (t.output === undefined || !busSet.has(t.output)) continue;
    if (!busSet.has(t.id)) continue;
    feeders.get(t.output)!.push(t.id);
  }
  const order: string[] = [];
  const done = new Set<string>();
  let progress = true;
  while (progress) {
    progress = false;
    for (const id of buses) {
      if (done.has(id)) continue;
      if (!feeders.get(id)!.every((f) => done.has(f))) continue;
      order.push(id);
      done.add(id);
      progress = true;
    }
  }
  for (const id of buses) if (!done.has(id)) order.push(id);
  return order;
}
