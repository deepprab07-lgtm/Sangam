// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { asSeconds, planSilenceRemoval, type TimelineClipLite } from '../src/ui/hooks/silenceOps.ts';

function clip(overrides: Partial<TimelineClipLite> & Pick<TimelineClipLite, 'id'>): TimelineClipLite {
  return { media: 'm1', start: 0, dur: 10, in: 0, speed: 1, ...overrides };
}

describe('planSilenceRemoval', () => {
  it('splits a clip around a silence in the middle (no in-offset, speed 1)', () => {
    const plan = planSilenceRemoval('m1', [{ start: 4, dur: 2 }], [clip({ id: 'c1' })]);
    expect(plan.clips).toHaveLength(1);
    const c = plan.clips[0]!;
    expect(c.clipId).toBe('c1');
    expect(c.splitPoints).toEqual([4, 6]);
    expect(c.deleteSegments).toEqual([1]); // segments: [0-4] [4-6] [6-10]
    expect(plan.totalSilentSeconds).toBe(2);
  });

  it('maps silences through an in-offset clip (a trim into the middle of source media)', () => {
    // source range read by this clip is [5, 15); a silence at source [8,9)
    // lands at timeline [3, 4) given start=0.
    const c1 = clip({ id: 'c1', start: 0, dur: 10, in: 5, speed: 1 });
    const plan = planSilenceRemoval('m1', [{ start: 8, dur: 1 }], [c1]);
    expect(plan.clips).toHaveLength(1);
    const c = plan.clips[0]!;
    expect(c.splitPoints).toEqual([3, 4]);
    expect(c.deleteSegments).toEqual([1]);
    expect(plan.totalSilentSeconds).toBe(1);
  });

  it('deletes a whole clip with no splits when a silence fully covers its source range (a cut)', () => {
    // This clip is what's left after an earlier cut: source range [2, 5),
    // placed at timeline [10, 13). A silence spanning [0, 10) in source time
    // covers the entire clip.
    const c1 = clip({ id: 'c1', start: 10, dur: 3, in: 2, speed: 1 });
    const plan = planSilenceRemoval('m1', [{ start: 0, dur: 10 }], [c1]);
    expect(plan.clips).toHaveLength(1);
    const c = plan.clips[0]!;
    expect(c.splitPoints).toEqual([]);
    expect(c.deleteSegments).toEqual([0]);
    expect(c.clipStartSeconds).toBe(10);
    expect(c.clipEndSeconds).toBe(13);
    expect(plan.totalSilentSeconds).toBe(3);
  });

  it('handles multiple clips of the same media independently and sums their silent seconds', () => {
    // c1: source [0,10) at timeline [0,10). c2: source [20,30) at timeline [10,20).
    const c1 = clip({ id: 'c1', start: 0, dur: 10, in: 0 });
    const c2 = clip({ id: 'c2', start: 10, dur: 10, in: 20 });
    // Silence in c1's window and a separate silence in c2's window.
    const silences = [
      { start: 2, dur: 1 }, // -> c1 timeline [2,3)
      { start: 25, dur: 2 }, // -> c2 timeline [15,17)
    ];
    const plan = planSilenceRemoval('m1', silences, [c1, c2]);
    expect(plan.clips.map((p) => p.clipId).sort()).toEqual(['c1', 'c2']);

    const p1 = plan.clips.find((p) => p.clipId === 'c1')!;
    expect(p1.splitPoints).toEqual([2, 3]);
    expect(p1.deleteSegments).toEqual([1]);

    const p2 = plan.clips.find((p) => p.clipId === 'c2')!;
    expect(p2.splitPoints).toEqual([15, 17]);
    expect(p2.deleteSegments).toEqual([1]);

    expect(plan.totalSilentSeconds).toBe(3); // 1s + 2s
  });

  it('scales timeline positions and duration by clip speed', () => {
    // Half-speed-source read: dur=5 (timeline), speed=2 => source range [0,10).
    const c1 = clip({ id: 'c1', start: 0, dur: 5, in: 0, speed: 2 });
    const plan = planSilenceRemoval('m1', [{ start: 4, dur: 2 }], [c1]);
    const c = plan.clips[0]!;
    // source [4,6) -> timeline (4-0)/2=2 .. (6-0)/2=3
    expect(c.splitPoints).toEqual([2, 3]);
    expect(c.deleteSegments).toEqual([1]);
    expect(plan.totalSilentSeconds).toBe(1); // 1 timeline second removed
  });

  it('merges overlapping/adjacent silences (possibly out of order) into one gap', () => {
    const c1 = clip({ id: 'c1', start: 0, dur: 10, in: 0 });
    const silences = [
      { start: 6, dur: 1 }, // [6,7)
      { start: 2, dur: 2 }, // [2,4) — given out of order
      { start: 4, dur: 2 }, // [4,6) — touches the previous one, should merge
    ];
    const plan = planSilenceRemoval('m1', silences, [c1]);
    const c = plan.clips[0]!;
    // [2,4) + [4,6) merge into [2,6), plus separate [6,7) which also touches -> [2,7)
    expect(c.splitPoints).toEqual([2, 7]);
    expect(c.deleteSegments).toEqual([1]);
    expect(plan.totalSilentSeconds).toBe(5);
  });

  it('ignores clips that do not overlap any silence, on other media, or with non-positive dur/speed', () => {
    const untouched = clip({ id: 'c1', start: 0, dur: 10, in: 0 });
    const otherMedia = clip({ id: 'c2', media: 'm2', start: 0, dur: 10, in: 0 });
    const zeroDur = clip({ id: 'c3', start: 20, dur: 0, in: 0 });
    const zeroSpeed = clip({ id: 'c4', start: 30, dur: 5, in: 0, speed: 0 });
    // Silence far outside every clip's source window.
    const plan = planSilenceRemoval('m1', [{ start: 100, dur: 1 }], [untouched, otherMedia, zeroDur, zeroSpeed]);
    expect(plan.clips).toEqual([]);
    expect(plan.totalSilentSeconds).toBe(0);
  });

  it('clamps a silence that starts before the clip begins reading to the clip start', () => {
    // Clip reads source [5,15); silence [0,6) starts before that window.
    const c1 = clip({ id: 'c1', start: 100, dur: 10, in: 5, speed: 1 });
    const plan = planSilenceRemoval('m1', [{ start: 0, dur: 6 }], [c1]);
    const c = plan.clips[0]!;
    // overlap source [5,6) -> timeline [100, 101)
    expect(c.splitPoints).toEqual([101]);
    expect(c.deleteSegments).toEqual([0]);
    expect(c.clipStartSeconds).toBe(100);
  });

  it('asSeconds handles both plain numbers and {num,den} rationals', () => {
    expect(asSeconds(2.5)).toBe(2.5);
    expect(asSeconds({ num: 5, den: 2 })).toBe(2.5);
    expect(asSeconds({ num: 1, den: 0 })).toBe(0);
  });
});
