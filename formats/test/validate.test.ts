import { describe, expect, it } from 'vitest';
import { MAIN_SEQUENCE_ID, emptyDocument, type SangamDocument } from '../src/types.js';
import { rt } from '../src/time.js';
import { validateDocument } from '../src/validate.js';
import { activeSequence } from '../src/sequences.js';

function baseDoc(): SangamDocument {
  const doc = emptyDocument('proj_test1', 'Test', {
    width: 1080,
    height: 1920,
    fps: rt(30, 1),
    sampleRate: 48000,
  });
  doc.media['m_a'] = {
    id: 'm_a',
    path: 'media/a.mp4',
    kind: 'video',
    dur: rt(300, 1),
    hasAudio: true,
  };
  activeSequence(doc).tracks.push({ id: 't_v1', kind: 'video', name: 'V1', clips: ['c_1'], muted: false, locked: false });
  doc.clips['c_1'] = {
    id: 'c_1',
    track: 't_v1',
    media: 'm_a',
    in: rt(0, 1),
    dur: rt(10, 1),
    start: rt(0, 1),
    fx: [],
    speed: rt(1, 1),
    volume: 1,
  };
  return doc;
}

describe('validateDocument', () => {
  it('accepts a well-formed document', () => {
    const result = validateDocument(baseDoc());
    expect(result.issues).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('rejects non-document garbage at the schema layer', () => {
    const result = validateDocument({ hello: 'world' });
    expect(result.ok).toBe(false);
    expect(result.issues[0]?.code).toBe('schema');
  });

  it('rejects float times at the schema layer', () => {
    const doc = baseDoc() as unknown as Record<string, unknown>;
    (doc['clips'] as Record<string, { start: unknown }>)['c_1']!.start = 1.5;
    const result = validateDocument(doc);
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.code === 'schema')).toBe(true);
  });

  it('flags dangling media references', () => {
    const doc = baseDoc();
    doc.clips['c_1']!.media = 'm_ghost';
    const result = validateDocument(doc);
    expect(result.issues.some((i) => i.code === 'ref.missing_media')).toBe(true);
  });

  it('flags overlapping clips on one track', () => {
    const doc = baseDoc();
    activeSequence(doc).tracks[0]!.clips.push('c_2');
    doc.clips['c_2'] = {
      id: 'c_2',
      track: 't_v1',
      media: 'm_a',
      in: rt(0, 1),
      dur: rt(10, 1),
      start: rt(5, 1), // overlaps c_1 (0..10)
      fx: [],
      speed: rt(1, 1),
      volume: 1,
    };
    const result = validateDocument(doc);
    expect(result.issues.some((i) => i.code === 'track.overlap')).toBe(true);
  });

  it('flags clips reading past the end of their media', () => {
    const doc = baseDoc();
    doc.clips['c_1']!.in = rt(295, 1);
    doc.clips['c_1']!.dur = rt(10, 1); // 295+10 > 300s media
    const result = validateDocument(doc);
    expect(result.issues.some((i) => i.code === 'clip.source_out_of_bounds')).toBe(true);
  });

  it('flags orphan clips no track lists', () => {
    const doc = baseDoc();
    doc.clips['c_orphan'] = { ...doc.clips['c_1']!, id: 'c_orphan', start: rt(50, 1) };
    const result = validateDocument(doc);
    expect(result.issues.some((i) => i.code === 'ref.orphan_clip')).toBe(true);
  });

  it('allows image clips to stretch beyond nominal duration', () => {
    const doc = baseDoc();
    doc.media['m_img'] = {
      id: 'm_img',
      path: 'media/logo.png',
      kind: 'image',
      dur: rt(1, 1),
      hasAudio: false,
    };
    activeSequence(doc).tracks[0]!.clips.push('c_img');
    doc.clips['c_img'] = {
      id: 'c_img',
      track: 't_v1',
      media: 'm_img',
      in: rt(0, 1),
      dur: rt(60, 1),
      start: rt(20, 1),
      fx: [],
      speed: rt(1, 1),
      volume: 1,
    };
    const result = validateDocument(doc);
    expect(result.issues).toEqual([]);
  });
});

describe('markers and sequence marks (additive v1)', () => {
  it('accepts a document with no markers and no marks at all', () => {
    const doc = baseDoc();
    expect(doc.markers).toBeUndefined();
    expect(activeSequence(doc).marks).toBeUndefined();
    expect(validateDocument(doc).issues).toEqual([]);
  });

  it('accepts point and span markers with comments', () => {
    const doc = baseDoc();
    doc.markers = {
      mk_1: { id: 'mk_1', sequence: MAIN_SEQUENCE_ID, time: rt(2, 1), name: 'Hook', color: 'cyan' },
      mk_2: {
        id: 'mk_2',
        sequence: MAIN_SEQUENCE_ID,
        time: rt(5, 1),
        name: 'Chorus',
        color: 'green',
        dur: rt(3, 2),
        comment: 'lift here',
      },
    };
    activeSequence(doc).marks = { in: rt(1, 1), out: rt(9, 1) };
    expect(validateDocument(doc).issues).toEqual([]);
  });

  it('rejects two markers at the same instant, however the rational is written', () => {
    const doc = baseDoc();
    doc.markers = {
      mk_1: { id: 'mk_1', sequence: MAIN_SEQUENCE_ID, time: rt(3, 1), name: 'a', color: 'cyan' },
      mk_2: { id: 'mk_2', sequence: MAIN_SEQUENCE_ID, time: rt(6, 2), name: 'b', color: 'blue' },
    };
    const result = validateDocument(doc);
    expect(result.ok).toBe(false);
    expect(result.issues[0]?.code).toBe('marker.duplicate_time');
  });

  it('rejects red (a schema enum error) and a negative marker time', () => {
    const doc = baseDoc();
    doc.markers = {
      mk_1: { id: 'mk_1', sequence: MAIN_SEQUENCE_ID, time: rt(1, 1), name: 'a', color: 'red' as never },
    };
    expect(validateDocument(doc).ok).toBe(false);

    const negative = baseDoc();
    negative.markers = {
      mk_1: { id: 'mk_1', sequence: MAIN_SEQUENCE_ID, time: rt(-1, 1), name: 'a', color: 'cyan' },
    };
    expect(validateDocument(negative).ok).toBe(false);
  });

  it('rejects an out mark that is not after the in mark', () => {
    const doc = baseDoc();
    activeSequence(doc).marks = { in: rt(5, 1), out: rt(2, 1) };
    const result = validateDocument(doc);
    expect(result.ok).toBe(false);
    expect(result.issues[0]?.code).toBe('marks.inverted');
  });

  it('allows a lone in mark or a lone out mark', () => {
    const onlyIn = baseDoc();
    activeSequence(onlyIn).marks = { in: rt(5, 1) };
    expect(validateDocument(onlyIn).issues).toEqual([]);
    const onlyOut = baseDoc();
    activeSequence(onlyOut).marks = { out: rt(5, 1) };
    expect(validateDocument(onlyOut).issues).toEqual([]);
  });
  it('accepts the wave-2 track flags and a link group, and still rejects junk', () => {
    const doc = baseDoc();
    activeSequence(doc).tracks[0]!.solo = true;
    activeSequence(doc).tracks[0]!.targeted = true;
    activeSequence(doc).tracks.push({ id: 't_a1', kind: 'audio', name: 'A1', clips: ['c_2'], muted: false, locked: false });
    doc.clips['c_2'] = {
      id: 'c_2',
      track: 't_a1',
      media: 'm_a',
      in: rt(0, 1),
      dur: rt(10, 1),
      start: rt(0, 1),
      fx: [],
      speed: rt(1, 1),
      volume: 1,
      link: 'lk_pair1',
    };
    doc.clips['c_1']!.link = 'lk_pair1';
    expect(validateDocument(doc).issues).toEqual([]);

    // The id namespace is part of the contract: a link is not a clip id.
    const bad = structuredClone(doc);
    (bad.clips['c_1'] as { link: string }).link = 'c_1';
    expect(validateDocument(bad).ok).toBe(false);
  });

  it('accepts a CLIP marker and rejects one pinned to a clip that is gone', () => {
    const doc = baseDoc();
    doc.markers = {
      mk_a: { id: 'mk_a', clip: 'c_1', time: rt(3, 1), name: 'Punch in', color: 'orange' },
    };
    expect(validateDocument(doc).issues).toEqual([]);

    const orphan = structuredClone(doc);
    orphan.markers!['mk_a']!.clip = 'c_missing';
    const result = validateDocument(orphan);
    expect(result.ok).toBe(false);
    expect(result.issues[0]?.code).toBe('ref.missing_clip');
  });

  it('scopes the one-marker-per-instant rule to the clip', () => {
    const doc = baseDoc();
    doc.clips['c_2'] = { ...structuredClone(doc.clips['c_1']!), id: 'c_2', start: rt(10, 1) };
    activeSequence(doc).tracks[0]!.clips.push('c_2');
    // Same relative time on two different clips, plus the same number in
    // sequence time: three different instants, all legal.
    doc.markers = {
      mk_a: { id: 'mk_a', clip: 'c_1', time: rt(3, 1), name: 'A', color: 'cyan' },
      mk_b: { id: 'mk_b', clip: 'c_2', time: rt(3, 1), name: 'B', color: 'cyan' },
      mk_c: { id: 'mk_c', sequence: MAIN_SEQUENCE_ID, time: rt(3, 1), name: 'C', color: 'cyan' },
    };
    expect(validateDocument(doc).issues).toEqual([]);

    const clash = structuredClone(doc);
    clash.markers!['mk_d'] = { id: 'mk_d', clip: 'c_1', time: rt(6, 2), name: 'D', color: 'cyan' };
    const result = validateDocument(clash);
    expect(result.ok).toBe(false);
    expect(result.issues[0]?.code).toBe('marker.duplicate_time');
    expect(result.issues[0]?.message).toContain('on clip c_1');
  });
  it('accepts a track matte and rejects a dangling, self- or chained one', () => {
    const doc = baseDoc();
    activeSequence(doc).tracks.push({
      id: 't_v2', kind: 'video', name: 'V2', clips: ['c_2'], muted: false, locked: false,
    });
    doc.clips['c_2'] = { ...structuredClone(doc.clips['c_1']!), id: 'c_2', track: 't_v2' };
    doc.clips['c_1']!.trackMatte = { source: 'c_2', mode: 'luma' };
    expect(validateDocument(doc).issues).toEqual([]);

    // A source that is gone: the layer renders UNCUT, with nothing on screen
    // to say why. applyEdits refuses it; this catches a file that arrived
    // some other way.
    const dangling = structuredClone(doc);
    dangling.clips['c_1']!.trackMatte = { source: 'c_99', mode: 'luma' };
    expect(validateDocument(dangling).issues.map((i) => i.code)).toContain('matte.unknown_source');

    const self = structuredClone(doc);
    self.clips['c_1']!.trackMatte = { source: 'c_1', mode: 'alpha' };
    expect(validateDocument(self).issues.map((i) => i.code)).toContain('matte.self');

    const chained = structuredClone(doc);
    chained.clips['c_2']!.trackMatte = { source: 'c_1', mode: 'alpha' };
    expect(validateDocument(chained).issues.map((i) => i.code)).toContain('matte.chained');
  });
  it('accepts a split A/V pair and rejects a clip claiming a stream its media lacks', () => {
    const doc = baseDoc();
    // The picture half on V1 and the sound half on A1 — one take, two lanes.
    activeSequence(doc).tracks.push({
      id: 't_a1', kind: 'audio', name: 'A1', clips: ['c_2'], muted: false, locked: false,
    });
    doc.clips['c_1']!.streams = 'video';
    doc.clips['c_1']!.link = 'lk_1';
    doc.clips['c_2'] = {
      ...structuredClone(doc.clips['c_1']!),
      id: 'c_2',
      track: 't_a1',
      streams: 'audio',
      link: 'lk_1',
    };
    expect(validateDocument(doc).issues).toEqual([]);

    // A silent source has no sound half to read.
    const silent = structuredClone(doc);
    silent.media['m_a']!.hasAudio = false;
    const result = validateDocument(silent);
    expect(result.ok).toBe(false);
    expect(result.issues.map((i) => i.code)).toContain('clip.no_such_stream');
  });
});
