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
