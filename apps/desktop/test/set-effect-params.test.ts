// @vitest-environment node
/**
 * set_effect_params host test (src/shared/commands.ts + src/host/handlers.ts):
 * the small additive command the Color workspace uses to update an existing
 * color.basic / key.ultra effect in place, since apply_edits has add_effect
 * (first-create) but no "replace effect params" op and no remove_effect.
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
let projectDir: string;
let sourceMp4: string;
let state: HostState;
let handlers: CommandHandlers;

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

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'sangam-set-effect-params-test-'));
  projectDir = join(workDir, 'project');
  sourceMp4 = join(workDir, 'source.mp4');

  await execFileAsync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=duration=2:size=320x180:rate=24',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-pix_fmt', 'yuv420p',
    sourceMp4,
  ]);

  state = { session: null };
  handlers = createHandlers(state);

  await call('create_project', { directory: projectDir, name: 'Effect Params Test', width: 320, height: 180, fps: 24 });
}, 60_000);

afterAll(async () => {
  if (workDir) await rm(workDir, { recursive: true, force: true });
});

describe('set_effect_params', () => {
  let clipId: string;
  let effectId: string;

  it('rejects an unknown effectId', async () => {
    const res = await dispatchCommand(handlers, 'set_effect_params', {
      effectId: 'fx_does_not_exist',
      params: { temperature: 10 },
    });
    expect(isCommandError(res)).toBe(true);
    if (isCommandError(res)) expect(res.error.code).toBe('not_found');
  });

  it('sets up a clip with a color.basic effect', async () => {
    const imported = await call('import_media', { path: sourceMp4 });
    const track = await call('apply_edits', { ops: [{ op: 'add_track', kind: 'video' }], description: 'V1' });
    const trackId = track.results![0]!.created[0]!;
    const clip = await call('apply_edits', {
      ops: [{ op: 'add_clip', track: trackId, media: imported.mediaId, start: 0 }],
      description: 'lay clip',
    });
    clipId = clip.results![0]!.created[0]!;

    const before = await call('apply_edits', {
      ops: [{ op: 'add_effect', clip: clipId, type: 'color.basic', params: { temperature: 5, tint: 0, exposure: 0, contrast: 0, saturation: 0 } }],
      description: 'add color.basic',
    });
    expect(before.ok).toBe(true);
    effectId = before.results![0]!.created[0]!;
    expect(effectId).toMatch(/^fx_/);
  }, 30_000);

  it('updates the effect params in place — summary/doc reflect the new values', async () => {
    const seqBefore = (await call('poll_state', {})).seq;

    const res = await call('set_effect_params', {
      effectId,
      params: { temperature: 42, tint: -8, exposure: 1.5, contrast: 20, saturation: -10 },
    });
    expect(res.ok).toBe(true);

    // seq bumps (set_effect_params is a MUTATING_COMMANDS entry).
    const seqAfter = (await call('poll_state', {})).seq;
    expect(seqAfter).toBeGreaterThan(seqBefore);

    // Read the persisted document back and confirm params landed, and that
    // no duplicate effect was created (the clip still has exactly one fx).
    const preview = await call('read_preview_file', { path: 'project.sangam' });
    const doc = JSON.parse(Buffer.from(preview.base64, 'base64').toString('utf8')) as {
      clips: Record<string, { fx: string[] }>;
      effects: Record<string, { type: string; params: Record<string, unknown> }>;
    };
    expect(doc.clips[clipId]!.fx).toEqual([effectId]);
    const effect = doc.effects[effectId]!;
    expect(effect.type).toBe('color.basic');
    expect(effect.params['temperature']).toBe(42);
    expect(effect.params['tint']).toBe(-8);
    expect(effect.params['exposure']).toBe(1.5);
    expect(effect.params['contrast']).toBe(20);
    expect(effect.params['saturation']).toBe(-10);

    // The summary's fxCount still reflects one effect on the clip.
    const summary = await call('get_summary', {});
    const trk = summary.tracks.find((t) => t.clips.some((c) => c.id === clipId));
    const summarizedClip = trk?.clips.find((c) => c.id === clipId);
    expect(summarizedClip?.fxCount).toBe(1);
  }, 30_000);

  it('invalid effectId on a live project still returns a not_found envelope, not a throw', async () => {
    const res = await dispatchCommand(handlers, 'set_effect_params', {
      effectId: 'fx_nope',
      params: { tolerance: 50 },
    });
    expect(isCommandError(res)).toBe(true);
    if (isCommandError(res)) expect(res.error.code).toBe('not_found');
  });
});
