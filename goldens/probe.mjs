/** Manual routing + timing probe for the Rust fast path. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { FfmpegRenderer, rustPathTrace, resetRustPathTrace } from '../engine/dist/render/ffmpeg.js';
import { emptyDocument, activeSequence, rt } from '@sangam/formats';

const execFileAsync = promisify(execFile);
const DIR = '/tmp/sangam-probe';
await mkdir(DIR, { recursive: true });
const grad = join(DIR, 'gradient.mp4');
if (!existsSync(grad)) {
  await execFileAsync('ffmpeg', ['-hide_banner','-loglevel','error','-y',
    '-f','lavfi','-i','gradients=duration=8:size=640x360:rate=30:c0=0x102030:c1=0xE5484D:speed=0.00001',
    '-c:v','libx264','-preset','veryfast','-crf','18','-pix_fmt','yuv420p', grad]);
}

function doc() {
  const d = emptyDocument('p','P',{ width:640, height:360, fps: rt(30,1), sampleRate:48000 });
  d.media['m'] = { id:'m', path: grad, kind:'video', dur: rt(8,1), width:640, height:360, fps: rt(30,1), hasAudio:false };
  activeSequence(d).tracks.push({ id:'t1', kind:'video', name:'V1', clips:['c1'], muted:false, locked:false });
  d.clips['c1'] = { id:'c1', track:'t1', media:'m', in: rt(2,1), dur: rt(4,1), start: rt(0,1), fx:['fx1'], speed: rt(1,1), volume:1 };
  d.effects['fx1'] = { id:'fx1', type:'color.basic', params:{ temperature:60, tint:-20, exposure:0.4, contrast:25, saturation:-35 } };
  return d;
}

const r = new FfmpegRenderer();
const d = doc();
const req = { at: rt(1,1), width: 640 };

delete process.env.SANGAM_RUST_FRAMES;
const t0 = Date.now();
const ref = await r.renderFrame(d, req);
const ffmpegMs = Date.now() - t0;
await writeFile(join(DIR, 'grade-ffmpeg.png'), ref.png);

process.env.SANGAM_RUST_FRAMES = '1';
process.env.SANGAM_RUST_FRAMES_LOG = '1';
resetRustPathTrace();
const warm = await r.renderFrame(d, req);   // warms the service + decoder
await writeFile(join(DIR, 'grade-rust.png'), warm.png);
console.log('after first rust frame:', JSON.stringify(rustPathTrace()));

// Timing: N frames each, sequential scrub.
const N = 20;
const times = Array.from({length:N}, (_,i)=> rt(100 + i, 100));
resetRustPathTrace();
delete process.env.SANGAM_RUST_FRAMES_LOG;
const t1 = Date.now();
for (const at of times) await r.renderFrame(d, { at, width: 640 });
const rustScrub = (Date.now()-t1)/N;
const traceRust = rustPathTrace();

delete process.env.SANGAM_RUST_FRAMES;
const t2 = Date.now();
for (const at of times) await r.renderFrame(d, { at, width: 640 });
const ffScrub = (Date.now()-t2)/N;

console.log(JSON.stringify({ ffmpegSingleMs: ffmpegMs, rustScrubMsPerFrame: rustScrub, ffmpegScrubMsPerFrame: ffScrub, traceRust }, null, 2));
