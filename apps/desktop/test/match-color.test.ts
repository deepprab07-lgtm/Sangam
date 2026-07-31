// @vitest-environment node
/**
 * match_color host test (Doc 01 §4.5, "one-click AI color match"): the command
 * measures two shots and returns the Basic Correction that closes the gap. It
 * is deliberately ANALYSIS ONLY — the document must be untouched, so the
 * caller applies the params as an ordinary, editable color.basic effect.
 *
 * The same command backs the UI's "Match to reference" button and the MCP
 * match_color tool (the one-command-API rule).
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createHandlers, dispatchCommand, type CommandHandlers, type HostState } from '../src/host/handlers.ts';
import { isCommandError, type CommandMap, type CommandName } from '../src/shared/commands.ts';

const execFileAsync = promisify(execFile);

let workDir: string;
let state: HostState;
let handlers: CommandHandlers;
let warmClip: string;
let coldClip: string;

async function call<C extends CommandName>(
  cmd: C,
  args: CommandMap[C]['args'],
): Promise<CommandMap[C]['result']> {
  const res = await dispatchCommand(handlers, cmd, args);
  if (isCommandError(res)) {
    throw new Error(`${cmd} failed: ${res.error.code}: ${res.error.message}`);
  }
  return res as CommandMap[C]['result'];
}

async function ffmpeg(args: string[]): Promise<void> {
  await execFileAsync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
}

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'sangam-match-color-test-'));
  const warmSrc = join(workDir, 'warm.mp4');
  const coldSrc = join(workDir, 'cold.mp4');
  // The same picture graded two ways — a warm/bright hero shot and a cold,
  // dark, flat one that needs matching to it.
  await ffmpeg([
    '-f', 'lavfi', '-i', 'testsrc2=duration=3:size=320x180:rate=24',
    '-vf', 'colortemperature=temperature=3600,eq=brightness=0.06:contrast=1.25',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', warmSrc,
  ]);
  await ffmpeg([
    '-f', 'lavfi', '-i', 'testsrc2=duration=3:size=320x180:rate=24',
    '-vf', 'colortemperature=temperature=9500,eq=brightness=-0.10:contrast=0.8:saturation=0.7',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', coldSrc,
  ]);

  state = { session: null };
  handlers = createHandlers(state);
  await call('create_project', {
    directory: join(workDir, 'project'),
    name: 'Match Color Test',
    width: 320,
    height: 180,
    fps: 24,
  });
  const warmMedia = await call('import_media', { path: warmSrc });
  const coldMedia = await call('import_media', { path: coldSrc });

  const track = await call('apply_edits', { ops: [{ op: 'add_track', kind: 'video' }], description: 'V1' });
  const trackId = track.results![0]!.created[0]!;
  const edits = await call('apply_edits', {
    ops: [
      { op: 'add_clip', track: trackId, media: coldMedia.mediaId, start: 0, dur: 2 },
      { op: 'add_clip', track: trackId, media: warmMedia.mediaId, start: 2, dur: 2 },
    ],
    description: 'two shots to match',
  });
  expect(edits.ok).toBe(true);
  const summary = await call('get_summary', {});
  const clips = summary.tracks[0]!.clips;
  coldClip = clips[0]!.id;
  warmClip = clips[1]!.id;
}, 120_000);

afterAll(async () => {
  if (workDir) await rm(workDir, { recursive: true, force: true });
});

describe('match_color', () => {
  it('returns color.basic params that warm and brighten the cold shot, with reasons', async () => {
    const res = await call('match_color', { clipId: coldClip, referenceClipId: warmClip });
    expect(res.params.temperature).toBeGreaterThan(0);
    expect(res.params.exposure).toBeGreaterThan(0);
    expect(res.explain).toHaveLength(5);
    expect(res.explain[0]).toMatch(/Temperature/);
    // Sampled at each clip's midpoint by default.
    expect(res.atSeconds).toBeCloseTo(1, 3);
    expect(res.referenceAtSeconds).toBeCloseTo(3, 3);
    expect(res.reference['meanLuma']).toBeGreaterThan(res.target['meanLuma']!);
  }, 60_000);

  it('is symmetric: matching the warm shot to the cold one cools it down', async () => {
    const res = await call('match_color', { clipId: warmClip, referenceClipId: coldClip });
    expect(res.params.temperature).toBeLessThan(0);
    expect(res.params.exposure).toBeLessThan(0);
  }, 60_000);

  it('never touches the document — the caller applies the params', async () => {
    const before = await call('get_summary', {});
    const seqBefore = (await call('poll_state', {})).seq;
    await call('match_color', { clipId: coldClip, referenceClipId: warmClip });
    const after = await call('get_summary', {});
    expect(after.tracks[0]!.clips[0]!.fxCount).toBe(before.tracks[0]!.clips[0]!.fxCount);
    expect((await call('poll_state', {})).seq).toBe(seqBefore);
  }, 60_000);

  it('the returned params apply cleanly as a normal, editable color.basic effect', async () => {
    const res = await call('match_color', { clipId: coldClip, referenceClipId: warmClip });
    const applied = await call('apply_edits', {
      ops: [{ op: 'add_effect', clip: coldClip, type: 'color.basic', params: { ...res.params } }],
      description: 'match color',
    });
    expect(applied.ok).toBe(true);
    const summary = await call('get_summary', {});
    expect(summary.tracks[0]!.clips[0]!.fxCount).toBe(1);
    // …and the frame server can still render it.
    const frame = await call('get_frame', { at: 1, width: 160 });
    expect(frame.widthPx).toBe(160);
  }, 60_000);

  it('reports machine-readable errors instead of throwing', async () => {
    const missing = await dispatchCommand(handlers, 'match_color', {
      clipId: 'c_nope',
      referenceClipId: warmClip,
    });
    expect(isCommandError(missing) && missing.error.code).toBe('not_found');

    const noReference = await dispatchCommand(handlers, 'match_color', { clipId: coldClip });
    expect(isCommandError(noReference) && noReference.error.code).toBe('bad_args');
  }, 60_000);
});
