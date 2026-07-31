/**
 * Phase 0 demo loop: the "prompt-only edit" pipeline, driven through the MCP
 * server exactly as a Claude client would drive it.
 *
 *   create project → import a vlog → cut two segments → transcribe (Hinglish)
 *   → styled karaoke captions → LOOK at frames → export 9:16 with SRT sidecar
 *
 * Usage: node mcp/scripts/demo-loop.mjs <workDir>
 * Writes frame.png, contact-sheet.png, and the export into <workDir>.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const execFileAsync = promisify(execFile);
const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url));

const workDir = process.argv[2];
if (!workDir) {
  console.error('usage: node mcp/scripts/demo-loop.mjs <workDir>');
  process.exit(1);
}

const log = (msg) => console.log(`\n▶ ${msg}`);

await mkdir(workDir, { recursive: true });
const sourceMp4 = join(workDir, 'vlog-source.mp4');
const projectDir = join(workDir, 'project');

log('Synthesizing a 12s test "vlog" (moving pattern + tone)…');
await execFileAsync('ffmpeg', [
  '-hide_banner', '-loglevel', 'error', '-y',
  '-f', 'lavfi', '-i', 'testsrc2=duration=12:size=1280x720:rate=30',
  '-f', 'lavfi', '-i', 'sine=frequency=330:duration=12:sample_rate=48000',
  '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p',
  '-c:a', 'aac', '-shortest', sourceMp4,
]);

const client = new Client({ name: 'demo-loop', version: '0.0.1' });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [join(PKG_ROOT, 'bin', 'sangam-mcp.js')],
    stderr: 'inherit',
  }),
);

const call = async (name, args = {}) => {
  const res = await client.callTool({ name, arguments: args });
  if (res.isError) {
    throw new Error(`${name} failed: ${res.content?.find((c) => c.type === 'text')?.text}`);
  }
  return res;
};
const text = (res) => res.content.find((c) => c.type === 'text')?.text ?? '';
const image = (res) => res.content.find((c) => c.type === 'image');

log('create_project (1080x1920 @ 30fps — a vertical Short)');
await call('create_project', { directory: projectDir, name: 'Phase 0 demo', width: 1080, height: 1920 });

log('import_media');
const imported = JSON.parse(text(await call('import_media', { path: sourceMp4 })));
const mediaId = imported.mediaId ?? imported.id;
console.log(`  media: ${mediaId}`);

log('apply_edits: add a video track and cut two segments (0–4s, 6–10s → an 8s edit)');
const edited = JSON.parse(
  text(
    await call('apply_edits', {
      description: 'rough cut: two best segments',
      ops: [
        { op: 'add_track', kind: 'video' },
      ],
    }),
  ),
);
const trackId = edited.results[0].created[0];
await call('apply_edits', {
  description: 'place segments',
  ops: [
    { op: 'add_clip', track: trackId, media: mediaId, start: 0, in: 0, dur: 4 },
    { op: 'add_clip', track: trackId, media: mediaId, start: 4, in: 6, dur: 4 },
  ],
});

log('transcribe (mock Hinglish backend — deterministic words for the demo)');
const transcript = JSON.parse(text(await call('transcribe', { mediaId, backend: 'mock' })));
const words = transcript.words;
console.log(`  ${words.length} words, backend ${transcript.stats.backend}`);

log('add_captions (karaoke_fill), remapping source word times through the cut');
const captioned = JSON.parse(
  text(
    await call('add_captions', {
      words,
      style: 'karaoke_fill',
      lang: 'hi-Latn',
      remapFromMedia: mediaId,
    }),
  ),
);
console.log(`  ${JSON.stringify(captioned)}`);

log('get_frame at 1.5s — the vision loop');
const frame = await call('get_frame', { at: 1.5, width: 720 });
await writeFile(join(workDir, 'frame.png'), Buffer.from(image(frame).data, 'base64'));
console.log(`  ${text(frame)}`);

log('get_contact_sheet — whole edit at a glance');
const sheet = await call('get_contact_sheet', { count: 6, columns: 3 });
await writeFile(join(workDir, 'contact-sheet.png'), Buffer.from(image(sheet).data, 'base64'));

log('start_export (H.264 + SRT sidecar) and poll to completion');
const job = JSON.parse(text(await call('start_export', { fileName: 'demo-short.mp4', writeSrt: true })));
let status;
for (let i = 0; i < 120; i++) {
  status = JSON.parse(text(await call('get_job_status', { jobId: job.jobId ?? job.id })));
  if (status.state === 'done' || status.state === 'error') break;
  await new Promise((resolve) => setTimeout(resolve, 500));
}
if (status.state !== 'done') throw new Error(`export did not finish: ${JSON.stringify(status)}`);
console.log(`  export: ${JSON.stringify(status.result)}`);

log('Final timeline summary');
console.log(text(await call('get_project_summary')));

await client.close();
log(`Demo complete. Inspect ${workDir}/frame.png, contact-sheet.png, project/exports/demo-short.mp4`);
