/**
 * The range selector is the load-bearing piece of the text-animator model:
 * every kinetic caption style, and every "text flies in word by word" effect,
 * is just this function sampled per character while its offset is keyframed.
 * So it is table-driven, with the edges in the table.
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RANGE_SELECTOR,
  RANGE_SHAPES,
  readRangeSelector,
  selectorAmount,
  selectorAmounts,
  type RangeSelector,
  type RangeShape,
} from '../src/textanim.js';

const sel = (over: Partial<RangeSelector> = {}): RangeSelector => ({ ...DEFAULT_RANGE_SELECTOR, ...over });

const near = (a: number, b: number, eps = 1e-9): boolean => Math.abs(a - b) <= eps;

describe('selectorAmount — coverage and edges', () => {
  it('selects everything at the 0..100% default', () => {
    expect(selectorAmounts(5, sel())).toEqual([1, 1, 1, 1, 1]);
  });

  it('selects nothing when the range is empty', () => {
    expect(selectorAmounts(4, sel({ start: 40, end: 40 }))).toEqual([0, 0, 0, 0]);
  });

  it('normalises a reversed range (start after end)', () => {
    expect(selectorAmounts(4, sel({ start: 100, end: 0 }))).toEqual([1, 1, 1, 1]);
  });

  it('returns 0 outside the character list and for an empty layer', () => {
    expect(selectorAmount(-1, 4, sel())).toBe(0);
    expect(selectorAmount(4, 4, sel())).toBe(0);
    expect(selectorAmount(0, 0, sel())).toBe(0);
  });

  it('covers a character partially when the square range crosses it', () => {
    // 4 characters, range 0..50% = character axis 0..2 → first two fully in.
    expect(selectorAmounts(4, sel({ start: 0, end: 50 }))).toEqual([1, 1, 0, 0]);
    // 0..62.5% = 0..2.5 → the third character is half covered.
    const amounts = selectorAmounts(4, sel({ start: 0, end: 62.5 }));
    expect(amounts.slice(0, 2)).toEqual([1, 1]);
    expect(near(amounts[2]!, 0.5)).toBe(true);
    expect(amounts[3]).toBe(0);
  });

  it('reads start/end/offset in character indices when units are characters', () => {
    const s = sel({ units: 'characters', start: 1, end: 3 });
    expect(selectorAmounts(5, s)).toEqual([0, 1, 1, 0, 0]);
  });

  it('slides the whole window by the offset — the kinetic-type mechanism', () => {
    const base = sel({ units: 'characters', start: 0, end: 1 });
    expect(selectorAmounts(4, { ...base, offset: 0 })).toEqual([1, 0, 0, 0]);
    expect(selectorAmounts(4, { ...base, offset: 1 })).toEqual([0, 1, 0, 0]);
    expect(selectorAmounts(4, { ...base, offset: 3 })).toEqual([0, 0, 0, 1]);
    // Off the end entirely.
    expect(selectorAmounts(4, { ...base, offset: 9 })).toEqual([0, 0, 0, 0]);
  });
});

describe('selectorAmount — every shape', () => {
  /** 5 characters, the whole line selected: centres sit at 0.1, 0.3 … 0.9. */
  const table: Array<{ shape: RangeShape; expected: number[] }> = [
    { shape: 'square', expected: [1, 1, 1, 1, 1] },
    { shape: 'ramp_up', expected: [0.1, 0.3, 0.5, 0.7, 0.9] },
    { shape: 'ramp_down', expected: [0.9, 0.7, 0.5, 0.3, 0.1] },
    { shape: 'triangle', expected: [0.2, 0.6, 1, 0.6, 0.2] },
    {
      shape: 'smooth',
      expected: [0.1, 0.3, 0.5, 0.7, 0.9].map((u) => (1 - Math.cos(2 * Math.PI * u)) / 2),
    },
  ];

  for (const { shape, expected } of table) {
    it(`shapes '${shape}' across the range`, () => {
      const amounts = selectorAmounts(5, sel({ shape }));
      expect(amounts).toHaveLength(expected.length);
      amounts.forEach((a, i) => expect(near(a, expected[i]!, 1e-9)).toBe(true));
    });
  }

  it('covers every shape the format declares', () => {
    expect(new Set(table.map((t) => t.shape))).toEqual(new Set(RANGE_SHAPES));
  });

  it('zeroes non-square shapes when a character centre falls outside the range', () => {
    // Range 0..1 character wide: only character 0's centre (0.5) is inside.
    const s = sel({ units: 'characters', start: 0, end: 1, shape: 'triangle' });
    expect(selectorAmounts(4, s)).toEqual([1, 0, 0, 0]);
  });

  it('gives every shape 0 for a zero-width range', () => {
    for (const shape of RANGE_SHAPES) {
      expect(selectorAmounts(3, sel({ shape, start: 50, end: 50 }))).toEqual([0, 0, 0]);
    }
  });
});

describe('selectorAmount — ease high / low', () => {
  it('is the identity when both eases are 0', () => {
    const plain = selectorAmounts(6, sel({ shape: 'ramp_up' }));
    const eased = selectorAmounts(6, sel({ shape: 'ramp_up', easeHigh: 0, easeLow: 0 }));
    expect(eased).toEqual(plain);
  });

  it('easeLow holds the amount near zero for longer', () => {
    const plain = selectorAmounts(6, sel({ shape: 'ramp_up' }));
    const eased = selectorAmounts(6, sel({ shape: 'ramp_up', easeLow: 100 }));
    // Early characters are pulled DOWN, and the curve still ends at the top.
    expect(eased[0]!).toBeLessThan(plain[0]!);
    expect(eased[5]!).toBeGreaterThan(0.5);
  });

  it('easeHigh reaches full amount sooner and eases into it', () => {
    const plain = selectorAmounts(6, sel({ shape: 'ramp_up' }));
    const eased = selectorAmounts(6, sel({ shape: 'ramp_up', easeHigh: 100 }));
    expect(eased[4]!).toBeGreaterThan(plain[4]!);
  });

  it('keeps every amount inside 0..1 at the extremes', () => {
    for (const shape of RANGE_SHAPES) {
      for (const easeHigh of [0, 50, 100]) {
        for (const easeLow of [0, 50, 100]) {
          for (const a of selectorAmounts(7, sel({ shape, easeHigh, easeLow }))) {
            expect(a).toBeGreaterThanOrEqual(0);
            expect(a).toBeLessThanOrEqual(1);
          }
        }
      }
    }
  });
});

describe('readRangeSelector', () => {
  it('fills every default from an empty param bag', () => {
    expect(readRangeSelector({})).toEqual(DEFAULT_RANGE_SELECTOR);
  });

  it('reads the prefixed params an animator effect stores', () => {
    expect(
      readRangeSelector({
        selectorStart: 10,
        selectorEnd: 60,
        selectorOffset: -5,
        selectorUnits: 'characters',
        selectorShape: 'triangle',
        selectorEaseHigh: 30,
        selectorEaseLow: 20,
      }),
    ).toEqual({
      start: 10,
      end: 60,
      offset: -5,
      units: 'characters',
      shape: 'triangle',
      easeHigh: 30,
      easeLow: 20,
    });
  });

  it('degrades an unknown shape/units to the default rather than throwing', () => {
    const s = readRangeSelector({ selectorShape: 'spiral', selectorUnits: 'furlongs' });
    expect(s.shape).toBe('square');
    expect(s.units).toBe('percent');
  });
});
