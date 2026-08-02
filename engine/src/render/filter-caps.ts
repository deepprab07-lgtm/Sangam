/**
 * Which ffmpeg filters this build actually has — and what to do about the ones
 * it does not.
 *
 * WHY THIS EXISTS. A filter that is missing does not degrade. ffmpeg fails to
 * parse the whole filtergraph and the render dies, so ONE unavailable filter
 * takes down a frame that was otherwise fine. That is how `color.basic` came to
 * render for nobody: it emitted `eq`, which libavfilter compiles in only under
 * `--enable-gpl`, and Doc 02 §7 forbids GPL in the shipped binary. It worked
 * perfectly for every developer, because a developer's PATH ffmpeg is a GPL
 * build. Four effects were caught that way on 2 Aug 2026.
 *
 * The replacements are done. This is the net for the next one: an effect
 * DECLARES the filter it cannot live without, and if this build does not have
 * it the effect emits nothing and is recorded, instead of killing the picture.
 *
 * FAIL-OPEN ON PURPOSE. Until `applyFilterCaps()` has run, `filterMissing()`
 * answers false for everything. A process that never probed — a unit test, a
 * one-shot script — behaves exactly as it did before this file existed. The
 * alternative, treating "unknown" as "missing", would silently disable effects
 * in every context that forgot to probe, which is a worse failure than the one
 * being fixed.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ffmpegBin } from './bin.js';

const run = promisify(execFile);

/** Null until probed. A Set, so a lookup is not a regex over 40 kB of text. */
let available: Set<string> | null = null;

/** Effects that asked for a filter this build does not have, and which one. */
const DECLINED = new Map<string, string>();

/**
 * Ask ffmpeg what it has, once. Safe to call repeatedly; the answer cannot
 * change while the process runs and `-filters` is not cheap enough to pay per
 * frame.
 */
export async function applyFilterCaps(): Promise<Set<string>> {
  if (available !== null) return available;
  const found = new Set<string>();
  try {
    const { stdout } = await run(ffmpegBin(), ['-hide_banner', '-filters'], {
      maxBuffer: 1024 * 1024 * 8,
    });
    for (const line of stdout.split('\n')) {
      // " T.C name   V->V  description" — flags, then the name.
      const m = /^\s*[TSC.]{3}\s+(\S+)\s/.exec(line);
      if (m !== null) found.add(m[1]!);
    }
  } catch {
    // A build we cannot interrogate stays unprobed rather than being recorded
    // as having nothing: claiming every filter is missing would disable the
    // whole effect library on a transient spawn failure.
    return available ?? new Set<string>();
  }
  available = found;
  return available;
}

/** True only when we have PROBED and the filter is genuinely absent. */
export function filterMissing(name: string): boolean {
  return available !== null && !available.has(name);
}

/** Record that `effectType` was skipped for want of `filter`. */
export function noteDeclinedEffect(effectType: string, filter: string): void {
  DECLINED.set(effectType, filter);
}

/**
 * Effects skipped so far, as `type → filter`. Read by `check_health` so the
 * app can say WHICH effect is unavailable and WHY, rather than leaving a user
 * to notice that a slider does nothing.
 */
export function declinedEffects(): Record<string, string> {
  return Object.fromEntries(DECLINED);
}

/** Tests and the health check only. */
export function setFilterCaps(names: readonly string[] | null): void {
  available = names === null ? null : new Set(names);
  DECLINED.clear();
}
