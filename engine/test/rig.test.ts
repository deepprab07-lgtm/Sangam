/**
 * Expression controls and parameter links — the rigging primitive.
 *
 * A rig is one knob many layers read. After Effects builds one with a null
 * layer full of Expression Controls and JavaScript expressions reading them;
 * this builds the same thing declaratively (`driven = control * scale +
 * offset`), because a document format that is final from day one cannot afford
 * a language it has to sandbox and version.
 *
 * WHAT THESE TESTS MEASURE, and why it is a run length rather than two pixels.
 * This project has already shipped a scale bug that survived for months behind
 * a test asserting "red here, black there" — both assertions held whether the
 * scale worked or not. So every "the control moved the picture" case here
 * COUNTS THE WIDTH of the white bar and compares numbers. A link that silently
 * did nothing would leave the bar at its stored size and fail.
 *
 * The other half is the one-command-API rule applied to pixels: the export
 * lane composes its filters differently from the frame server, so a link that
 * resolved in preview and not in export is exactly the two-paths failure, and
 * the encoded file is decoded back and measured rather than trusted.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activeSequence, emptyDocument, rt, type SangamDocument } from '@sangam/formats';
import { applyEdits, type EditOp } from '../src/ops.js';
import { applyLinks, controlEffects, controlLabel } from '../src/rig.js';
import { createTemplate, applyTemplate } from '../src/template.js';
import { FfmpegRenderer } from '../src/render/ffmpeg.js';

const run = promisify(execFile);
const renderer = new FfmpegRenderer();
let dir: string;

const W = 320;
const H = 180;
/** The shape's stored size. Every expectation below is relative to this. */
const BAR = 80;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'rig-'));
}, 30_000);

function edit(doc: SangamDocument, ops: EditOp[]): SangamDocument {
  const out = applyEdits(doc, ops);
  if (!out.ok) throw new Error(`apply failed: ${JSON.stringify(out.issues)}`);
  return out.doc;
}

/**
 * A white bar on a transparent canvas, with a `transform` on it — the layer
 * whose size the rig drives — and a `control.number` sitting on a SECOND clip,
 * which is where a rig actually lives (After Effects' null layer). Linking
 * across clips is the case worth pinning; a control beside the effect it drives
 * would pass even if the lookup only ever searched the same clip.
 */
function riggedDoc(): { doc: SangamDocument; transform: string; control: string } {
  let doc = emptyDocument('p', 'rig', { width: W, height: H, fps: rt(30, 1), sampleRate: 48000 });
  const seq = activeSequence(doc);
  seq.tracks.push({ id: 't_v1', kind: 'video', name: 'V1', clips: [], muted: false, locked: false });
  seq.tracks.push({ id: 't_v2', kind: 'video', name: 'V2', clips: [], muted: false, locked: false });

  doc = edit(doc, [
    { op: 'add_shape_clip', track: 't_v1', start: rt(0, 1), dur: rt(4, 1), shape: 'rectangle',
      width: BAR, height: BAR, fillColor: '0xFFFFFF' },
    // The rig lives on its own layer, above and drawing nothing.
    { op: 'add_shape_clip', track: 't_v2', start: rt(0, 1), dur: rt(4, 1), shape: 'rectangle',
      width: 1, height: 1, opacity: 0 },
  ]);
  const bar = Object.values(doc.clips).find((c) => c.track === 't_v1')!;
  const rig = Object.values(doc.clips).find((c) => c.track === 't_v2')!;

  doc = edit(doc, [
    { op: 'add_effect', clip: bar.id, type: 'transform', params: { scale: 100 } },
    { op: 'add_effect', clip: rig.id, type: 'control.number',
      params: { value: 100, label: 'Bar size', min: 50, max: 400 } },
  ]);
  const transform = Object.values(doc.effects).find((e) => e.type === 'transform')!.id;
  const control = Object.values(doc.effects).find((e) => e.type === 'control.number')!.id;
  return { doc, transform, control };
}

/** How many consecutive bright pixels the centre row carries. */
function barWidth(buf: Buffer, width = W): number {
  const row = Math.floor(H / 2);
  let n = 0;
  for (let x = 0; x < width; x++) {
    const i = (row * width + x) * 3;
    if (buf[i]! > 180 && buf[i + 1]! > 180 && buf[i + 2]! > 180) n++;
  }
  return n;
}

async function rawFrame(doc: SangamDocument, label: string, at = rt(1, 1)): Promise<Buffer> {
  const { png } = await renderer.renderFrame(doc, { at, width: W });
  const p = join(dir, `${label}.png`);
  await writeFile(p, png);
  const raw = join(dir, `${label}.raw`);
  await run('ffmpeg', ['-y', '-loglevel', 'error', '-i', p, '-f', 'rawvideo', '-pix_fmt', 'rgb24', raw]);
  return readFile(raw);
}

describe('a control drives the picture', () => {
  it('renders the CONTROL’s value, not the param’s own', async () => {
    const { doc, transform, control } = riggedDoc();

    // Unlinked: the stored scale of 100 draws the bar at its own size.
    const plain = barWidth(await rawFrame(doc, 'unlinked'));
    expect(plain).toBeGreaterThan(BAR - 6);
    expect(plain).toBeLessThan(BAR + 6);

    // Linked, control still at 100 — nothing should move.
    const linked = edit(doc, [
      { op: 'set_param_link', effect: transform, param: 'scale', from: control },
    ]);
    expect(barWidth(await rawFrame(linked, 'linked-100'))).toBeCloseTo(plain, -1);

    // Now turn the knob. Only the CONTROL changes; the transform's own stored
    // scale is untouched, and the bar must double anyway.
    const bigger = edit(linked, [
      { op: 'set_effect_params', effect: control, params: { value: 200 }, merge: true },
    ]);
    expect(bigger.effects[transform]!.params['scale']).toBe(100);
    const wide = barWidth(await rawFrame(bigger, 'linked-200'));
    expect(wide).toBeGreaterThan(plain * 1.8);
    expect(wide).toBeLessThan(plain * 2.2);
  }, 180_000);

  it('applies scale and offset — driven = control * scale + offset', async () => {
    const { doc, transform, control } = riggedDoc();
    // A knob reading 0..100 driving a 100..300% scale: the affine map is the
    // whole reason a link is not just an alias.
    const rigged = edit(doc, [
      { op: 'set_effect_params', effect: control, params: { value: 50 }, merge: true },
      { op: 'set_param_link', effect: transform, param: 'scale', from: control, scale: 2, offset: 100 },
    ]);
    // 50 * 2 + 100 = 200%.
    const width = barWidth(await rawFrame(rigged, 'affine'));
    expect(width).toBeGreaterThan(BAR * 1.8);
    expect(width).toBeLessThan(BAR * 2.2);
  }, 180_000);

  it('a KEYFRAMED control animates everything wired to it', async () => {
    const { doc, transform, control } = riggedDoc();
    const rigged = edit(doc, [
      { op: 'set_param_link', effect: transform, param: 'scale', from: control },
      { op: 'set_animation', effect: control, param: 'value', keyframes: [
        { t: rt(0, 1), value: 100, ease: 'linear' },
        { t: rt(2, 1), value: 300, ease: 'linear' },
      ] },
    ]);
    const early = barWidth(await rawFrame(rigged, 'anim-early', rt(1, 10)));
    const late = barWidth(await rawFrame(rigged, 'anim-late', rt(19, 10)));
    // Not "it changed" — it changed in the direction and roughly the amount
    // the keyframes say. ~100% at t=0.1s, ~290% at t=1.9s.
    expect(early).toBeLessThan(BAR + 10);
    expect(late).toBeGreaterThan(BAR * 2.4);
  }, 240_000);

  it('EXPORTS what it previews', async () => {
    const { doc, transform, control } = riggedDoc();
    const rigged = edit(doc, [
      { op: 'set_effect_params', effect: control, params: { value: 250 }, merge: true },
      { op: 'set_param_link', effect: transform, param: 'scale', from: control },
    ]);
    const preview = barWidth(await rawFrame(rigged, 'export-preview'));

    const out = join(dir, 'rig.mp4');
    await renderer.exportSequence(rigged, { outputPath: out, crf: 18 });
    const raw = join(dir, 'export.raw');
    await run('ffmpeg', ['-y', '-loglevel', 'error', '-ss', '1', '-i', out,
      '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', raw]);
    const exported = barWidth(await readFile(raw));

    expect(preview).toBeGreaterThan(BAR * 2.2);
    // Within a few pixels: the two lanes build different filter graphs, and
    // yuv420p chroma siting moves an edge by a pixel, not by a quarter.
    expect(Math.abs(exported - preview)).toBeLessThan(6);
  }, 300_000);

  it('reports a keyframed control as BAKED rather than pretending it animated', async () => {
    // A control's own animation cannot drive another effect's filter per frame
    // through the export's sendcmd — the target is a different filter — so it
    // is baked at the clip midpoint AND said out loud. Silently exporting a
    // frozen rig is the failure this warning exists to prevent.
    const { doc, transform, control } = riggedDoc();
    const rigged = edit(doc, [
      { op: 'set_param_link', effect: transform, param: 'scale', from: control },
      { op: 'set_animation', effect: control, param: 'value', keyframes: [
        { t: rt(0, 1), value: 100, ease: 'linear' },
        { t: rt(2, 1), value: 300, ease: 'linear' },
      ] },
    ]);
    const out = join(dir, 'rig-baked.mp4');
    const result = await renderer.exportSequence(rigged, { outputPath: out, crf: 30 });
    expect(result.warnings?.some((w) => w.includes(control))).toBe(true);
    expect(result.warnings?.some((w) => w.includes('baked'))).toBe(true);
  }, 300_000);
});

describe('the link is a lens, not a rewrite', () => {
  it('unlinking restores the param’s own stored value', async () => {
    const { doc, transform, control } = riggedDoc();
    let rigged = edit(doc, [
      { op: 'set_effect_params', effect: control, params: { value: 300 }, merge: true },
      { op: 'set_param_link', effect: transform, param: 'scale', from: control },
    ]);
    expect(barWidth(await rawFrame(rigged, 'lens-on'))).toBeGreaterThan(BAR * 2.4);

    rigged = edit(rigged, [
      { op: 'set_param_link', effect: transform, param: 'scale', from: null },
    ]);
    expect(rigged.effects[transform]!.links).toBeUndefined();
    // Back to 100% — because the stored value was never overwritten.
    const back = barWidth(await rawFrame(rigged, 'lens-off'));
    expect(back).toBeLessThan(BAR + 6);
  }, 240_000);

  it('leaves a param alone when the control’s type does not fit it', () => {
    const { doc, transform } = riggedDoc();
    const bar = Object.values(doc.clips).find((c) => c.track === 't_v1')!;
    let rigged = edit(doc, [
      { op: 'add_effect', clip: bar.id, type: 'control.color', params: { value: '#00FF00' } },
    ]);
    const colour = Object.values(rigged.effects).find((e) => e.type === 'control.color')!.id;
    rigged = edit(rigged, [
      { op: 'set_param_link', effect: transform, param: 'scale', from: colour },
    ]);
    // A colour wired to a size is a half-built rig, which people do. Writing
    // "#00FF00" into `scale` would render the layer at nothing; the honest
    // answer is the value the user last typed.
    const resolved = applyLinks(rigged, rigged.effects[transform]!);
    expect(resolved.params['scale']).toBe(100);
  });

  it('resolves nothing when the control was deleted out from under it', () => {
    const { doc, transform, control } = riggedDoc();
    const rigged = edit(doc, [
      { op: 'set_effect_params', effect: control, params: { value: 400 }, merge: true },
      { op: 'set_param_link', effect: transform, param: 'scale', from: control },
    ]);
    const orphaned = { ...rigged, effects: { ...rigged.effects } };
    delete orphaned.effects[control];
    expect(applyLinks(orphaned, orphaned.effects[transform]!).params['scale']).toBe(100);
  });
});

describe('refusals', () => {
  it('names each one with a code', () => {
    const { doc, transform, control } = riggedDoc();

    const unknown = applyEdits(doc, [
      { op: 'set_param_link', effect: transform, param: 'scale', from: 'fx_nope' },
    ]);
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.issues[0]?.code).toBe('link.unknown_control');

    // Linking to an ordinary effect is what makes a cycle possible, so it is
    // the refusal that keeps the graph one deep and render-time cycle
    // detection unnecessary.
    const notControl = applyEdits(doc, [
      { op: 'set_param_link', effect: transform, param: 'scale', from: transform },
    ]);
    expect(notControl.ok).toBe(false);
    if (!notControl.ok) expect(notControl.issues[0]?.code).toBe('link.not_a_control');

    const drivenControl = applyEdits(doc, [
      { op: 'set_param_link', effect: control, param: 'value', from: control },
    ]);
    expect(drivenControl.ok).toBe(false);
    if (!drivenControl.ok) expect(drivenControl.issues[0]?.code).toBe('link.control_target');

    const nan = applyEdits(doc, [
      { op: 'set_param_link', effect: transform, param: 'scale', from: control, scale: Number.NaN },
    ]);
    expect(nan.ok).toBe(false);
    if (!nan.ok) expect(nan.issues[0]?.code).toBe('link.bad_number');

    const noParam = applyEdits(doc, [
      { op: 'set_param_link', effect: transform, param: '  ', from: control },
    ]);
    expect(noParam.ok).toBe(false);
    if (!noParam.ok) expect(noParam.issues[0]?.code).toBe('link.bad_param');
  });

  it('relinking a param replaces its link rather than stacking two', () => {
    const { doc, transform, control } = riggedDoc();
    const bar = Object.values(doc.clips).find((c) => c.track === 't_v1')!;
    let rigged = edit(doc, [
      { op: 'add_effect', clip: bar.id, type: 'control.number', params: { value: 7 } },
    ]);
    const second = Object.values(rigged.effects)
      .filter((e) => e.type === 'control.number')
      .find((e) => e.id !== control)!.id;
    rigged = edit(rigged, [
      { op: 'set_param_link', effect: transform, param: 'scale', from: control },
      { op: 'set_param_link', effect: transform, param: 'scale', from: second },
    ]);
    expect(rigged.effects[transform]!.links).toHaveLength(1);
    expect(rigged.effects[transform]!.links![0]!.effect).toBe(second);
  });
});

describe('turning one knob', () => {
  it('set_effect_params REPLACES by default and MERGES on request', () => {
    const { doc, control } = riggedDoc();
    // The default, unchanged since the first op batch: a panel round-trips the
    // whole effect, so the whole effect is what it sends.
    const replaced = edit(doc, [
      { op: 'set_effect_params', effect: control, params: { value: 200 } },
    ]);
    expect(replaced.effects[control]!.params).toEqual({ value: 200 });

    // …which is a trap for a rig, where "turn the knob" is the commonest edit
    // there is and would otherwise throw away the label the panel shows and
    // the bounds its slider uses.
    const merged = edit(doc, [
      { op: 'set_effect_params', effect: control, params: { value: 200 }, merge: true },
    ]);
    expect(merged.effects[control]!.params).toEqual({
      value: 200, label: 'Bar size', min: 50, max: 400,
    });
  });
});

describe('controls as an inventory', () => {
  it('lists them and names them the way a panel needs', () => {
    const { doc, control } = riggedDoc();
    const controls = controlEffects(doc);
    expect(controls.map((c) => c.id)).toEqual([control]);
    expect(controlLabel(controls[0]!)).toBe('Bar size');
    // No label means the id, never a generated "Control 3": a rig with four
    // sliders called Control 1..4 is a rig nobody can use.
    expect(controlLabel({ id: 'fx_x', type: 'control.number', params: { value: 1 } } as never)).toBe('fx_x');
  });
});

describe('parametric templates', () => {
  /** A rigged design saved as a `.sgt`, controls and all. */
  function rigged(): SangamDocument {
    const { doc, transform, control } = riggedDoc();
    return edit(doc, [
      { op: 'set_effect_params', effect: control, params: { value: 150 }, merge: true },
      { op: 'set_param_link', effect: transform, param: 'scale', from: control },
    ]);
  }

  it('exposes every control as a slot — the whole point of a rig in a design', () => {
    const doc = rigged();
    const { template } = createTemplate(doc, {
      clips: Object.keys(doc.clips),
      name: 'Rigged bar',
    });
    const slot = template.slots.find((s) => s.kind === 'number' && s.label === 'Bar size');
    expect(slot).toBeDefined();
    expect(slot!.key).toBe('bar_size');
    expect(slot!.default).toBe(150);
    // The slot writes the CONTROL, not the driven param: one value in, and
    // every link follows at render time. A template with one knob and eight
    // links must still ask for one number.
    const target = template.effects[slot!.targets![0]!.effect]!;
    expect(target.type).toBe('control.number');
    expect(slot!.targets).toHaveLength(1);
  });

  it('carries the rig across the round trip, remapped to the new instance', async () => {
    const doc = rigged();
    const { template } = createTemplate(doc, { clips: Object.keys(doc.clips), name: 'Rigged bar' });

    // A fresh project — nothing of the original's ids survives.
    let fresh = emptyDocument('p2', 'instance', {
      width: W, height: H, fps: rt(30, 1), sampleRate: 48000,
    });
    const out = applyEdits(fresh, [
      { op: 'instantiate_template', template, at: rt(0, 1), values: { bar_size: 300 } },
    ]);
    if (!out.ok) throw new Error(JSON.stringify(out.issues));
    fresh = out.doc;

    // The link points at the NEW control, not the one it was authored against.
    const link = Object.values(fresh.effects).find((e) => (e.links ?? []).length > 0)!;
    const cited = fresh.effects[link.links![0]!.effect];
    expect(cited).toBeDefined();
    expect(cited!.type).toBe('control.number');
    expect(cited!.params['value']).toBe(300);

    // …and the picture obeys it. 300% of an 80px bar is wider than the frame,
    // so measure against a 200 the same way instead.
    const width = barWidth(await rawFrame(fresh, 'template-300'));
    expect(width).toBeGreaterThan(BAR * 2.4);
  }, 240_000);

  it('drops a link whose control was left out of the selection, and SAYS SO', () => {
    const doc = rigged();
    const bar = Object.values(doc.clips).find((c) => c.track === 't_v1')!;
    const { template, warnings } = createTemplate(doc, { clips: [bar.id], name: 'Half a rig' });
    expect(warnings.some((w) => w.includes('control link'))).toBe(true);
    for (const fx of Object.values(template.effects)) expect(fx.links).toBeUndefined();
    // The design still renders — at the driven param's own stored value.
    const transform = Object.values(template.effects).find((e) => e.type === 'transform')!;
    expect(transform.params['scale']).toBe(100);
  });

  it('a checkbox control becomes a boolean slot that refuses "yes"', () => {
    let doc = riggedDoc().doc;
    const bar = Object.values(doc.clips).find((c) => c.track === 't_v1')!;
    doc = edit(doc, [
      { op: 'add_effect', clip: bar.id, type: 'control.checkbox',
        params: { value: 'off', label: 'Show badge' } },
    ]);
    const { template } = createTemplate(doc, { clips: Object.keys(doc.clips), name: 'Switched' });
    const slot = template.slots.find((s) => s.kind === 'boolean')!;
    expect(slot.key).toBe('show_badge');
    expect(slot.default).toBe('off');

    const fresh = emptyDocument('p3', 'x', { width: W, height: H, fps: rt(30, 1), sampleRate: 48000 });
    const bad = applyEdits(fresh, [
      { op: 'instantiate_template', template, at: rt(0, 1), values: { show_badge: 'yes' } },
    ]);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.issues[0]?.code).toBe('template.bad_slot_value');

    const good = applyEdits(fresh, [
      { op: 'instantiate_template', template, at: rt(0, 1), values: { show_badge: 'on' } },
    ]);
    expect(good.ok).toBe(true);
  });

  it('a point control becomes two number slots, x and y', () => {
    let doc = riggedDoc().doc;
    const bar = Object.values(doc.clips).find((c) => c.track === 't_v1')!;
    doc = edit(doc, [
      { op: 'add_effect', clip: bar.id, type: 'control.point',
        params: { x: 10, y: -20, label: 'Origin' } },
    ]);
    const { template } = createTemplate(doc, { clips: Object.keys(doc.clips), name: 'Placed' });
    const keys = template.slots.map((s) => s.key);
    expect(keys).toContain('origin_x');
    expect(keys).toContain('origin_y');
    expect(template.slots.find((s) => s.key === 'origin_y')!.default).toBe(-20);
  });

  it('refuses a hand-edited .sgt whose link points at something that is not a control', () => {
    const doc = rigged();
    const { template } = createTemplate(doc, { clips: Object.keys(doc.clips), name: 'Rigged bar' });
    const tampered = structuredClone(template);
    const driven = Object.values(tampered.effects).find((e) => (e.links ?? []).length > 0)!;
    driven.links![0]!.effect = driven.id;
    const fresh = emptyDocument('p4', 'x', { width: W, height: H, fps: rt(30, 1), sampleRate: 48000 });
    expect(() => applyTemplate(fresh, { template: tampered, at: rt(0, 1) })).toThrow(
      /control/,
    );
  });
});
