/**
 * The wire schema is the ONE place an agent's JSON becomes an engine EditOp,
 * so every op the UI can do has to survive the round trip identically — the
 * "one command API" rule (Doc 02 §2). These cover the motion-graphics ops.
 */

import { describe, expect, it } from 'vitest';
import { editOpInput, toEditOp } from '../src/ops-schema.js';

function parse(input: unknown): ReturnType<typeof toEditOp> {
  return toEditOp(editOpInput.parse(input));
}

describe('add_shape_clip', () => {
  it('accepts seconds and converts them to exact rationals', () => {
    const op = parse({ op: 'add_shape_clip', track: 't_1', start: 1.5, shape: 'star', dur: 2 });
    expect(op).toMatchObject({
      op: 'add_shape_clip',
      track: 't_1',
      shape: 'star',
    });
    // Seconds land as EXACT rationals (normalised), never floats.
    expect(op.start).toEqual({ num: 3, den: 2 });
    expect(op.dur).toEqual({ num: 2, den: 1 });
  });

  it('passes every optional param through, and OMITS the ones not supplied', () => {
    const op = parse({
      op: 'add_shape_clip',
      track: 't_1',
      start: 0,
      shape: 'rectangle',
      width: 300,
      height: 120,
      x: -40,
      y: 20,
      rotation: 15,
      opacity: 80,
      fillColor: '#E5484D',
      fillOpacity: 90,
      strokeColor: '0xFFFFFF',
      strokeWidth: 4,
      radiusTopLeft: 30,
    });
    expect(op).toMatchObject({
      width: 300,
      height: 120,
      x: -40,
      y: 20,
      rotation: 15,
      opacity: 80,
      fillColor: '#E5484D',
      fillOpacity: 90,
      strokeColor: '0xFFFFFF',
      strokeWidth: 4,
      radiusTopLeft: 30,
    });
    expect('radius' in op).toBe(false);
    expect('points' in op).toBe(false);
  });

  it('rejects an unknown shape and an out-of-range point count', () => {
    expect(() => parse({ op: 'add_shape_clip', track: 't_1', start: 0, shape: 'blob' })).toThrow();
    expect(() => parse({ op: 'add_shape_clip', track: 't_1', start: 0, shape: 'star', points: 2 })).toThrow();
    expect(() => parse({ op: 'add_shape_clip', track: 't_1', start: 0, shape: 'star', width: -5 })).toThrow();
  });
});

describe('add_text_animator', () => {
  it('carries the whole range selector plus the property deltas', () => {
    const op = parse({
      op: 'add_text_animator',
      clip: 'c_1',
      selectorStart: 10,
      selectorEnd: 40,
      selectorOffset: -10,
      selectorUnits: 'characters',
      selectorShape: 'triangle',
      selectorEaseHigh: 50,
      selectorEaseLow: 25,
      x: 5,
      y: -30,
      scale: 150,
      rotation: 8,
      opacity: 0,
      tracking: 12,
      fillColor: '0x000000',
    });
    expect(op).toEqual({
      op: 'add_text_animator',
      clip: 'c_1',
      selectorStart: 10,
      selectorEnd: 40,
      selectorOffset: -10,
      selectorUnits: 'characters',
      selectorShape: 'triangle',
      selectorEaseHigh: 50,
      selectorEaseLow: 25,
      x: 5,
      y: -30,
      scale: 150,
      rotation: 8,
      opacity: 0,
      tracking: 12,
      fillColor: '0x000000',
    });
  });

  it('is valid with nothing but a clip (the engine fills every default)', () => {
    expect(parse({ op: 'add_text_animator', clip: 'c_1' })).toEqual({
      op: 'add_text_animator',
      clip: 'c_1',
    });
  });

  it('rejects an unknown selector shape or units', () => {
    expect(() => parse({ op: 'add_text_animator', clip: 'c_1', selectorShape: 'spiral' })).toThrow();
    expect(() => parse({ op: 'add_text_animator', clip: 'c_1', selectorUnits: 'furlongs' })).toThrow();
  });
});

describe('add_kinetic_captions', () => {
  it('converts word times and keeps the style', () => {
    const op = parse({
      op: 'add_kinetic_captions',
      track: 't_1',
      style: 'kinetic_typewriter',
      words: [
        { text: 'kya', start: 0.5, dur: 0.4 },
        { text: 'haal', start: { num: 9, den: 10 }, dur: 0.4 },
      ],
      fontSize: 64,
      y: 240,
    });
    expect(op).toMatchObject({
      op: 'add_kinetic_captions',
      track: 't_1',
      style: 'kinetic_typewriter',
      fontSize: 64,
      y: 240,
    });
    const words = (op as Extract<typeof op, { op: 'add_kinetic_captions' }>).words;
    expect(words.map((w) => w.text)).toEqual(['kya', 'haal']);
    expect(words[0]!.start).toEqual({ num: 1, den: 2 });
    expect(words[1]!.start).toEqual({ num: 9, den: 10 });
  });

  it('rejects an unknown style, an ASS style id, and an empty word list', () => {
    const words = [{ text: 'a', start: 0, dur: 1 }];
    expect(() => parse({ op: 'add_kinetic_captions', track: 't_1', style: 'sparkle', words })).toThrow();
    // The eight ASS styles belong to add_caption_track, not here.
    expect(() => parse({ op: 'add_kinetic_captions', track: 't_1', style: 'karaoke_fill', words })).toThrow();
    expect(() => parse({ op: 'add_kinetic_captions', track: 't_1', style: 'kinetic_rise', words: [] })).toThrow();
  });
});

describe('the ops surface stays complete', () => {
  it('round-trips every op kind the engine declares through the wire schema', () => {
    const samples: unknown[] = [
      { op: 'add_track', kind: 'video' },
      { op: 'add_shape_clip', track: 't_1', start: 0, shape: 'ellipse' },
      { op: 'add_text_clip', track: 't_1', start: 0, text: 'x' },
      { op: 'add_text_animator', clip: 'c_1' },
      { op: 'add_kinetic_captions', track: 't_1', style: 'kinetic_rise', words: [{ text: 'a', start: 0, dur: 1 }] },
      { op: 'set_animation', effect: 'fx_1', param: 'selectorOffset', keyframes: [{ t: 0, value: 0 }] },
    ];
    for (const sample of samples) {
      expect(() => parse(sample), JSON.stringify(sample)).not.toThrow();
    }
  });
});

describe('set_clip_props crop', () => {
  it('carries the zoom flag through, and omits it when not supplied', () => {
    const zoomed = parse({
      op: 'set_clip_props',
      clip: 'c_1',
      crop: { left: 0.1, top: 0.1, right: 0.1, bottom: 0.1, radius: 24, feather: 6, zoom: true },
    });
    expect(zoomed).toMatchObject({
      op: 'set_clip_props',
      clip: 'c_1',
      crop: { left: 0.1, radius: 24, feather: 6, zoom: true },
    });

    // Absent means the default: a crop that reveals what is behind it.
    const revealing = parse({
      op: 'set_clip_props',
      clip: 'c_1',
      crop: { left: 0.1, top: 0, right: 0.1, bottom: 0, radius: 0 },
    });
    expect((revealing as { crop: Record<string, unknown> }).crop).not.toHaveProperty('zoom');
    expect((revealing as { crop: Record<string, unknown> }).crop).not.toHaveProperty('feather');
  });
});

describe('set_clip_props trackMatte', () => {
  it('accepts the four modes and null, and refuses anything else', () => {
    for (const mode of ['alpha', 'alpha_inverted', 'luma', 'luma_inverted']) {
      expect(
        parse({ op: 'set_clip_props', clip: 'c_1', trackMatte: { source: 'c_2', mode } }),
      ).toMatchObject({ trackMatte: { source: 'c_2', mode } });
    }
    // null is how a matte is REMOVED; it must survive the schema rather than
    // being stripped as "no value supplied", which would make removal a no-op.
    expect(parse({ op: 'set_clip_props', clip: 'c_1', trackMatte: null })).toMatchObject({
      trackMatte: null,
    });
    expect(() =>
      parse({ op: 'set_clip_props', clip: 'c_1', trackMatte: { source: 'c_2', mode: 'chroma' } }),
    ).toThrow();
    // strictObject: a typo'd field is refused rather than silently dropped.
    expect(() =>
      parse({ op: 'set_clip_props', clip: 'c_1', trackMatte: { clip: 'c_2', mode: 'alpha' } }),
    ).toThrow();
  });
});

describe('markers, marks and three-point editing', () => {
  it('converts marker times to exact rationals and keeps the optional fields optional', () => {
    const full = parse({
      op: 'add_marker',
      time: 2.5,
      name: 'Hook',
      color: 'orange',
      dur: 1,
      comment: 'punch in',
    });
    expect(full).toEqual({
      op: 'add_marker',
      time: { num: 5, den: 2 },
      name: 'Hook',
      color: 'orange',
      dur: { num: 1, den: 1 },
      comment: 'punch in',
    });

    const bare = parse({ op: 'add_marker', time: { num: 1, den: 3 } });
    expect(bare).toEqual({ op: 'add_marker', time: { num: 1, den: 3 } });
    expect(bare).not.toHaveProperty('dur');
  });

  it('rejects red — the playhead colour is not a marker colour', () => {
    expect(() => parse({ op: 'add_marker', time: 1, color: 'red' })).toThrow();
  });

  it('carries a whole beat grid through as one add_markers op', () => {
    const op = parse({
      op: 'add_markers',
      markers: Array.from({ length: 200 }, (_, i) => ({ time: i * 0.5 })),
      color: 'blue',
      namePrefix: 'Beat',
    }) as { op: string; markers: unknown[]; color: string; namePrefix: string };
    expect(op.op).toBe('add_markers');
    expect(op.markers).toHaveLength(200);
    expect(op.markers[3]).toEqual({ time: { num: 3, den: 2 } });
    expect(op.color).toBe('blue');
    expect(op.namePrefix).toBe('Beat');
  });

  it('set_marker and set_marks distinguish "absent" from "null"', () => {
    expect(parse({ op: 'set_marker', marker: 'mk_1', dur: null, comment: null })).toEqual({
      op: 'set_marker',
      marker: 'mk_1',
      dur: null,
      comment: null,
    });
    expect(parse({ op: 'set_marker', marker: 'mk_1', name: 'X' })).toEqual({
      op: 'set_marker',
      marker: 'mk_1',
      name: 'X',
    });
    expect(parse({ op: 'set_marks', in: 2, out: null })).toEqual({
      op: 'set_marks',
      in: { num: 2, den: 1 },
      out: null,
    });
    expect(parse({ op: 'set_marks', out: 4 })).toEqual({ op: 'set_marks', out: { num: 4, den: 1 } });
  });

  it('round-trips insert_edit, overwrite_edit and set_track_props', () => {
    expect(parse({ op: 'insert_edit', track: 't_1', media: 'm_1', in: 3 })).toEqual({
      op: 'insert_edit',
      track: 't_1',
      media: 'm_1',
      in: { num: 3, den: 1 },
    });
    expect(parse({ op: 'overwrite_edit', track: 't_1', media: 'm_1', dur: 2.25 })).toEqual({
      op: 'overwrite_edit',
      track: 't_1',
      media: 'm_1',
      dur: { num: 9, den: 4 },
    });
    expect(parse({ op: 'set_track_props', track: 't_1', locked: true })).toEqual({
      op: 'set_track_props',
      track: 't_1',
      locked: true,
    });
    expect(parse({ op: 'set_track_props', track: 't_1', muted: false })).toEqual({
      op: 'set_track_props',
      track: 't_1',
      muted: false,
    });
  });

  it('rejects a marker op that names no marker', () => {
    expect(() => parse({ op: 'remove_marker' })).toThrow();
    expect(() => parse({ op: 'add_markers', markers: [] })).toThrow();
  });
});

describe('duck_audio', () => {
  it('converts speech ranges to exact rationals and passes the seven knobs as plain numbers', () => {
    const op = parse({
      op: 'duck_audio',
      clip: 'c_music',
      speech: [
        { start: 1.5, dur: 2 },
        { start: { num: 10, den: 3 }, dur: 0.25 },
      ],
      duckDb: -10,
      baseDb: -2,
      attackSeconds: 0.2,
      releaseSeconds: 0.8,
      leadSeconds: 0.1,
      holdSeconds: 0.3,
      mergeGapSeconds: 1,
    });
    expect(op).toEqual({
      op: 'duck_audio',
      clip: 'c_music',
      speech: [
        { start: { num: 3, den: 2 }, dur: { num: 2, den: 1 } },
        { start: { num: 10, den: 3 }, dur: { num: 1, den: 4 } },
      ],
      duckDb: -10,
      baseDb: -2,
      attackSeconds: 0.2,
      releaseSeconds: 0.8,
      leadSeconds: 0.1,
      holdSeconds: 0.3,
      mergeGapSeconds: 1,
    });
  });

  it('omits knobs that were not supplied, so the engine defaults apply', () => {
    const op = parse({ op: 'duck_audio', clip: 'c_music', speech: [{ start: 0, dur: 1 }] });
    expect(Object.keys(op).sort()).toEqual(['clip', 'op', 'speech']);
  });

  it('lets an EMPTY speech list through to the engine, which answers duck.no_speech', () => {
    // A wire-level "invalid edit op at index 0" would hide the real, coded
    // reason the caller needs to see.
    expect(parse({ op: 'duck_audio', clip: 'c_music', speech: [] })).toMatchObject({ speech: [] });
  });
});

describe('instantiate_template', () => {
  it('accepts an inline design and converts `at` to an exact rational', () => {
    const template = { version: 1, kind: 'sangam.template', id: 'sgt_x', name: 'X' };
    const op = parse({
      op: 'instantiate_template',
      template,
      at: 1.25,
      values: { headline: 'Namaste', accent: '#E5484D', size: 84 },
      tracks: { tt_1: 't_1' },
    });
    expect(op).toMatchObject({
      op: 'instantiate_template',
      at: { num: 5, den: 4 },
      values: { headline: 'Namaste', accent: '#E5484D', size: 84 },
      tracks: { tt_1: 't_1' },
    });
  });

  it('accepts a REFERENCE string on the wire — that is the whole point', () => {
    expect(() => editOpInput.parse({ op: 'instantiate_template', template: 'lower-third', at: 0 })).not.toThrow();
  });

  it('refuses to build an engine op from an UNRESOLVED reference', () => {
    // Reaching toEditOp with a string means an apply_edits entry point skipped
    // resolveOps — a wiring bug that must not reach the engine as a bad type.
    expect(() => parse({ op: 'instantiate_template', template: 'lower-third', at: 0 })).toThrow(
      /was not resolved/,
    );
  });
});

describe('track state, links and clip markers', () => {
  it('carries solo and targeting through set_track_props, omitting what was not asked for', () => {
    expect(parse({ op: 'set_track_props', track: 't_1', solo: true })).toEqual({
      op: 'set_track_props',
      track: 't_1',
      solo: true,
    });
    expect(parse({ op: 'set_track_props', track: 't_1', targeted: false })).toEqual({
      op: 'set_track_props',
      track: 't_1',
      targeted: false,
    });
  });

  it('passes the `unlinked` override on every gesture that propagates through a link', () => {
    for (const op of [
      { op: 'move_clip', clip: 'c_1', start: 2, unlinked: true },
      { op: 'trim_clip', clip: 'c_1', edge: 'out', to: 2, unlinked: true },
      { op: 'split_clip', clip: 'c_1', at: 2, unlinked: true },
      { op: 'delete_clip', clip: 'c_1', unlinked: true },
    ]) {
      expect(parse(op)).toMatchObject({ unlinked: true });
    }
  });

  it('link_clips needs two clips; unlink_clips needs one', () => {
    expect(parse({ op: 'link_clips', clips: ['c_1', 'c_2'] })).toEqual({
      op: 'link_clips',
      clips: ['c_1', 'c_2'],
    });
    expect(() => editOpInput.parse({ op: 'link_clips', clips: ['c_1'] })).toThrow();
    expect(parse({ op: 'unlink_clips', clips: ['c_1'] })).toEqual({ op: 'unlink_clips', clips: ['c_1'] });
    expect(() => editOpInput.parse({ op: 'unlink_clips', clips: [] })).toThrow();
  });

  it('scopes a marker to a clip, on one marker and in bulk', () => {
    expect(parse({ op: 'add_marker', time: 1.5, clip: 'c_1', name: 'Punch in' })).toEqual({
      op: 'add_marker',
      time: { num: 3, den: 2 },
      clip: 'c_1',
      name: 'Punch in',
    });
    const bulk = parse({
      op: 'add_markers',
      clip: 'c_1',
      markers: [{ time: 1 }, { time: 2, clip: 'c_2' }],
    });
    expect(bulk).toMatchObject({ clip: 'c_1' });
    expect((bulk as { markers: Array<Record<string, unknown>> }).markers[1]).toMatchObject({ clip: 'c_2' });
    // A sequence marker still carries no scope at all.
    expect(parse({ op: 'add_marker', time: 1 })).toEqual({ op: 'add_marker', time: { num: 1, den: 1 } });
  });
});

describe('linked A/V at placement', () => {
  it('carries linkAudio and audioTrack through add_clip and both three-point edits', () => {
    for (const op of ['add_clip', 'insert_edit', 'overwrite_edit'] as const) {
      const base =
        op === 'add_clip'
          ? { op, track: 't_v1', media: 'm_a', start: 2 }
          : { op, track: 't_v1', media: 'm_a' };
      const parsed = parse({ ...base, linkAudio: true, audioTrack: 't_a1' });
      expect(parsed).toMatchObject({ op, linkAudio: true, audioTrack: 't_a1' });
    }
  });

  it('OMITS them when they were not asked for, so the engine owns the default', () => {
    const op = parse({ op: 'add_clip', track: 't_v1', media: 'm_a', start: 0 });
    expect('linkAudio' in op).toBe(false);
    expect('audioTrack' in op).toBe(false);
  });
});
