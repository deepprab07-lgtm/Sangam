import { describe, expect, it } from 'vitest';
import { emptyDocument, type SangamDocument } from '../src/types.js';
import { rt } from '../src/time.js';
import { validateDocument } from '../src/validate.js';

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
  doc.tracks.push({ id: 't_v1', kind: 'video', name: 'V1', clips: ['c_1'], muted: false, locked: false });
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
    doc.tracks[0]!.clips.push('c_2');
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
    doc.tracks[0]!.clips.push('c_img');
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
    expect(doc.marks).toBeUndefined();
    expect(validateDocument(doc).issues).toEqual([]);
  });

  it('accepts point and span markers with comments', () => {
    const doc = baseDoc();
    doc.markers = {
      mk_1: { id: 'mk_1', time: rt(2, 1), name: 'Hook', color: 'cyan' },
      mk_2: { id: 'mk_2', time: rt(5, 1), name: 'Chorus', color: 'green', dur: rt(3, 2), comment: 'lift here' },
    };
    doc.marks = { in: rt(1, 1), out: rt(9, 1) };
    expect(validateDocument(doc).issues).toEqual([]);
  });

  it('rejects two markers at the same instant, however the rational is written', () => {
    const doc = baseDoc();
    doc.markers = {
      mk_1: { id: 'mk_1', time: rt(3, 1), name: 'a', color: 'cyan' },
      mk_2: { id: 'mk_2', time: rt(6, 2), name: 'b', color: 'blue' },
    };
    const result = validateDocument(doc);
    expect(result.ok).toBe(false);
    expect(result.issues[0]?.code).toBe('marker.duplicate_time');
  });

  it('rejects red (a schema enum error) and a negative marker time', () => {
    const doc = baseDoc();
    doc.markers = { mk_1: { id: 'mk_1', time: rt(1, 1), name: 'a', color: 'red' as never } };
    expect(validateDocument(doc).ok).toBe(false);

    const negative = baseDoc();
    negative.markers = { mk_1: { id: 'mk_1', time: rt(-1, 1), name: 'a', color: 'cyan' } };
    expect(validateDocument(negative).ok).toBe(false);
  });

  it('rejects an out mark that is not after the in mark', () => {
    const doc = baseDoc();
    doc.marks = { in: rt(5, 1), out: rt(2, 1) };
    const result = validateDocument(doc);
    expect(result.ok).toBe(false);
    expect(result.issues[0]?.code).toBe('marks.inverted');
  });

  it('allows a lone in mark or a lone out mark', () => {
    const onlyIn = baseDoc();
    onlyIn.marks = { in: rt(5, 1) };
    expect(validateDocument(onlyIn).issues).toEqual([]);
    const onlyOut = baseDoc();
    onlyOut.marks = { out: rt(5, 1) };
    expect(validateDocument(onlyOut).issues).toEqual([]);
  });
});
