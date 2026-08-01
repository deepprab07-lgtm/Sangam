// @vitest-environment node
/**
 * import_captions through the real handler map — Doc 01 §6's SRT/ASS
 * interchange, inbound.
 *
 * The parser itself is covered in engine/test/subtitles.test.ts; what these
 * cases pin is the part that can only go wrong here: that the file is read
 * host-side, that the words land on the document through the ordinary
 * add_caption_track op, and that the honest warnings reach the caller instead
 * of being swallowed behind a success flag.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseSubtitles } from '@sangam/engine';
import { createHandlers, dispatchCommand, type CommandHandlers, type HostState } from '../src/host/handlers.ts';
import { isCommandError, type CommandMap, type CommandName } from '../src/shared/commands.ts';

let workDir: string;
let state: HostState;
let handlers: CommandHandlers;

async function call<C extends CommandName>(
  cmd: C,
  args: CommandMap[C]['args'],
): Promise<CommandMap[C]['result']> {
  const res = await dispatchCommand(handlers, cmd, args);
  if (isCommandError(res)) throw new Error(`${cmd} failed: ${res.error.code}: ${res.error.message}`);
  return res as CommandMap[C]['result'];
}

const SRT = `1
00:00:01,000 --> 00:00:03,500
kya haal hai doston

2
00:00:04,000 --> 00:00:06,000
<i>aaj hum</i> sangam editor
`;

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'sangam-captions-test-'));
  state = { session: null };
  handlers = createHandlers(state);
  await call('create_project', { directory: join(workDir, 'project'), name: 'Captions' });
}, 30_000);

afterAll(async () => {
  if (workDir) await rm(workDir, { recursive: true, force: true });
});

describe('import_captions', () => {
  it('reads an .srt off disk and lays it down as a caption track', async () => {
    const path = join(workDir, 'captions.srt');
    await writeFile(path, SRT, 'utf8');

    const result = await call('import_captions', { path, style: 'word_pop' });
    expect(result.ok).toBe(true);
    expect(result.format).toBe('srt');
    expect(result.cueCount).toBe(2);
    expect(result.wordCount).toBe(8);
    expect(result.captionTrackId).toMatch(/^cap_/);

    // The track is really on the document, through the ordinary op.
    const summary = await call('get_summary', {});
    expect(summary.captionTracks).toHaveLength(1);
    expect(summary.captionTracks[0]!.style).toBe('word_pop');
    expect(summary.captionTracks[0]!.wordCount).toBe(8);
  });

  it('tells the caller the word times are estimated, and that styling was dropped', async () => {
    const path = join(workDir, 'second.srt');
    await writeFile(path, SRT, 'utf8');
    const result = await call('import_captions', { path });
    // Both matter, and both would be invisible if the command just said "ok".
    expect(result.warnings!.some((w) => w.includes('ESTIMATED'))).toBe(true);
    expect(result.warnings!.some((w) => w.includes('styling was removed'))).toBe(true);
  });

  it('detects the format from CONTENT, not the extension', async () => {
    const path = join(workDir, 'mislabelled.txt');
    await writeFile(path, SRT, 'utf8');
    const result = await call('import_captions', { path });
    expect(result.format).toBe('srt');
  });

  it('refuses a file that is not subtitles, with a machine-readable code', async () => {
    const path = join(workDir, 'notes.txt');
    await writeFile(path, 'milk\neggs\nbread\n', 'utf8');
    const res = await dispatchCommand(handlers, 'import_captions', { path });
    expect(isCommandError(res)).toBe(true);
    if (isCommandError(res)) expect(res.error.code).toBe('subtitle.unknown_format');
  });

  it('accepts file CONTENT for a browser-picked file, which has no path', async () => {
    const result = await call('import_captions', {
      text: SRT,
      fileName: 'from-the-picker.srt',
      style: 'minimal',
    });
    expect(result.ok).toBe(true);
    expect(result.format).toBe('srt');
    expect(result.wordCount).toBe(8);
  });

  it('refuses both path and text, and neither', async () => {
    for (const args of [{}, { path: '/tmp/x.srt', text: SRT }]) {
      const res = await dispatchCommand(handlers, 'import_captions', args);
      expect(isCommandError(res)).toBe(true);
      if (isCommandError(res)) expect(res.error.code).toBe('bad_args');
    }
  });

  it('names the file it could not read', async () => {
    const res = await dispatchCommand(handlers, 'import_captions', {
      path: join(workDir, 'does-not-exist.srt'),
    });
    expect(isCommandError(res)).toBe(true);
    if (isCommandError(res)) {
      expect(res.error.code).toBe('captions.unreadable');
      expect(res.error.message).toContain('does-not-exist.srt');
    }
  });
});

describe('export_captions', () => {
  it('writes an .srt that parses back to the same words', async () => {
    const result = await call('export_captions', { fileName: 'out', format: 'srt' });
    expect(result.fileName).toBe('out.srt');
    expect(result.format).toBe('srt');
    expect(result.bytes).toBeGreaterThan(0);
    const text = await readFile(result.path, 'utf8');
    // The real round trip: what we wrote is what our own parser reads.
    const parsed = parseSubtitles(text);
    expect(parsed.format).toBe('srt');
    expect(parsed.cues.map((c) => c.text)).toEqual(['kya haal hai doston', 'aaj hum sangam editor']);
  });

  it('writes an .ass carrying the style, not just the words', async () => {
    const result = await call('export_captions', { fileName: 'styled', format: 'ass' });
    expect(result.fileName).toBe('styled.ass');
    const text = await readFile(result.path, 'utf8');
    expect(text).toContain('[Script Info]');
    expect(text).toContain('[V4+ Styles]');
    expect(result.lineCount).toBeGreaterThan(0);
    // And it comes back through our own parser.
    expect(parseSubtitles(text).format).toBe('ass');
  });

  it('uniquifies instead of destroying a file somebody already sent out', async () => {
    const first = await call('export_captions', { fileName: 'twice' });
    const second = await call('export_captions', { fileName: 'twice' });
    expect(first.fileName).toBe('twice.srt');
    expect(second.fileName).toBe('twice_2.srt');
  });

  it('refuses a format it does not write, and a track that is not there', async () => {
    const bad = await dispatchCommand(handlers, 'export_captions', { format: 'vtt' as 'srt' });
    expect(isCommandError(bad)).toBe(true);
    if (isCommandError(bad)) expect(bad.error.code).toBe('bad_args');
    const missing = await dispatchCommand(handlers, 'export_captions', { captionTrackId: 'cap_nope' });
    expect(isCommandError(missing)).toBe(true);
    if (isCommandError(missing)) expect(missing.error.code).toBe('captions.export_failed');
  });
});
