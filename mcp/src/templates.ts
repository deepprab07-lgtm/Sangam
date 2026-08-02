/**
 * The `.sgt` template STORE: where templates live on disk, how a caller names
 * one, and how a named one becomes the template object the
 * `instantiate_template` edit op needs.
 *
 * The format is `formats/src/template.ts`; the two operations (create from a
 * selection, instantiate into a document) are `engine/src/template.ts`. This
 * module is the thin layer between them and the command API — deliberately
 * the same shape as `ProjectSession.importLut` / `listLuts`: a directory under
 * the project, plain files, never clobbered.
 *
 * ## Why a REFERENCE crosses the wire, not a template
 *
 * `instantiate_template` needs the whole design — tracks, clips, effects,
 * animations, slots. That is ~10 kB of JSON for a modest lower third. Making
 * an agent paste it into `apply_edits` would mean reading the file (it has no
 * tool for that), spending thousands of tokens echoing it back, and risking a
 * single character of drift in a document that is JSON-Schema validated.
 *
 * So the wire op takes `template` as a STRING — a file name, the template's
 * id, or its name — and the HOST resolves it against `<project>/templates/`
 * before the op reaches the engine. An inline template object is still
 * accepted (the UI has just built one; a test wants a fixture; an agent is
 * carrying a design it generated), which is why the field is a union rather
 * than two fields: there is exactly one "which template" question.
 *
 * Resolution failure lists what IS there. Templates are otherwise
 * undiscoverable to an agent in standalone mode, where `list_templates` is a
 * UI-only host command — the error is the discovery path, and that is cheaper
 * than spending a tool slot on it (Doc 02 §6.1's ~40–60 budget).
 */

import { access, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import {
  parseTemplate,
  serializeTemplate,
  type MediaKind,
  type SangamTemplate,
  type SlotKind,
  type ValidationIssue,
} from '@sangam/formats';
import type { EditOp } from '@sangam/engine';
import { toEditOp, type EditOpInput } from './ops-schema.js';

/** Machine-readable failure, mirroring the shape edit ops and handlers use. */
export class TemplateStoreError extends Error {
  readonly code: string;
  readonly issues: ValidationIssue[];
  constructor(code: string, message: string, issues: ValidationIssue[] = []) {
    super(message);
    this.name = 'TemplateStoreError';
    this.code = code;
    this.issues = issues;
  }
}

export const TEMPLATE_EXT = '.sgt';

/** `<project>/templates/` — created on first save. */
export function templatesDir(projectDir: string): string {
  return join(projectDir, 'templates');
}

/** One slot as a form-builder needs it: what to ask for, and what it defaults to. */
export interface TemplateSlotSummary {
  key: string;
  label: string;
  /**
   * The format's own union, not a copy of it: this list gained `boolean` when
   * control effects arrived, and a hand-written duplicate here would have
   * silently made every parametric template unlistable.
   */
  kind: SlotKind;
  default?: string | number;
  /** Media slots: which media kinds are acceptable. */
  mediaKinds?: MediaKind[];
  /** True when the caller MUST supply a value (media slots never have defaults). */
  required: boolean;
  /** How many places in the design this slot writes (a colour slot may re-brand several layers). */
  targetCount: number;
}

/** What `list_templates` reports per `.sgt` — enough to build a fill-in form. */
export interface TemplateSummary {
  name: string;
  id: string;
  description?: string;
  fileName: string;
  path: string;
  durationSeconds: number;
  design: { width: number; height: number };
  slots: TemplateSlotSummary[];
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

export function summarizeTemplate(
  template: SangamTemplate,
  fileName: string,
  path: string,
): TemplateSummary {
  return {
    name: template.name,
    id: template.id,
    ...(template.description !== undefined ? { description: template.description } : {}),
    fileName,
    path,
    durationSeconds: round3(template.dur.num / template.dur.den),
    design: { width: template.design.width, height: template.design.height },
    slots: template.slots.map((slot) => ({
      key: slot.key,
      label: slot.label,
      kind: slot.kind,
      ...(slot.default !== undefined ? { default: slot.default } : {}),
      ...(slot.mediaKinds !== undefined ? { mediaKinds: slot.mediaKinds } : {}),
      required: slot.default === undefined,
      targetCount: (slot.targets?.length ?? 0) + (slot.clips?.length ?? 0),
    })),
  };
}

/** Turn a template name into a file name: "Podcast lower third" → podcast-lower-third.sgt */
function fileNameFor(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return `${slug.length > 0 ? slug : 'template'}${TEMPLATE_EXT}`;
}

async function exists(path: string): Promise<boolean> {
  return access(path)
    .then(() => true)
    .catch(() => false);
}

/**
 * Write a `.sgt` into `<project>/templates/`, uniquifying the name rather than
 * overwriting — the same discipline as media imports and LUTs. A template is
 * somebody's design; saving a new one must never silently replace it.
 */
export async function saveTemplate(
  projectDir: string,
  template: SangamTemplate,
): Promise<{ fileName: string; path: string }> {
  const dir = templatesDir(projectDir);
  await mkdir(dir, { recursive: true });
  const wanted = fileNameFor(template.name);
  const stem = basename(wanted, TEMPLATE_EXT);
  let candidate = join(dir, wanted);
  for (let n = 2; await exists(candidate); n++) {
    candidate = join(dir, `${stem}-${n}${TEMPLATE_EXT}`);
  }
  await writeFile(candidate, serializeTemplate(template), 'utf8');
  return { fileName: basename(candidate), path: candidate };
}

/** Every valid `.sgt` in the project, name-sorted. Invalid files are reported, not thrown. */
export async function listTemplates(
  projectDir: string,
): Promise<{ templates: TemplateSummary[]; invalid: Array<{ fileName: string; reason: string }> }> {
  const dir = templatesDir(projectDir);
  const entries = (await readdir(dir).catch(() => [] as string[]))
    .filter((e) => extname(e).toLowerCase() === TEMPLATE_EXT)
    .sort();
  const templates: TemplateSummary[] = [];
  const invalid: Array<{ fileName: string; reason: string }> = [];
  for (const fileName of entries) {
    const path = join(dir, fileName);
    const text = await readFile(path, 'utf8').catch(() => null);
    if (text === null) {
      invalid.push({ fileName, reason: 'could not be read' });
      continue;
    }
    const parsed = parseTemplate(text);
    if (!parsed.ok) {
      invalid.push({ fileName, reason: parsed.issues.map((i) => i.message).join('; ') });
      continue;
    }
    templates.push(summarizeTemplate(parsed.template, fileName, path));
  }
  templates.sort((a, b) => a.name.localeCompare(b.name));
  return { templates, invalid };
}

/**
 * Resolve a caller's reference — file name (with or without `.sgt`), template
 * id, or template name, case-insensitively — into the template itself.
 *
 * The not-found error LISTS what is available, because that is how an agent
 * discovers templates without a tool slot spent on it.
 */
export async function loadTemplate(projectDir: string, ref: string): Promise<SangamTemplate> {
  const wanted = ref.trim();
  if (wanted.length === 0) {
    throw new TemplateStoreError('template.bad_ref', 'template must name a template (file name, id, or name)');
  }
  if (wanted.includes('/') || wanted.includes('\\') || wanted.includes('..')) {
    throw new TemplateStoreError(
      'template.bad_ref',
      `template references name a template inside <project>/templates/, not a path — got "${ref}"`,
    );
  }
  const dir = templatesDir(projectDir);
  const entries = (await readdir(dir).catch(() => [] as string[])).filter(
    (e) => extname(e).toLowerCase() === TEMPLATE_EXT,
  );
  const lower = wanted.toLowerCase();
  const available: Array<{ fileName: string; id: string; name: string }> = [];
  let hit: SangamTemplate | null = null;

  for (const fileName of entries) {
    const text = await readFile(join(dir, fileName), 'utf8').catch(() => null);
    if (text === null) continue;
    const parsed = parseTemplate(text);
    if (!parsed.ok) {
      // A corrupt file the caller asked for by name is a different failure from
      // "no such template", and it must not be silently skipped.
      if (fileName.toLowerCase() === lower || `${fileName.toLowerCase()}${TEMPLATE_EXT}` === lower) {
        throw new TemplateStoreError(
          'template.invalid_file',
          `${fileName} is not a valid .sgt template`,
          parsed.issues,
        );
      }
      continue;
    }
    const t = parsed.template;
    available.push({ fileName, id: t.id, name: t.name });
    if (
      hit === null &&
      (fileName.toLowerCase() === lower ||
        basename(fileName, TEMPLATE_EXT).toLowerCase() === lower ||
        t.id.toLowerCase() === lower ||
        t.name.trim().toLowerCase() === lower)
    ) {
      hit = t;
    }
  }
  if (hit !== null) return hit;

  throw new TemplateStoreError(
    'template.unknown_ref',
    available.length === 0
      ? `no templates in ${dir} — create one from a selection first (the Motion workspace's Templates section, ` +
        `or the create_template command)`
      : `no template matches "${ref}". Available: ` +
        available.map((a) => `"${a.name}" (${a.fileName}, ${a.id})`).join(', '),
  );
}

/**
 * The one pre-pass every `apply_edits` entry point runs: turn validated wire
 * ops into engine ops, resolving `instantiate_template`'s string reference
 * against the project's templates directory on the way.
 *
 * Every other op kind is a pure `toEditOp`, so this stays the single place
 * that knows an op can need the filesystem.
 */
export async function resolveOps(inputs: EditOpInput[], projectDir: string): Promise<EditOp[]> {
  const ops: EditOp[] = [];
  for (const input of inputs) {
    if (input.op === 'instantiate_template' && typeof input.template === 'string') {
      const template = await loadTemplate(projectDir, input.template);
      ops.push(toEditOp({ ...input, template: template as unknown as Record<string, unknown> }));
      continue;
    }
    ops.push(toEditOp(input));
  }
  return ops;
}
