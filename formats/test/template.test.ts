/**
 * The `.sgt` template format: JSON Schema + referential integrity, with the
 * same machine-readable issue shape the document validator returns.
 */

import { describe, expect, it } from 'vitest';
import {
  parseTemplate,
  rt,
  serializeTemplate,
  SGT_SCHEMA_V1,
  validateTemplate,
  type SangamTemplate,
} from '../src/index.js';

/** A minimal but complete lower-third: one text layer, one text slot. */
function goodTemplate(): SangamTemplate {
  return {
    version: 1,
    kind: 'sangam.template',
    id: 'sgt_abcdefghij',
    name: 'Lower third',
    design: { width: 1920, height: 1080, fps: rt(30, 1) },
    dur: rt(4, 1),
    tracks: [{ id: 'tt_aaaa', kind: 'video', name: 'V1', clips: ['tc_aaaa'] }],
    clips: {
      tc_aaaa: {
        id: 'tc_aaaa',
        track: 'tt_aaaa',
        source: { virtual: 'text' },
        in: rt(0, 1),
        dur: rt(4, 1),
        start: rt(0, 1),
        fx: ['tfx_aaaa'],
        speed: rt(1, 1),
        volume: 1,
      },
    },
    effects: {
      tfx_aaaa: {
        id: 'tfx_aaaa',
        type: 'text.basic',
        params: { text: 'Your name here', color: '0xE5484D', fontSize: 64 },
      },
    },
    slots: [
      {
        id: 'sl_aaaa',
        key: 'headline',
        label: 'Headline',
        kind: 'text',
        default: 'Your name here',
        targets: [{ effect: 'tfx_aaaa', param: 'text' }],
      },
    ],
  };
}

function codes(template: unknown): string[] {
  return validateTemplate(template).issues.map((i) => i.code);
}

describe('.sgt schema', () => {
  it('is a versioned, self-identifying draft-2020-12 schema', () => {
    expect(SGT_SCHEMA_V1.$schema).toContain('2020-12');
    expect(SGT_SCHEMA_V1.properties.version).toEqual({ const: 1 });
    expect(SGT_SCHEMA_V1.properties.kind).toEqual({ const: 'sangam.template' });
    expect(SGT_SCHEMA_V1.additionalProperties).toBe(false);
  });

  it('accepts a well-formed template', () => {
    const result = validateTemplate(goodTemplate());
    expect(result.issues).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('rejects an unknown top-level field rather than silently keeping it', () => {
    const t = { ...goodTemplate(), bundledMedia: ['/Users/someone/footage.mp4'] };
    expect(codes(t)).toContain('template.schema');
  });

  it('rejects float seconds — rational time only', () => {
    const t = goodTemplate();
    (t.clips['tc_aaaa'] as unknown as { start: unknown }).start = 1.5;
    expect(codes(t)).toContain('template.schema');
  });

  it('rejects a document id leaking into a template (separate namespaces)', () => {
    const t = goodTemplate();
    t.tracks[0]!.clips = ['c_aaaa' as never];
    expect(codes(t)).toContain('template.schema');
  });
});

describe('.sgt referential integrity', () => {
  it('catches a clip on no track', () => {
    const t = goodTemplate();
    t.tracks[0]!.clips = [];
    expect(codes(t)).toContain('template.orphan_clip');
  });

  it('catches a track referencing a clip that does not exist', () => {
    const t = goodTemplate();
    t.tracks[0]!.clips = ['tc_zzzz'];
    expect(codes(t)).toContain('template.missing_clip');
  });

  it('catches a slot targeting a parameter the effect does not carry', () => {
    const t = goodTemplate();
    t.slots[0]!.targets = [{ effect: 'tfx_aaaa', param: 'nope' }];
    expect(codes(t)).toContain('template.missing_param');
  });

  it('catches a slot that writes nowhere', () => {
    const t = goodTemplate();
    t.slots[0]!.targets = [];
    expect(codes(t)).toContain('template.empty_slot');
  });

  it('catches two slots sharing a key', () => {
    const t = goodTemplate();
    t.slots.push({ ...t.slots[0]!, id: 'sl_bbbb' });
    expect(codes(t)).toContain('template.duplicate_slot_key');
  });

  it('catches overlapping clips in one lane', () => {
    const t = goodTemplate();
    t.clips['tc_bbbb'] = { ...t.clips['tc_aaaa']!, id: 'tc_bbbb', start: rt(2, 1) };
    t.tracks[0]!.clips.push('tc_bbbb');
    expect(codes(t)).toContain('template.track_overlap');
  });

  it('refuses a media slot that ships a default — a template carries no footage', () => {
    const t = goodTemplate();
    t.clips['tc_aaaa']!.source = { slot: 'sl_bbbb' };
    t.slots.push({
      id: 'sl_bbbb',
      key: 'footage',
      label: 'Footage',
      kind: 'media',
      clips: ['tc_aaaa'],
      default: '/Users/someone/footage.mp4',
    });
    expect(codes(t)).toContain('template.media_slot_default');
  });

  it('catches a clip filled by a slot that is not a media slot', () => {
    const t = goodTemplate();
    t.clips['tc_aaaa']!.source = { slot: 'sl_aaaa' };
    expect(codes(t)).toContain('template.slot_kind_mismatch');
  });

  it('catches unsorted keyframes', () => {
    const t = goodTemplate();
    t.animations = {
      tan_aaaa: {
        id: 'tan_aaaa',
        effect: 'tfx_aaaa',
        param: 'fontSize',
        keyframes: [
          { t: rt(2, 1), value: 10, ease: 'linear' },
          { t: rt(1, 1), value: 20, ease: 'linear' },
        ],
      },
    };
    expect(codes(t)).toContain('template.animation_unsorted');
  });
});

describe('.sgt serialization', () => {
  it('round-trips through JSON text', () => {
    const t = goodTemplate();
    const parsed = parseTemplate(serializeTemplate(t));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error('unreachable');
    expect(parsed.template).toEqual(t);
  });

  it('reports bad JSON as an issue rather than throwing', () => {
    const parsed = parseTemplate('{ not json');
    expect(parsed.ok).toBe(false);
    if (parsed.ok) throw new Error('unreachable');
    expect(parsed.issues[0]!.code).toBe('template.bad_json');
  });

  it('reports a structurally invalid template as issues, not a crash', () => {
    const parsed = parseTemplate(JSON.stringify({ version: 2 }));
    expect(parsed.ok).toBe(false);
    if (parsed.ok) throw new Error('unreachable');
    expect(parsed.issues.length).toBeGreaterThan(0);
  });
});
