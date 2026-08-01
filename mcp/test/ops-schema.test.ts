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
