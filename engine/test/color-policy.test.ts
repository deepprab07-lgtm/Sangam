/**
 * Colour honesty, AFTER the pipeline landed.
 *
 * This file used to pin the opposite of what it pins now, and the change is
 * the point. For a long stretch the format carried bit depth, working space,
 * output space, linear blending, input space and alpha mode, and the renderer
 * honoured none of them — so these tests asserted that asking for any of them
 * produced a named deviation. `color-pipeline.ts` made most of them real.
 *
 * What survives is the CONTRACT rather than the list: a deviation is reported
 * when, and only when, the renderer could not do what the document asked. The
 * source of that answer is now the render PLAN, so there is one list instead
 * of two — an enumeration written here from first principles would drift away
 * from the graph within a month. `color-pipeline.test.ts` covers what the plan
 * actually does; this covers what is said about it.
 */

import { describe, expect, it } from 'vitest';
import { activeSequence, emptyDocument, rt, type SangamDocument } from '@sangam/formats';
import { applyEdits, type EditOp } from '../src/ops.js';
import { RENDERER_COLOR, colorDeviations, colorWarnings } from '../src/render/color-policy.js';
import { planColor, type ColorCaps } from '../src/render/color-pipeline.js';

/** An ffmpeg with everything — what a shipped bundle is required to be. */
const CAPABLE: ColorCaps = { zscale: true, lut1d: true };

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

  it('says NOTHING about a declaration the pipeline honoured', () => {
    // 32-bit working depth is real now. A deviation list that still named it
    // would be telling a user their export is wrong when it is right.
    const doc = edit(baseDoc(), [
      { op: 'set_sequence_props', sequence: activeSequence(baseDoc()).id, bitDepth: 32 },
    ]);
    const plan = planColor(doc, activeSequence(doc), CAPABLE);
    expect(plan.active).toBe(true);
    expect(colorDeviations(doc, activeSequence(doc), plan)).toEqual([]);
  });

  it('still names what the pipeline could NOT do', () => {
    // Two real gaps, both reported by FIELD rather than by position: ACEScct's
    // own curve and AP1 primaries are not in zscale, and linear blending is
    // not wired into the ffmpeg compositor at all. A silent success on either
    // is how somebody ends up telling a user they have an ACES pipeline.
    const doc = edit(baseDoc(), [
      {
        op: 'set_sequence_props', sequence: activeSequence(baseDoc()).id,
        workingSpace: 'acescct', linearBlending: true,
      },
    ]);
    const d = colorDeviations(doc, activeSequence(doc), planColor(doc, activeSequence(doc), CAPABLE));
    expect(d.find((x) => x.field === 'sequence.workingSpace')?.note).toMatch(/not.*ACES pipeline/i);
    expect(d.find((x) => x.field === 'sequence.linearBlending')?.note).toMatch(/yuva444p/);
  });

  it('names the whole pipeline as missing when ffmpeg cannot do it at all', () => {
    const doc = edit(baseDoc(), [
      { op: 'set_sequence_props', sequence: activeSequence(baseDoc()).id, linearBlending: true },
    ]);
    const plan = planColor(doc, activeSequence(doc), { zscale: false, lut1d: false });
    const d = colorDeviations(doc, activeSequence(doc), plan);
    expect(d).toHaveLength(1);
    expect(d[0]!.note).toMatch(/--enable-libzimg/);
  });

  it('transforms a log source instead of reporting it', () => {
    const doc = edit(baseDoc(), [
      { op: 'set_media_props', media: 'm_v', inputSpace: 'slog3' },
    ]);
    const plan = planColor(doc, activeSequence(doc), CAPABLE);
    // It is DECODED now — the deviation this used to assert is gone, and the
    // proof is that the plan asks for the LUT.
    plan.sourceSteps(doc.media['m_v']);
    expect(plan.logCurves).toEqual(['slog3']);
    expect(colorDeviations(doc, activeSequence(doc), plan)).toEqual([]);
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
