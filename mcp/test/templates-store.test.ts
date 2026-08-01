/**
 * The `.sgt` template STORE — the layer that lets an agent write
 * `template: "podcast-lower-third"` instead of pasting a 10 kB design into
 * `apply_edits`.
 *
 * What matters here is the resolution contract: a reference names a file, an
 * id or a name; a bad reference LISTS what is available (that is how templates
 * are discovered without spending an MCP tool slot on it); and saving never
 * overwrites somebody's design.
 */

import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTemplate } from '@sangam/engine';
import { ProjectStore, applyEdits } from '@sangam/engine';
import { activeSequence, rt, type SangamDocument, type SangamTemplate } from '@sangam/formats';
import { editOpInput } from '../src/ops-schema.js';
import {
  TemplateStoreError,
  listTemplates,
  loadTemplate,
  resolveOps,
  saveTemplate,
  summarizeTemplate,
  templatesDir,
} from '../src/templates.js';

let dir: string;

/** A tiny document with one text layer, so createTemplate has a design to lift. */
function buildDoc(): SangamDocument {
  const store = ProjectStore.create('Template store test', {
    width: 1920,
    height: 1080,
    fps: rt(30, 1),
    sampleRate: 48000,
  });
  const track = store.applyEdits([{ op: 'add_track', kind: 'video' }]);
  if (!track.ok) throw new Error('add_track failed');
  const trackId = track.results[0]!.created[0]!;
  const text = store.applyEdits([
    { op: 'add_text_clip', track: trackId, start: rt(1, 1), text: 'Namaste dosto', fontSize: 84 },
  ]);
  if (!text.ok) throw new Error('add_text_clip failed');
  return store.doc;
}

function firstClipId(doc: SangamDocument): string {
  const id = Object.keys(doc.clips)[0];
  if (id === undefined) throw new Error('no clips');
  return id;
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sangam-templates-'));
});

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe('template store', () => {
  it('saves a .sgt under <project>/templates/ and never overwrites an existing design', async () => {
    const doc = buildDoc();
    const { template } = createTemplate(doc, { clips: [firstClipId(doc)], name: 'Lower Third' });

    const first = await saveTemplate(dir, template);
    expect(first.fileName).toBe('lower-third.sgt');
    const second = await saveTemplate(dir, template);
    expect(second.fileName).toBe('lower-third-2.sgt');

    const files = await readdir(templatesDir(dir));
    expect(files.sort()).toEqual(['lower-third-2.sgt', 'lower-third.sgt']);
    // The saved file really is a template, not a document.
    const text = await readFile(first.path, 'utf8');
    expect(JSON.parse(text).kind).toBe('sangam.template');
  });

  it('lists templates with their slots, so a UI can build a fill-in form', async () => {
    const { templates } = await listTemplates(dir);
    expect(templates.length).toBeGreaterThanOrEqual(1);
    const entry = templates[0]!;
    expect(entry.name).toBe('Lower Third');
    expect(entry.design).toEqual({ width: 1920, height: 1080 });
    // The text layer's own copy became a text slot with that copy as its default.
    const textSlot = entry.slots.find((s) => s.kind === 'text');
    expect(textSlot?.default).toBe('Namaste dosto');
    expect(textSlot?.required).toBe(false);
  });

  it('names an unreadable file instead of hiding it', async () => {
    await writeFile(join(templatesDir(dir), 'broken.sgt'), '{ not json', 'utf8');
    const { invalid } = await listTemplates(dir);
    expect(invalid.map((i) => i.fileName)).toContain('broken.sgt');
    await rm(join(templatesDir(dir), 'broken.sgt'));
  });

  it('resolves a reference by file name, stem, name and id', async () => {
    const byFile = await loadTemplate(dir, 'lower-third.sgt');
    const byStem = await loadTemplate(dir, 'lower-third');
    const byName = await loadTemplate(dir, 'Lower Third');
    const byId = await loadTemplate(dir, byFile.id);
    for (const t of [byStem, byName, byId]) expect(t.name).toBe('Lower Third');
    // Case does not matter — a human typing a name should not have to match it.
    expect((await loadTemplate(dir, 'LOWER THIRD')).id).toBe(byFile.id);
  });

  it('lists what IS available when the reference is unknown — the discovery path', async () => {
    await expect(loadTemplate(dir, 'nope')).rejects.toMatchObject({ code: 'template.unknown_ref' });
    const err = await loadTemplate(dir, 'nope').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TemplateStoreError);
    expect((err as Error).message).toContain('Lower Third');
    expect((err as Error).message).toContain('lower-third.sgt');
  });

  it('refuses a reference that is a path — templates live in one directory', async () => {
    await expect(loadTemplate(dir, '../../etc/passwd')).rejects.toMatchObject({ code: 'template.bad_ref' });
    await expect(loadTemplate(dir, 'sub/dir.sgt')).rejects.toMatchObject({ code: 'template.bad_ref' });
  });

  it('summarizes required-ness from the presence of a default', async () => {
    const template = await loadTemplate(dir, 'lower-third');
    const summary = summarizeTemplate(template, 'lower-third.sgt', 'x');
    for (const slot of summary.slots) {
      expect(slot.required).toBe(slot.default === undefined);
      expect(slot.targetCount).toBeGreaterThan(0);
    }
  });
});

describe('resolveOps — the pre-pass every apply_edits entry point runs', () => {
  it('turns an instantiate_template REFERENCE into the design before the engine sees it', async () => {
    const input = editOpInput.parse({
      op: 'instantiate_template',
      template: 'lower-third',
      at: 2.5,
      values: { headline: 'hi' },
    });
    const [op] = await resolveOps([input], dir);
    expect(op?.op).toBe('instantiate_template');
    const resolved = op as Extract<typeof op, { op: 'instantiate_template' }>;
    expect(typeof resolved.template).toBe('object');
    expect((resolved.template as SangamTemplate).kind).toBe('sangam.template');
    // Seconds became an exact rational, like every other time on the wire.
    expect(resolved.at).toEqual({ num: 5, den: 2 });
  });

  it('passes an INLINE template straight through (the UI has one in hand; a test has a fixture)', async () => {
    const template = await loadTemplate(dir, 'lower-third');
    const input = editOpInput.parse({
      op: 'instantiate_template',
      template: template as unknown as Record<string, unknown>,
      at: 0,
    });
    const [op] = await resolveOps([input], dir);
    const resolved = op as Extract<typeof op, { op: 'instantiate_template' }>;
    expect((resolved.template as SangamTemplate).id).toBe(template.id);
  });

  it('leaves every other op alone', async () => {
    const ops = await resolveOps(
      [editOpInput.parse({ op: 'add_track', kind: 'audio', name: 'A1' })],
      dir,
    );
    expect(ops).toEqual([{ op: 'add_track', kind: 'audio', name: 'A1' }]);
  });

  it('instantiating a resolved reference really writes the design into a document', async () => {
    const doc = buildDoc();
    const input = editOpInput.parse({ op: 'instantiate_template', template: 'lower-third', at: 4 });
    const ops = await resolveOps([input], dir);
    const outcome = applyEdits(doc, ops);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    // A new track carrying a new text layer, four seconds in — and NO template
    // id leaked into the document.
    const json = JSON.stringify(outcome.doc);
    for (const prefix of ['tt_', 'tc_', 'tfx_', 'tan_', 'ttr_', 'sl_', 'sgt_']) {
      expect(json.includes(`"${prefix}`)).toBe(false);
    }
    expect(activeSequence(outcome.doc).tracks.length).toBe(2);
  });
});
