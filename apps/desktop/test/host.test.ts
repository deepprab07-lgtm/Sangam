// @vitest-environment node
/**
 * Engine host tests: drive the command handler map directly (no HTTP) through
 * the same wire shapes the UI uses, then one HTTP smoke test against
 * dev-server.ts on an ephemeral port.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import type { TimelineSummary } from '@sangam/engine';
import { createHandlers, dispatchCommand, type CommandHandlers, type HostState } from '../src/host/handlers.ts';
import { startDevServer } from '../src/host/dev-server.ts';
import { isCommandError, type CommandMap, type CommandName } from '../src/shared/commands.ts';

const execFileAsync = promisify(execFile);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let workDir: string;
let projectDir: string;
let sourceMp4: string;
let state: HostState;
let handlers: CommandHandlers;

/** Typed call that throws on error envelopes — for the happy paths. */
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
  workDir = await mkdtemp(join(tmpdir(), 'sangam-host-test-'));
  projectDir = join(workDir, 'project');
  sourceMp4 = join(workDir, 'source.mp4');

  // 4s moving test pattern with a sine tone.
  await execFileAsync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=duration=4:size=640x360:rate=30',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4:sample_rate=48000',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-shortest', sourceMp4,
  ]);

  state = { session: null };
  handlers = createHandlers(state);
}, 60_000);

afterAll(async () => {
  if (workDir) await rm(workDir, { recursive: true, force: true });
});

describe('engine host handlers', () => {
  let mediaId: string;
  let trackId: string;
  let clipId: string;

  it('rejects commands before any project is open', async () => {
    const res = await dispatchCommand(handlers, 'get_summary', {});
    expect(isCommandError(res)).toBe(true);
    if (isCommandError(res)) expect(res.error.code).toBe('no_project');
  });

  it('creates a project and makes it active', async () => {
    const created = await call('create_project', {
      directory: projectDir,
      name: 'Host Test',
      width: 640,
      height: 360,
      fps: 30,
    });
    expect(created.projectId).toMatch(/^proj_/);
    expect(created.directory).toBe(projectDir);
    expect(state.session).not.toBeNull();
  }, 30_000);

  it('imports media (copy defaults to true → file lands in media/)', async () => {
    const imported = await call('import_media', { path: sourceMp4 });
    mediaId = imported.mediaId;
    expect(mediaId).toMatch(/^m_/);
    expect(imported.kind).toBe('video');
    expect(imported.durationSeconds).toBeGreaterThan(3.5);
    expect(imported.durationSeconds).toBeLessThan(4.5);

    const listed = await call('list_media', {});
    expect(listed.media).toHaveLength(1);
    const item = listed.media[0]!;
    expect(item.id).toBe(mediaId);
    expect(item.hasAudio).toBe(true);
    expect(item.width).toBe(640);
    expect(item.path.startsWith(join(projectDir, 'media'))).toBe(true);
  }, 30_000);

  it('applies edits: add_track then add_clip, with auto-snapshots', async () => {
    const trackRes = await call('apply_edits', {
      ops: [{ op: 'add_track', kind: 'video' }],
      description: 'add V1',
    });
    expect(trackRes.ok).toBe(true);
    expect(trackRes.autoSnapshotId).toMatch(/^snap_/);
    trackId = trackRes.results![0]!.created[0]!;
    expect(trackId).toMatch(/^t_/);

    const clipRes = await call('apply_edits', {
      ops: [{ op: 'add_clip', track: trackId, media: mediaId, start: 0 }],
      description: 'lay the clip',
    });
    expect(clipRes.ok).toBe(true);
    clipId = clipRes.results![0]!.created[0]!;
    expect(clipId).toMatch(/^c_/);
  }, 30_000);

  it('summarizes the timeline: 1 track, 1 clip, ~4s', async () => {
    const summary = await call('get_summary', {});
    expect(summary.name).toBe('Host Test');
    expect(summary.mediaCount).toBe(1);
    expect(summary.tracks).toHaveLength(1);
    expect(summary.tracks[0]!.clipCount).toBe(1);
    expect(summary.tracks[0]!.clips[0]!.id).toBe(clipId);
    expect(summary.durationSeconds).toBeGreaterThan(3.5);
    expect(summary.durationSeconds).toBeLessThan(4.5);
  }, 15_000);

  it('renders a real PNG via get_frame', async () => {
    const frame = await call('get_frame', { at: 1, width: 320 });
    expect(frame.widthPx).toBe(320);
    expect(frame.heightPx).toBeGreaterThan(0);
    expect(frame.atSeconds).toBeCloseTo(1, 2);
    const png = Buffer.from(frame.pngBase64, 'base64');
    expect(png.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
  }, 30_000);

  /**
   * The whole point of the passthrough: in live mode the app and Claude share
   * one document, so OPENING a sequence moves the user's workspace under them.
   * Reading or rendering another one must therefore be possible WITHOUT
   * opening it — otherwise "how long is the 9:16 version?" costs the user
   * their place.
   */
  it('describes, renders and hands off another sequence without opening it', async () => {
    const made = await call('apply_edits', {
      ops: [{ op: 'create_sequence', name: 'Short', width: 360, height: 640, activate: false }],
      description: 'add a 9:16 sequence',
    });
    expect(made.ok).toBe(true);
    const before = await call('get_summary', {});

    const other = await call('get_summary', { sequence: 'Short' });
    expect(other.sequenceName).toBe('Short');
    expect(other.settings.width).toBe(360);
    expect(other.tracks).toHaveLength(0);

    // 360x640 asked for, 320 wide requested → the OTHER sequence's aspect.
    const frame = await call('get_frame', { at: 0, width: 320, sequence: 'Short' });
    expect(frame.heightPx).toBeGreaterThan(frame.widthPx);
    expect(Buffer.from(frame.pngBase64, 'base64').subarray(0, 8).equals(PNG_MAGIC)).toBe(true);

    const otio = await call('export_otio', { fileName: 'short.otio', sequence: 'Short' });
    expect(otio.fileName).toBe('short.otio');

    // Nothing switched: the open timeline is still the one the user was on.
    const after = await call('get_summary', {});
    expect(after.sequenceId).toBe(before.sequenceId);
    expect(after.tracks[0]!.clips[0]!.id).toBe(clipId);
  }, 60_000);

  it('returns {error: {code: "bad_op"}} for an invalid wire op', async () => {
    const res = await dispatchCommand(handlers, 'apply_edits', {
      ops: [{ op: 'explode_timeline' }],
    });
    expect(isCommandError(res)).toBe(true);
    if (isCommandError(res)) {
      expect(res.error.code).toBe('bad_op');
      expect(res.error.issues).toBeDefined();
    }
  });

  it('returns ok:false with issues for a valid op that breaks a rule', async () => {
    const res = await call('apply_edits', {
      ops: [{ op: 'add_clip', track: 't_does_not_exist', media: mediaId, start: 0 }],
      description: 'bad edit',
    });
    expect(res.ok).toBe(false);
    expect(res.issues![0]!.code).toBe('ref.missing_track');
    // The failed batch must not have touched the document.
    const summary = await call('get_summary', {});
    expect(summary.tracks[0]!.clipCount).toBe(1);
  });

  it('rejects an unknown command', async () => {
    const res = await dispatchCommand(handlers, 'sudo_rm_rf', {});
    expect(isCommandError(res)).toBe(true);
    if (isCommandError(res)) expect(res.error.code).toBe('unknown_command');
  });

  it('undoes the last change', async () => {
    const second = await call('apply_edits', {
      ops: [{ op: 'add_clip', track: trackId, media: mediaId, start: 10 }],
      description: 'second clip at 10s',
    });
    expect(second.ok).toBe(true);
    const grown = await call('get_summary', {});
    expect(grown.durationSeconds).toBeGreaterThan(13);

    const undone = await call('undo', {});
    expect(undone.ok).toBe(true);
    const summary = await call('get_summary', {});
    expect(summary.durationSeconds).toBeLessThan(4.5);
    expect(summary.tracks[0]!.clipCount).toBe(1);
  });

  it('serves project files via read_preview_file and rejects traversal', async () => {
    const relative = join('media', basename(sourceMp4));
    const served = await call('read_preview_file', { path: relative });
    expect(served.mimeType).toBe('video/mp4');
    expect(served.base64.length).toBeGreaterThan(1000);

    for (const evil of ['../source.mp4', '..', join('media', '..', '..', 'source.mp4'), '/etc/hostname']) {
      const res = await dispatchCommand(handlers, 'read_preview_file', { path: evil });
      expect(isCommandError(res), `expected rejection for ${evil}`).toBe(true);
      if (isCommandError(res)) expect(res.error.code).toBe('path_outside_project');
    }
  });

  it('renders and caches a media poster frame', async () => {
    const thumb = await call('get_media_thumbnail', { mediaId, width: 160 });
    const png = Buffer.from(thumb.pngBase64, 'base64');
    expect(png.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
    expect(thumb.widthPx).toBe(160);
    // scale=-2 keeps the 16:9 source aspect rather than the sequence's.
    expect(thumb.heightPx).toBe(90);
    // Default poster time is a sixth of the way in, not frame zero.
    expect(thumb.atSeconds).toBeGreaterThan(0);

    const cached = await readdir(join(projectDir, 'cache', 'thumbs'));
    expect(cached.some((f) => f.startsWith(mediaId) && f.endsWith('.png'))).toBe(true);

    // Second call hits the cache and must return byte-identical output.
    const again = await call('get_media_thumbnail', { mediaId, width: 160 });
    expect(again.pngBase64).toBe(thumb.pngBase64);
  }, 30_000);

  it('refuses a poster frame for media with no video stream', async () => {
    const res = await dispatchCommand(handlers, 'get_media_thumbnail', { mediaId: 'm_nope' });
    expect(isCommandError(res)).toBe(true);
    if (isCommandError(res)) expect(res.error.code).toBe('not_found');
  });

  /* ------------------------------------------------------------------ */
  /* Doc 02 §6.1 gaps: selection, source-level vision, the escape hatch   */
  /* ------------------------------------------------------------------ */

  it('holds the selection the UI reports, and never invents one', async () => {
    // Fresh host, nothing reported yet.
    const empty = await call('get_selection', {});
    expect(empty.hasSelection).toBe(false);
    expect(empty.playheadSeconds).toBeNull();
    expect(empty.reportedSecondsAgo).toBeNull();
    expect(empty.note).toMatch(/has not reported/);

    await call('set_selection', {
      selectedClipIds: [clipId],
      playheadSeconds: 1.25,
      workspace: 'edit',
      sourceMediaId: mediaId,
    });
    const selected = await call('get_selection', {});
    expect(selected.hasSelection).toBe(true);
    expect(selected.selectedClipIds).toEqual([clipId]);
    expect(selected.clips[0]).toMatchObject({ id: clipId, track: trackId, media: mediaId });
    expect(selected.clips[0]!.label).toBe(basename(sourceMp4));
    expect(selected.playheadSeconds).toBe(1.25);
    expect(selected.workspace).toBe('edit');
    expect(selected.sourceMediaId).toBe(mediaId);
    expect(selected.reportedSecondsAgo).not.toBeNull();

    // Selection is VIEW state: reporting it is not a document mutation.
    const before = state.seq ?? 0;
    await call('set_selection', { selectedClipIds: [], playheadSeconds: 2 });
    expect(state.seq ?? 0).toBe(before);
    const cleared = await call('get_selection', {});
    expect(cleared.hasSelection).toBe(false);
    expect(cleared.playheadSeconds).toBe(2);

    // A clip that no longer exists is reported stale, not silently dropped.
    await call('set_selection', { selectedClipIds: ['c_ghost'], playheadSeconds: 0 });
    const stale = await call('get_selection', {});
    expect(stale.hasSelection).toBe(false);
    expect(stale.staleClipIds).toEqual(['c_ghost']);
    expect(stale.note).toMatch(/no longer exist/);

    await call('set_selection', { selectedClipIds: [clipId], playheadSeconds: 1 });
  });

  it('renders a clip filmstrip and a clip waveform, and counts them as agent vision', async () => {
    const beforeVision = state.visionSeq ?? 0;
    const strip = await call('get_clip_thumbnails', { clipId, count: 3, tileWidth: 96 });
    const png = Buffer.from(strip.pngBase64, 'base64');
    expect(png.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
    expect(strip.widthPx).toBe(3 * 96);
    expect(strip.tiles).toHaveLength(3);
    // Both clocks, ascending, inside the clip.
    expect(strip.tiles[0]!.sourceSeconds).toBeLessThan(strip.tiles[2]!.sourceSeconds);
    expect(strip.tiles[0]!.timelineSeconds).toBeGreaterThanOrEqual(0);
    expect(strip.clipId).toBe(clipId);

    const wave = await call('get_waveform_image', { clipId, width: 320, height: 48 });
    expect(Buffer.from(wave.pngBase64, 'base64').subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
    expect(wave.widthPx).toBe(320);

    // Both raise the "Claude is viewing this" signal…
    expect(state.visionSeq ?? 0).toBe(beforeVision + 2);

    // …while the UI's own bin/timeline pictures deliberately do not.
    const quiet = state.visionSeq ?? 0;
    await call('get_media_thumbnail', { mediaId, width: 120 });
    await call('get_waveform', { mediaId, width: 200, height: 32 });
    expect(state.visionSeq ?? 0).toBe(quiet);
  }, 60_000);

  it('refuses a filmstrip of something with no footage, with a code', async () => {
    const missing = await dispatchCommand(handlers, 'get_clip_thumbnails', { clipId: 'c_ghost' });
    expect(isCommandError(missing)).toBe(true);
    if (isCommandError(missing)) expect(missing.error.code).toBe('not_found');

    const neither = await dispatchCommand(handlers, 'get_clip_thumbnails', {});
    expect(isCommandError(neither)).toBe(true);
    if (isCommandError(neither)) expect(neither.error.code).toBe('bad_args');
  });

  it('run_script is off per project until a human writes the permission file', async () => {
    const refused = await dispatchCommand(handlers, 'run_script', {
      steps: [{ cmd: 'get_summary' }],
    });
    expect(isCommandError(refused)).toBe(true);
    if (isCommandError(refused)) {
      expect(refused.error.code).toBe('run_script.disabled');
      const detail = refused.error.issues as { enable: { file: string } };
      expect(detail.enable.file).toBe(join(projectDir, 'sangam.permissions.json'));
    }
  });

  it('run_script composes allow-listed commands with forward references', async () => {
    const permission = join(projectDir, 'sangam.permissions.json');
    await writeFile(permission, JSON.stringify({ runScript: { enabled: true } }));
    try {
      const beforeSeq = state.seq ?? 0;
      const outcome = await call('run_script', {
        description: 'a track and a clip on it, in one call',
        steps: [
          { cmd: 'apply_edits', as: 'track', args: { ops: [{ op: 'add_track', kind: 'video' }] } },
          {
            cmd: 'apply_edits',
            args: {
              ops: [
                { op: 'add_clip', track: '${track.results.0.created.0}', media: mediaId, start: 0, dur: 1 },
              ],
            },
          },
        ],
      });
      expect(outcome.ok).toBe(true);
      expect(outcome.steps).toHaveLength(2);
      // One rollback point for the whole script, on top of each batch's own.
      expect(outcome.autoSnapshotId).toMatch(/^snap_/);
      // Mutating steps run through the WRAPPED handlers, so the user's UI
      // refreshes exactly as it would for a tool call: two mutations, two bumps.
      expect(state.seq ?? 0).toBe(beforeSeq + 2);

      const summary = await call('get_summary', {});
      const created = (outcome.steps[0]!.result as { results: Array<{ created: string[] }> }).results[0]!
        .created[0]!;
      expect(summary.tracks.find((t) => t.id === created)?.clipCount).toBe(1);

      // Off the allow-list = refused before anything runs.
      const denied = await dispatchCommand(handlers, 'run_script', {
        steps: [{ cmd: 'read_preview_file', args: { path: 'project.sangam' } }],
      });
      expect(isCommandError(denied)).toBe(true);
      if (isCommandError(denied)) expect(denied.error.code).toBe('run_script.command_not_allowed');

      // No recursion: the escape hatch cannot call itself.
      const recursive = await dispatchCommand(handlers, 'run_script', {
        steps: [{ cmd: 'run_script', args: { steps: [{ cmd: 'get_summary' }] } }],
      });
      expect(isCommandError(recursive)).toBe(true);

      // A failing step stops the script and says which one.
      const stopped = await call('run_script', {
        steps: [
          { cmd: 'get_summary' },
          { cmd: 'apply_edits', args: { ops: [{ op: 'add_clip', track: 't_nope', media: mediaId, start: 0 }] } },
          { cmd: 'get_summary' },
        ],
      });
      expect(stopped.ok).toBe(false);
      expect(stopped.failedStep).toBe(1);
      expect(stopped.steps).toHaveLength(2);
    } finally {
      await rm(permission, { force: true });
    }
  }, 60_000);

  it('reports health', async () => {
    const health = await call('check_health', {});
    expect(health.ffmpeg).toContain('ffmpeg');
    expect(health.node).toBe(process.version);
    expect(health.project).toBe(projectDir);
    expect(typeof health.aiWorker).toBe('boolean');
  }, 30_000);
});

describe('LUTs + export options', () => {
  it('imports a .cube LUT into <project>/luts/ and lists it', async () => {
    const cube = 'LUT_3D_SIZE 2\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n';
    const imported = await call('import_lut', {
      fileName: 'my look.cube',
      base64: Buffer.from(cube, 'utf8').toString('base64'),
    });
    expect(imported.fileName).toBe('my look.cube');
    expect(basename(imported.path)).toBe('my look.cube');
    expect(imported.path).toContain(join(projectDir, 'luts'));

    // Same name imports never overwrite — they uniquify like media imports.
    const again = await call('import_lut', {
      fileName: 'my look.cube',
      base64: Buffer.from(cube, 'utf8').toString('base64'),
    });
    expect(again.fileName).toBe('my look_2.cube');

    const listed = await call('list_luts', {});
    expect(listed.luts.map((l) => l.fileName)).toEqual(['my look.cube', 'my look_2.cube']);
  });

  it('rejects non-.cube uploads and junk content', async () => {
    const notCube = await dispatchCommand(handlers, 'import_lut', {
      fileName: 'virus.exe',
      base64: Buffer.from('MZ').toString('base64'),
    });
    expect(isCommandError(notCube)).toBe(true);

    const junk = await dispatchCommand(handlers, 'import_lut', {
      fileName: 'junk.cube',
      base64: Buffer.from('\x00\x01\x02 not a lut').toString('base64'),
    });
    expect(isCommandError(junk)).toBe(true);
  });

  it('reports export encoder capabilities (x264 present wherever ffmpeg is)', async () => {
    const caps = await call('get_export_capabilities', {});
    expect(caps.encoders.x264).toBe(true);
    expect(typeof caps.encoders.h264_nvenc).toBe('boolean');
    expect(typeof caps.encoders.vp9).toBe('boolean');
  });

  it('validates start_export option shapes before queueing', async () => {
    const badFps = await dispatchCommand(handlers, 'start_export', { fps: -1 });
    expect(isCommandError(badFps)).toBe(true);
    const badBitrate = await dispatchCommand(handlers, 'start_export', { videoBitrateKbps: 2.5 });
    expect(isCommandError(badBitrate)).toBe(true);
  });

  it('exports with format/fps/bitrate options end to end', async () => {
    const started = await call('start_export', {
      fileName: 'options.mkv',
      format: 'mkv',
      fps: 60,
      videoBitrateKbps: 600,
      audioChannels: 1,
      overwrite: true,
    });
    let status = await call('get_job_status', { jobId: started.jobId });
    for (let i = 0; i < 200 && (status.state === 'queued' || status.state === 'running'); i++) {
      await new Promise((r) => setTimeout(r, 250));
      status = await call('get_job_status', { jobId: started.jobId });
    }
    expect(status.state).toBe('done');
    const result = status.result as { outputPath: string };
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', result.outputPath,
    ]);
    const probed = JSON.parse(stdout) as {
      format?: { format_name?: string };
      streams?: Array<{ codec_type?: string; r_frame_rate?: string; channels?: number }>;
    };
    expect(probed.format?.format_name).toContain('matroska');
    expect(probed.streams?.find((s) => s.codec_type === 'video')?.r_frame_rate).toBe('60/1');
    expect(probed.streams?.find((s) => s.codec_type === 'audio')?.channels).toBe(1);
  }, 120_000);
});

describe('interchange, templates and ducking — Doc 01 §6, reachable from the app', () => {
  it('export_otio writes a real .otio, names every drop, and never clobbers', async () => {
    // A grade and a crop are exactly the things OTIO cannot carry.
    const clip = (await call('get_summary', {})).tracks.flatMap((t) => t.clips)[0];
    expect(clip).toBeDefined();
    await call('apply_edits', {
      ops: [{ op: 'add_effect', clip: clip!.id, type: 'color.basic', params: { saturation: 25 } }],
    });

    const first = await call('export_otio', { fileName: 'handoff.otio' });
    expect(first.fileName).toBe('handoff.otio');
    expect(first.roundTrip).toBe(false);
    expect(first.dropped.map((d) => d.kind)).toContain('effects');
    for (const drop of first.dropped) {
      expect(drop.count).toBeGreaterThan(0);
      expect(drop.detail.length).toBeGreaterThan(0);
    }
    const parsed = JSON.parse(await readFile(first.path, 'utf8')) as Record<string, unknown>;
    expect(parsed['OTIO_SCHEMA']).toBe('Timeline.1');

    // Second click: uniquified, not overwritten — the .otio somebody already
    // sent an editor must survive.
    const second = await call('export_otio', { fileName: 'handoff.otio' });
    expect(second.fileName).toBe('handoff_2.otio');

    // The timebase is the caller's choice.
    const ms = await call('export_otio', { fileName: 'ms.otio', rate: 1000 });
    const msDoc = JSON.parse(await readFile(ms.path, 'utf8')) as {
      tracks: { children: Array<{ children?: Array<{ source_range?: { duration: { rate: number } } }> }> };
    };
    const rate = msDoc.tracks.children[0]?.children?.[0]?.source_range?.duration.rate;
    expect(rate).toBe(1000);

    const bad = await dispatchCommand(handlers, 'export_otio', { fileName: '../escape.otio' });
    expect(isCommandError(bad)).toBe(true);
  }, 30_000);

  it('create_template → list_templates → instantiate_template through apply_edits', async () => {
    // Build a design worth templating: a title layer on its own track.
    const track = await call('apply_edits', { ops: [{ op: 'add_track', kind: 'video' }] });
    const titleTrack = track.results?.[0]?.created[0];
    expect(titleTrack).toBeDefined();
    const title = await call('apply_edits', {
      ops: [
        {
          op: 'add_text_clip',
          track: titleTrack!,
          start: 0.5,
          text: 'Namaste dosto',
          fontSize: 64,
          color: '0xE5484D',
        },
      ],
    });
    const titleClip = (title.results?.[0]?.created ?? []).find((id) => id.startsWith('c_'));
    expect(titleClip).toBeDefined();

    const created = await call('create_template', {
      clips: [titleClip!],
      name: 'Host Lower Third',
      description: 'from the host test',
    });
    expect(created.fileName).toBe('host-lower-third.sgt');
    expect(created.path).toContain(join(projectDir, 'templates'));
    // The design's own copy and colour became slots.
    expect(created.slots.some((s) => s.kind === 'text' && s.default === 'Namaste dosto')).toBe(true);
    expect(created.slots.some((s) => s.kind === 'color')).toBe(true);
    // A template carries NO media: nothing about the source file travels.
    const onDisk = await readFile(created.path, 'utf8');
    expect(onDisk).not.toContain('source.mp4');

    const listed = await call('list_templates', {});
    const entry = listed.templates.find((t) => t.fileName === created.fileName);
    expect(entry?.name).toBe('Host Lower Third');
    expect(entry?.slots.length).toBe(created.slots.length);
    expect(listed.invalid).toEqual([]);

    // The whole point: the op carries a NAME, not the design.
    const textKey = created.slots.find((s) => s.kind === 'text')!.key;
    const colorKey = created.slots.find((s) => s.kind === 'color')!.key;
    const applied = await call('apply_edits', {
      ops: [
        {
          op: 'instantiate_template',
          template: 'Host Lower Third',
          at: 2,
          values: { [textKey]: 'Kya scene hai', [colorKey]: '0x7BC67E' },
        },
      ],
      description: 'instantiate by name',
    });
    expect(applied.ok).toBe(true);

    const doc = JSON.parse(await readFile(join(projectDir, 'project.sangam'), 'utf8')) as {
      effects: Record<string, { type: string; params: Record<string, unknown> }>;
    };
    const drawn = Object.values(doc.effects).filter((e) => e.type === 'text.basic');
    expect(drawn.some((e) => e.params['text'] === 'Kya scene hai')).toBe(true);
    expect(drawn.some((e) => e.params['color'] === '0x7BC67E')).toBe(true);
    // No template-namespace id ever reaches the document.
    for (const prefix of ['tt_', 'tc_', 'tfx_', 'tan_', 'ttr_', 'sl_', 'sgt_']) {
      expect(JSON.stringify(doc).includes(`"${prefix}`)).toBe(false);
    }

    // An unknown reference lists what IS there — the discovery path.
    const unknown = await dispatchCommand(handlers, 'apply_edits', {
      ops: [{ op: 'instantiate_template', template: 'nope', at: 0 }],
    });
    expect(isCommandError(unknown)).toBe(true);
    if (isCommandError(unknown)) {
      expect(unknown.error.code).toBe('template.unknown_ref');
      expect(unknown.error.message).toContain('Host Lower Third');
    }
  }, 60_000);

  it('duck_audio rides apply_edits and writes an EDITABLE curve, not a rendered stem', async () => {
    const summary = await call('get_summary', {});
    const musicClip = summary.tracks
      .flatMap((t) => t.clips)
      .find((c) => c.durationSeconds > 1);
    expect(musicClip).toBeDefined();

    const res = await call('apply_edits', {
      ops: [
        {
          op: 'duck_audio',
          clip: musicClip!.id,
          speech: [{ start: 0.5, dur: 1 }],
          duckDb: -10,
          attackSeconds: 0.2,
        },
      ],
      description: 'duck under dialogue',
    });
    expect(res.ok).toBe(true);
    expect((res.results ?? []).flatMap((r) => r.warnings).join(' ')).toContain('editable keyframes');

    const after = await call('get_summary', {});
    const gainAnim = after.animations.find((a) => a.param === 'gain');
    expect(gainAnim).toBeDefined();
    expect(gainAnim!.keyframes.length).toBeGreaterThan(2);
    // The floor really is the depth that was asked for.
    expect(Math.min(...gainAnim!.keyframes.map((k) => k.value))).toBeCloseTo(-10, 5);
  }, 30_000);

  it('start_export carries loudnessTargetLufs through to the encoded file', async () => {
    const started = await call('start_export', {
      fileName: 'loud.mp4',
      crf: 30,
      loudnessTargetLufs: -14,
      overwrite: true,
    });
    // get_job_status on a FAILED job returns a top-level `error` string, which
    // isCommandError misclassifies (documented wart in docs/engineering/mcp.md)
    // — so poll it raw and read `state` first.
    const poll = async (): Promise<CommandMap['get_job_status']['result']> =>
      (await dispatchCommand(handlers, 'get_job_status', {
        jobId: started.jobId,
      })) as CommandMap['get_job_status']['result'];
    let status = await poll();
    for (let i = 0; i < 240 && (status.state === 'queued' || status.state === 'running'); i++) {
      await new Promise((r) => setTimeout(r, 250));
      status = await poll();
    }
    expect(status.error ?? null).toBeNull();
    expect(status.state).toBe('done');
    const output = (status.result as { outputPath: string }).outputPath;

    // Measure it: a normalized export must land near the target, and the
    // document-level assertion alone would not catch a filter that never ran.
    const { stderr } = await execFileAsync('ffmpeg', [
      '-hide_banner', '-nostdin', '-i', output,
      '-af', 'ebur128=framelog=quiet', '-f', 'null', '-',
    ]);
    const match = /I:\s+(-?\d+(?:\.\d+)?) LUFS/.exec(stderr);
    expect(match).not.toBeNull();
    expect(Number(match![1])).toBeGreaterThan(-18);
    expect(Number(match![1])).toBeLessThan(-10);

    // An impossible target fails the job with a coded RenderError rather than
    // producing a silently un-normalized file.
    const bad = await call('start_export', {
      fileName: 'nope.mp4',
      loudnessTargetLufs: -100,
      overwrite: true,
    });
    const pollBad = async (): Promise<CommandMap['get_job_status']['result']> =>
      (await dispatchCommand(handlers, 'get_job_status', {
        jobId: bad.jobId,
      })) as CommandMap['get_job_status']['result'];
    let badStatus = await pollBad();
    for (let i = 0; i < 100 && (badStatus.state === 'queued' || badStatus.state === 'running'); i++) {
      await new Promise((r) => setTimeout(r, 100));
      badStatus = await pollBad();
    }
    expect(badStatus.state).toBe('error');
    expect(badStatus.error ?? '').toContain('LUFS');
  }, 180_000);
});

describe('HTTP dev server', () => {
  it('boots, answers POST /api/command, 404s everything else', async () => {
    const handle = await startDevServer({ port: 0, projectDir });
    try {
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/command`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cmd: 'get_summary', args: {} }),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('application/json');
      const body: unknown = await res.json();
      expect(isCommandError(body)).toBe(false);
      const summary = body as TimelineSummary;
      expect(summary.name).toBe('Host Test');
      expect(summary.tracks[0]!.clipCount).toBe(1);

      const missing = await fetch(`http://127.0.0.1:${handle.port}/nope`, { method: 'POST' });
      expect(missing.status).toBe(404);

      const badJson = await fetch(`http://127.0.0.1:${handle.port}/api/command`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: 'not json',
      });
      expect(badJson.status).toBe(400);
    } finally {
      await handle.close();
    }
  }, 30_000);

  it('imports dropped files via POST /api/upload-media (and rejects bad names)', async () => {
    // Share the suite's live session so list_media sees the upload's import.
    const handle = await startDevServer({ port: 0, state, handlers });
    try {
      const before = (await call('list_media', {})).media.length;
      const bytes = await readFile(sourceMp4);
      const res = await fetch(
        `http://127.0.0.1:${handle.port}/api/upload-media?name=${encodeURIComponent('dropped clip.mp4')}`,
        { method: 'POST', body: new Uint8Array(bytes) },
      );
      expect(res.status).toBe(200);
      const payload = (await res.json()) as { mediaId: string; kind: string; durationSeconds: number };
      expect(payload.kind).toBe('video');
      expect(payload.durationSeconds).toBeCloseTo(4, 0);

      // Landed in the media list, copied under media/, staging cleaned up.
      const media = (await call('list_media', {})).media;
      expect(media.length).toBe(before + 1);
      const added = media.find((m) => m.id === payload.mediaId)!;
      expect(basename(added.path)).toContain('dropped clip');
      const staged = await readdir(join(projectDir, 'cache', 'uploads')).catch(() => [] as string[]);
      expect(staged).toHaveLength(0);

      const traversal = await fetch(
        `http://127.0.0.1:${handle.port}/api/upload-media?name=${encodeURIComponent('../evil.mp4')}`,
        { method: 'POST', body: new Uint8Array([1, 2, 3]) },
      );
      expect(traversal.status).toBe(400);

      const noName = await fetch(`http://127.0.0.1:${handle.port}/api/upload-media`, {
        method: 'POST',
        body: new Uint8Array([1, 2, 3]),
      });
      expect(noName.status).toBe(400);

      // Garbage bytes reach import_media and fail its probe — reported, not 500.
      const junk = await fetch(`http://127.0.0.1:${handle.port}/api/upload-media?name=junk.mp4`, {
        method: 'POST',
        body: new Uint8Array([9, 9, 9, 9]),
      });
      expect(junk.status).toBe(400);
    } finally {
      await handle.close();
    }
  }, 60_000);
});
