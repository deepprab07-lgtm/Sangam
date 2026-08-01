/**
 * The sequence graph and the v1 → v2 migration.
 *
 * The migration cases are the load-bearing ones: every project anybody has
 * made so far is a v1 file, and "it still opens" is not something to find out
 * from a bug report.
 */

import { describe, expect, it } from 'vitest';
import { MAIN_SEQUENCE_ID, emptyDocument, type SangamDocument } from '../src/types.js';
import { rt } from '../src/time.js';
import { validateDocument } from '../src/validate.js';
import { isLegacyDocument, migrateDocument } from '../src/migrate.js';
import {
  MAX_NEST_DEPTH,
  activeSequence,
  childSequences,
  findCycleFrom,
  nestDepthBelow,
  nestHeightAbove,
  nestingPath,
  parentSequences,
  resolveSequenceRef,
  sequenceOfTrack,
  sequenceOrActive,
} from '../src/sequences.js';

const settings = { width: 1920, height: 1080, fps: rt(30, 1), sampleRate: 48000 };

/** A hand-written v1 document, exactly the shape that is on disk today. */
function v1Doc(): Record<string, unknown> {
  return {
    version: 1,
    id: 'proj_legacy',
    name: 'Old Project',
    settings: { width: 1280, height: 720, fps: { num: 30, den: 1 }, sampleRate: 48000 },
    media: {
      m_a: { id: 'm_a', path: 'a.mp4', kind: 'video', dur: { num: 30, den: 1 }, hasAudio: true },
    },
    tracks: [{ id: 't_v1', kind: 'video', name: 'V1', clips: ['c_1'], muted: false, locked: false }],
    clips: {
      c_1: {
        id: 'c_1',
        track: 't_v1',
        media: 'm_a',
        in: { num: 0, den: 1 },
        dur: { num: 5, den: 1 },
        start: { num: 0, den: 1 },
        fx: [],
        speed: { num: 1, den: 1 },
        volume: 1,
      },
    },
    effects: {},
    captionTracks: [
      {
        id: 'cap_1',
        style: 'word_pop',
        lang: 'hi-Latn',
        verticalPosition: 0.8,
        items: [
          { id: 'w_1', text: 'namaste', start: { num: 0, den: 1 }, dur: { num: 1, den: 2 }, line: 0 },
        ],
      },
    ],
    markers: {
      mk_seq: { id: 'mk_seq', time: { num: 2, den: 1 }, name: 'Hook', color: 'cyan' },
      mk_clip: { id: 'mk_clip', clip: 'c_1', time: { num: 1, den: 1 }, name: 'Punch', color: 'green' },
    },
    marks: { in: { num: 1, den: 1 }, out: { num: 4, den: 1 } },
  };
}

describe('v1 → v2 migration', () => {
  it('recognises a v1 document and leaves anything else alone', () => {
    expect(isLegacyDocument(v1Doc())).toBe(true);
    expect(isLegacyDocument(emptyDocument('p', 'n', settings))).toBe(false);
    expect(migrateDocument('nonsense')).toBe('nonsense');
  });

  it('moves the four sequence fields into one sequence and validates', () => {
    const doc = migrateDocument(v1Doc()) as SangamDocument;
    expect(doc.version).toBe(2);
    expect(Object.keys(doc.sequences)).toEqual([MAIN_SEQUENCE_ID]);
    expect(doc.activeSequence).toBe(MAIN_SEQUENCE_ID);

    const seq = activeSequence(doc);
    expect(seq.settings.width).toBe(1280);
    expect(seq.tracks).toHaveLength(1);
    expect(seq.captionTracks[0]?.items[0]?.text).toBe('namaste');
    expect(seq.marks).toEqual({ in: rt(1, 1), out: rt(4, 1) });
    // The project-wide maps are untouched: they were already flat and scoped
    // by the ids they carry.
    expect(Object.keys(doc.clips)).toEqual(['c_1']);
    expect(validateDocument(doc).issues).toEqual([]);
  });

  it('scopes v1 sequence markers and leaves clip markers alone', () => {
    const doc = migrateDocument(v1Doc()) as SangamDocument;
    expect(doc.markers?.['mk_seq']?.sequence).toBe(MAIN_SEQUENCE_ID);
    expect(doc.markers?.['mk_seq']?.clip).toBeUndefined();
    expect(doc.markers?.['mk_clip']?.clip).toBe('c_1');
    expect(doc.markers?.['mk_clip']?.sequence).toBeUndefined();
  });

  it('is deterministic and idempotent — the same file always migrates the same way', () => {
    const once = migrateDocument(v1Doc());
    const twice = migrateDocument(v1Doc());
    expect(JSON.stringify(once)).toBe(JSON.stringify(twice));
    // Re-running on the result is a no-op (it is no longer legacy).
    expect(migrateDocument(once)).toBe(once);
  });

  it('handles a minimal v1 file with no optional maps at all', () => {
    const bare = v1Doc();
    delete bare['markers'];
    delete bare['marks'];
    const doc = migrateDocument(bare) as SangamDocument;
    expect(doc.markers).toBeUndefined();
    expect(activeSequence(doc).marks).toBeUndefined();
    expect(validateDocument(doc).issues).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */

/** A document with `count` empty sequences named S0…S(count-1). */
function multiSeq(count: number): SangamDocument {
  const doc = emptyDocument('proj_x', 'Multi', settings);
  for (let i = 0; i < count; i++) {
    const id = `s_${i}` as const;
    doc.sequences[id] = { id, name: `S${i}`, settings, tracks: [], captionTracks: [] };
  }
  return doc;
}

/** Nest `child` inside `parent` by hand (track + nest media + clip). */
function nest(doc: SangamDocument, parent: string, child: string, suffix: string): void {
  const trackId = `t_${suffix}` as const;
  const clipId = `c_${suffix}` as const;
  const mediaId = `m_${suffix}` as const;
  doc.media[mediaId] = {
    id: mediaId,
    path: 'sequence',
    kind: 'sequence',
    dur: rt(86400, 1),
    hasAudio: true,
    sequence: child as `s_${string}`,
  };
  doc.sequences[parent]!.tracks.push({
    id: trackId,
    kind: 'video',
    name: 'V1',
    clips: [clipId],
    muted: false,
    locked: false,
  });
  doc.clips[clipId] = {
    id: clipId,
    track: trackId,
    media: mediaId,
    in: rt(0, 1),
    dur: rt(5, 1),
    start: rt(0, 1),
    fx: [],
    speed: rt(1, 1),
    volume: 1,
  };
}

describe('the nesting graph', () => {
  it('reads parents and children off the clips, not a second index', () => {
    const doc = multiSeq(3);
    nest(doc, 's_0', 's_1', 'a');
    nest(doc, 's_1', 's_2', 'b');
    expect(childSequences(doc, 's_0')).toEqual(['s_1']);
    expect(parentSequences(doc, 's_2')).toEqual(['s_1']);
    expect(nestDepthBelow(doc, 's_0')).toBe(3);
    expect(nestHeightAbove(doc, 's_2')).toBe(3);
    expect(nestingPath(doc, 's_0', 's_2')).toEqual(['s_0', 's_1', 's_2']);
    expect(nestingPath(doc, 's_2', 's_0')).toBeNull();
  });

  it('finds a cycle instead of recursing forever, and the validator refuses it', () => {
    const doc = multiSeq(2);
    nest(doc, 's_0', 's_1', 'a');
    nest(doc, 's_1', 's_0', 'b');
    expect(findCycleFrom(doc, 's_0')).toEqual(['s_0', 's_1', 's_0']);
    const result = validateDocument(doc);
    expect(result.ok).toBe(false);
    expect(result.issues[0]?.code).toBe('sequence.cycle');
    expect(result.issues[0]?.message).toContain('s_0 → s_1 → s_0');
  });

  it('refuses a document nested deeper than the bound', () => {
    const doc = multiSeq(MAX_NEST_DEPTH + 1);
    for (let i = 0; i < MAX_NEST_DEPTH; i++) nest(doc, `s_${i}`, `s_${i + 1}`, `x${i}`);
    const result = validateDocument(doc);
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.code === 'sequence.too_deep')).toBe(true);
  });

  it('accepts a document exactly at the bound', () => {
    const doc = multiSeq(MAX_NEST_DEPTH);
    for (let i = 0; i < MAX_NEST_DEPTH - 1; i++) nest(doc, `s_${i}`, `s_${i + 1}`, `x${i}`);
    expect(validateDocument(doc).issues).toEqual([]);
  });

  it('refuses nest media with no sequence, and a sequence field on ordinary media', () => {
    const doc = emptyDocument('p', 'n', settings);
    doc.media['m_1'] = { id: 'm_1', path: 'sequence', kind: 'sequence', dur: rt(1, 1), hasAudio: false };
    expect(validateDocument(doc).issues[0]?.code).toBe('media.nest_without_sequence');

    const other = emptyDocument('p', 'n', settings);
    other.media['m_1'] = {
      id: 'm_1',
      path: 'a.mp4',
      kind: 'video',
      dur: rt(1, 1),
      hasAudio: false,
      sequence: MAIN_SEQUENCE_ID,
    };
    expect(validateDocument(other).issues[0]?.code).toBe('media.sequence_on_non_nest');
  });

  it('refuses a track that appears in two sequences', () => {
    const doc = multiSeq(2);
    const track = { id: 't_x' as const, kind: 'video' as const, name: 'V1', clips: [], muted: false, locked: false };
    doc.sequences['s_0']!.tracks.push(track);
    doc.sequences['s_1']!.tracks.push(track);
    const result = validateDocument(doc);
    expect(result.ok).toBe(false);
    expect(result.issues[0]?.code).toBe('track.in_multiple_sequences');
  });

  it('resolves a sequence by id or by name, and says what exists when it cannot', () => {
    const doc = multiSeq(2);
    doc.sequences['s_0']!.name = 'Short 9x16';
    expect(resolveSequenceRef(doc, 's_0')?.id).toBe('s_0');
    expect(resolveSequenceRef(doc, 'short 9x16')?.id).toBe('s_0');
    expect(resolveSequenceRef(doc, 'nope')).toBeUndefined();
    expect(sequenceOrActive(doc).id).toBe(MAIN_SEQUENCE_ID);
    expect(() => sequenceOrActive(doc, 'nope')).toThrow(/sequences are:/);
  });

  it('answers which sequence a track belongs to', () => {
    const doc = multiSeq(2);
    nest(doc, 's_1', 's_0', 'a');
    expect(sequenceOfTrack(doc, 't_a')?.id).toBe('s_1');
    expect(sequenceOfTrack(doc, 't_missing')).toBeUndefined();
  });
});
