/**
 * `describe_capabilities` — the catalogue half.
 *
 * This is the only way an agent learns a vocabulary that is not in a tool
 * schema: effect types and their params, blend modes, caption styles, shapes,
 * and the track-matte modes. A capability missing here does not exist as far
 * as Claude is concerned, however well it renders — fourteen `.sgfx` effects
 * shipped invisible exactly that way.
 *
 * The catalogue is composed once (`catalogueSections`) and served by the
 * standalone server, the live proxy and the desktop host, so testing it here
 * tests all three.
 */

import { describe, expect, it } from 'vitest';
import { TRACK_MATTE_MODES } from '@sangam/formats';
import { catalogueSections } from '../src/capabilities.js';

describe('catalogueSections', () => {
  it('lists the track-matte modes, and they are the ones the engine accepts', () => {
    const all = catalogueSections({});
    expect(all.trackMatteModes).toEqual([...TRACK_MATTE_MODES]);
    // Not a copy that can drift: the same list the ops layer validates against.
    expect(all.trackMatteModes).toContain('luma_inverted');
  });

  it('honours the section filter, so one section does not drag the rest in', () => {
    const only = catalogueSections({ section: 'trackMatteModes' });
    expect(only.trackMatteModes).toBeDefined();
    expect(only.effects).toBeUndefined();
    expect(only.blendModes).toBeUndefined();
  });

  it('includes the .sgfx effect library, not just the hand-written specs', () => {
    // The regression that shipped: reading EFFECT_CATALOG directly made every
    // manifest-driven effect invisible. Asking for a category that ONLY the
    // manifests provide is the check that catches it.
    const blurs = catalogueSections({ section: 'effects', category: 'blur' }).effects ?? [];
    expect(blurs.length).toBeGreaterThan(0);
    expect(blurs.map((e) => e.type)).toContain('blur.gaussian');
  });
});
