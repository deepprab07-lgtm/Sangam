/**
 * Reserved colour fields, and the honesty that has to come with them.
 *
 * The `.sangam` format now carries bit depth, working space, output space,
 * linear blending, per-source input space and alpha mode. **The ffmpeg lane
 * honours none of them.** They exist because the document format is final from
 * day one and colour is where that rule really bites: a project graded in an
 * undeclared space cannot be reinterpreted later without changing how it looks,
 * so the fields have to be in before anyone grades anything.
 *
 * Reserving a field is only honest if setting it says so. That is what these
 * pin — not that the settings work (they do not), but that asking for them
 * produces a named, actionable deviation rather than a silent success. An agent
 * that set `workingSpace: 'acescct'` and got a quiet OK would go on to tell a
 * user they have an ACES pipeline.
 */

import { describe, expect, it } from 'vitest';
import { activeSequence, emptyDocument, rt, type SangamDocument } from '@sangam/formats';
import { applyEdits, type EditOp } from '../src/ops.js';
import { RENDERER_COLOR, colorDeviations, colorWarnings } from '../src/render/color-policy.js';

function baseDoc(): SangamDocument {
  const doc = emptyDocument('p', 'colour', {
    width: 320, height: 180, fps: rt(30, 1), sampleRate: 48000,
  });
  doc.media['m_v'] = {
    id: 'm_v', path: 'shot.mp4', kind: 'video', dur: rt(10, 1),
    width: 1920, height: 1080, fps: rt(30, 1), hasAudio: false,
  };
  activeSequence(doc).tracks.push({
    id: 't_v1', kind: 'video', name: 'V1', clips: ['c_1'], muted: false, locked: false,
  });
  doc.clips['c_1'] = {
    id: 'c_1', track: 't_v1', media: 'm_v',
    in: rt(0, 1), dur: rt(4, 1), start: rt(0, 1),
    fx: [], speed: rt(1, 1), volume: 1,
  };
  return doc;
}

function edit(doc: SangamDocument, ops: EditOp[]): SangamDocument {
  const out = applyEdits(doc, ops);
  if (!out.ok) throw new Error(`apply failed: ${JSON.stringify(out.issues)}`);
  return out.doc;
}

describe('colour declarations', () => {
  it('says nothing about a document that declares nothing', () => {
    // Every project written before these fields existed. Silence is the only
    // acceptable answer — a warning here would fire on every export ever.
    const doc = baseDoc();
    expect(colorDeviations(doc, activeSequence(doc))).toEqual([]);
  });

  it('stores what it is given, faithfully', () => {
    const doc = edit(baseDoc(), [
      {
        op: 'set_sequence_props', sequence: activeSequence(baseDoc()).id,
        bitDepth: 32, workingSpace: 'acescct', outputSpace: 'rec2020', linearBlending: true,
      },
    ]);
    const s = activeSequence(doc).settings;
    // Faithfully, NOT clamped down to what the renderer can do. The point of
    // reserving a field is that it survives to the build that implements it.
    expect(s.bitDepth).toBe(32);
    expect(s.workingSpace).toBe('acescct');
    expect(s.outputSpace).toBe('rec2020');
    expect(s.linearBlending).toBe(true);
  });

  it('names every declaration the renderer is ignoring', () => {
    const doc = edit(baseDoc(), [
      {
        op: 'set_sequence_props', sequence: activeSequence(baseDoc()).id,
        bitDepth: 32, workingSpace: 'acescct', linearBlending: true,
      },
    ]);
    const fields = colorDeviations(doc, activeSequence(doc)).map((d) => d.field);
    expect(fields).toContain('sequence.bitDepth');
    expect(fields).toContain('sequence.workingSpace');
    expect(fields).toContain('sequence.linearBlending');

    // Each one has to say what happened INSTEAD, not just that something did.
    const linear = colorDeviations(doc, activeSequence(doc)).find(
      (d) => d.field === 'sequence.linearBlending',
    );
    expect(linear?.actual).toBe('YUV');
    expect(linear?.note).toMatch(/YUV/);
  });

  it('reports a log source as untransformed rather than pretending', () => {
    const doc = edit(baseDoc(), [
      { op: 'set_media_props', media: 'm_v', inputSpace: 'slog3' },
    ]);
    const d = colorDeviations(doc, activeSequence(doc));
    expect(d).toHaveLength(1);
    expect(d[0]!.field).toBe('media.m_v.inputSpace');
    // The user-facing consequence, named: this is what a log clip looks like
    // when nothing transforms it.
    expect(d[0]!.note).toMatch(/flat and washed/);
  });

  it('reports premultiplied alpha, which is why logos get a black fringe', () => {
    const doc = edit(baseDoc(), [
      { op: 'set_media_props', media: 'm_v', alphaMode: 'premultiplied' },
    ]);
    expect(colorWarnings(doc, activeSequence(doc))[0]).toMatch(/fringe/);
  });

  it('stays quiet about media the sequence does not read', () => {
    // An imported-but-unused clip must not raise a warning about a render that
    // never touched it.
    let doc = baseDoc();
    doc.media['m_unused'] = {
      id: 'm_unused', path: 'log.mp4', kind: 'video', dur: rt(5, 1), hasAudio: false,
    };
    doc = edit(doc, [{ op: 'set_media_props', media: 'm_unused', inputSpace: 'vlog' }]);
    expect(colorDeviations(doc, activeSequence(doc))).toEqual([]);
  });

  it('treats rec709 and unknown as no deviation at all', () => {
    // Tagging a source as what the renderer already assumes is not a warning.
    const doc = edit(baseDoc(), [
      { op: 'set_media_props', media: 'm_v', inputSpace: 'rec709', alphaMode: 'straight' },
    ]);
    expect(colorDeviations(doc, activeSequence(doc))).toEqual([]);
  });

  it('refuses values outside the declared vocabulary, with coded errors', () => {
    const seq = activeSequence(baseDoc()).id;
    const badDepth = applyEdits(baseDoc(), [
      { op: 'set_sequence_props', sequence: seq, bitDepth: 12 as 8 },
    ]);
    expect(badDepth.ok).toBe(false);
    if (!badDepth.ok) expect(badDepth.issues[0]?.code).toBe('color.bad_bit_depth');

    const badSpace = applyEdits(baseDoc(), [
      { op: 'set_sequence_props', sequence: seq, workingSpace: 'rec601' as 'rec709' },
    ]);
    expect(badSpace.ok).toBe(false);
    if (!badSpace.ok) expect(badSpace.issues[0]?.code).toBe('color.bad_space');
  });

  it('states what the renderer really is, in one place', () => {
    // If any of these change, the deviations above are lying. This is the
    // single source of truth they all read.
    expect(RENDERER_COLOR).toEqual({
      bitDepth: 8,
      workingSpace: 'rec709',
      blending: 'yuv',
      alphaMode: 'straight',
    });
  });
});
