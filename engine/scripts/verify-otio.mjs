/**
 * Check our hand-written OpenTimelineIO against the reference implementation.
 *
 *   node engine/scripts/verify-otio.mjs [--python /path/to/python]
 *
 * Builds a document that exercises everything the exporter emits (two video
 * lanes plus audio, a gap, a speed ramp, a dissolve, a non-dissolve wipe, a
 * muted track, a text layer with no source file, span and point markers), runs
 * `toOtio`, and hands the JSON to `opentimelineio` to parse. It then re-reads
 * the parsed timeline and prints what OTIO itself thinks the structure is, so
 * "it parsed" is backed by "and it says the same thing we did".
 *
 * The dependency is DEV-ONLY and is never imported by the shipped engine —
 * that is the whole point of writing the schema by hand (see
 * engine/src/interchange/otio.ts and docs/engineering/interchange.md).
 * The script skips with exit 0 when no Python with the module is available,
 * so it is safe to wire into CI as a best-effort gate.
 */

import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { emptyDocument, newProjectId } from '@sangam/formats';
import { applyEdits, toOtio } from '@sangam/engine';

const execFileAsync = promisify(execFile);
const t = (num, den = 1) => ({ num, den });

const argv = process.argv.slice(2);
const pythonArg = argv.includes('--python') ? argv[argv.indexOf('--python') + 1] : null;
const candidates = pythonArg ? [pythonArg] : ['python3', 'python'];

async function findPython() {
  for (const bin of candidates) {
    try {
      await execFileAsync(bin, ['-c', 'import opentimelineio']);
      return bin;
    } catch {
      /* try the next one */
    }
  }
  return null;
}

function buildDoc() {
  let doc = emptyDocument(newProjectId(), 'otio verification', {
    width: 1920,
    height: 1080,
    fps: t(30, 1),
    sampleRate: 48000,
  });
  doc.media['m_vid1'] = {
    id: 'm_vid1',
    path: '/media/a.mp4',
    kind: 'video',
    dur: t(30),
    width: 1920,
    height: 1080,
    fps: t(30, 1),
    hasAudio: true,
  };
  doc.media['m_mus'] = {
    id: 'm_mus',
    path: '/media/bed.wav',
    kind: 'audio',
    dur: t(60),
    hasAudio: true,
  };

  const step = (ops) => {
    const result = applyEdits(doc, ops);
    if (!result.ok) throw new Error(JSON.stringify(result.issues, null, 2));
    doc = result.doc;
    return result.results;
  };

  const [v1, v2, a1] = step([
    { op: 'add_track', kind: 'video' },
    { op: 'add_track', kind: 'video' },
    { op: 'add_track', kind: 'audio' },
  ]).map((r) => r.created[0]);

  // Three adjacent clips (two cuts, to carry a dissolve AND a wipe), then a
  // GAP, then a fourth that is speed-ramped.
  const clips = step([
    { op: 'add_clip', track: v1, media: 'm_vid1', start: t(0), in: t(2), dur: t(4) },
    { op: 'add_clip', track: v1, media: 'm_vid1', start: t(4), in: t(10), dur: t(4) },
    { op: 'add_clip', track: v1, media: 'm_vid1', start: t(8), in: t(15), dur: t(3) },
    { op: 'add_clip', track: v1, media: 'm_vid1', start: t(13), in: t(20), dur: t(3) },
    { op: 'add_clip', track: a1, media: 'm_mus', start: t(0), in: t(0), dur: t(16) },
  ]).map((r) => r.created[0]);

  step([
    { op: 'add_transition', fromClip: clips[0], kind: 'crossfade', dur: t(1) },
    // A wipe has no OTIO name — it must come out as Custom, with a warning.
    { op: 'add_transition', fromClip: clips[1], kind: 'wipe_left', dur: t(1) },
    { op: 'set_clip_props', clip: clips[3], speed: t(2, 1) },
    { op: 'add_text_clip', track: v2, start: t(1, 2), text: 'Namaste', dur: t(3) },
    { op: 'set_track_props', track: v2, muted: true },
    { op: 'add_marker', time: t(5), name: 'chorus', color: 'cyan', comment: 'cut here' },
    { op: 'add_marker', time: t(8), name: 'span', color: 'orange', dur: t(2) },
    { op: 'set_marks', in: t(1), out: t(9) },
  ]);
  return doc;
}

const python = await findPython();
const doc = buildDoc();
const result = toOtio(doc);

console.log(`Sangam → OTIO: ${result.json.length} bytes, ${result.dropped.length} drop classes.`);
for (const w of result.warnings) console.log(`  · ${w}`);

if (python === null) {
  console.log('\nNo Python with `opentimelineio` on PATH — skipping the reference-parse check.');
  console.log('Install it in a scratch venv to run the real gate:');
  console.log('  python3 -m venv /tmp/otiovenv && /tmp/otiovenv/bin/pip install opentimelineio');
  console.log('  node engine/scripts/verify-otio.mjs --python /tmp/otiovenv/bin/python');
  process.exit(0);
}

const dir = await mkdtemp(join(tmpdir(), 'sangam-otio-'));
try {
  const path = join(dir, 'verify.otio');
  await writeFile(path, result.json, 'utf8');
  const script = `
import json, sys
import opentimelineio as otio
tl = otio.adapters.read_from_file(sys.argv[1])
out = {
  "otio_version": otio.__version__,
  "name": tl.name,
  "duration": tl.duration().to_seconds(),
  "tracks": [
    {
      "name": tr.name,
      "kind": tr.kind,
      "enabled": tr.enabled,
      "children": [c.schema_name() for c in tr],
      "clips": [
        {"name": c.name, "start": c.range_in_parent().start_time.to_seconds(),
         "dur": c.range_in_parent().duration.to_seconds(),
         "effects": [e.effect_name for e in c.effects]}
        for c in tr if isinstance(c, otio.schema.Clip)
      ],
      "transitions": [
        {"type": x.transition_type, "in": x.in_offset.to_seconds(), "out": x.out_offset.to_seconds()}
        for x in tr if isinstance(x, otio.schema.Transition)
      ],
    }
    for tr in tl.tracks
  ],
  "markers": [{"name": m.name, "color": m.color, "at": m.marked_range.start_time.to_seconds(),
               "dur": m.marked_range.duration.to_seconds()} for m in tl.tracks.markers],
}
print(json.dumps(out, indent=2))
`;
  const scriptPath = join(dir, 'read.py');
  await writeFile(scriptPath, script, 'utf8');
  const { stdout } = await execFileAsync(python, [scriptPath, path]);
  console.log('\nopentimelineio parsed it. What OTIO says it contains:\n');
  console.log(stdout);
} finally {
  await rm(dir, { recursive: true, force: true });
}
