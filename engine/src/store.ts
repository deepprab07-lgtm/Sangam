/**
 * ProjectStore: owns the live document, undo history, named snapshots, and
 * idempotent batch application. Persistence is a plain JSON file next to the
 * project's media/ and cache/ directories.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  emptyDocument,
  migrateDocument,
  newProjectId,
  validateDocument,
  type ProjectSettings,
  type SangamDocument,
  type ValidationIssue,
} from '@sangam/formats';
import { applyEdits, type ApplyError, type ApplyResult, type EditOp } from './ops.js';

export interface Snapshot {
  id: string;
  label: string;
  createdAt: string;
  doc: SangamDocument;
}

export interface HistoryEntry {
  /** Human-readable description, e.g. "Claude: tightened intro (4 ops)". */
  description: string;
  at: string;
  batchId?: string;
}

export class DocumentError extends Error {
  issues: ValidationIssue[];
  constructor(message: string, issues: ValidationIssue[]) {
    super(message);
    this.issues = issues;
  }
}

const MAX_UNDO_DEPTH = 200;

export class ProjectStore {
  private current: SangamDocument;
  private undoStack: Array<{ doc: SangamDocument; entry: HistoryEntry }> = [];
  private redoStack: Array<{ doc: SangamDocument; entry: HistoryEntry }> = [];
  private snapshots = new Map<string, Snapshot>();
  private appliedBatches = new Map<string, ApplyResult>();
  private historyLog: HistoryEntry[] = [];
  private snapshotCounter = 0;

  constructor(doc: SangamDocument) {
    this.current = doc;
  }

  static create(
    name: string,
    settings: ProjectSettings,
    /** `autoConform: false` when the caller NAMED the format — see Sequence.autoConform. */
    options: { autoConform?: boolean } = {},
  ): ProjectStore {
    return new ProjectStore(emptyDocument(newProjectId(), name, settings, options));
  }

  /**
   * Read a project from disk. Older format versions are converted HERE, at the
   * parse boundary, so exactly one document shape ever exists in memory
   * (formats/src/migrate.ts explains why that is the whole point). The
   * converted document is then validated like any other — a v1 file that was
   * already broken is still refused, with the same machine-readable issues.
   */
  static async load(path: string): Promise<ProjectStore> {
    const raw = migrateDocument(JSON.parse(await readFile(path, 'utf8')) as unknown);
    const validation = validateDocument(raw);
    if (!validation.ok) {
      throw new DocumentError(`refusing to load invalid document at ${path}`, validation.issues);
    }
    return new ProjectStore(raw as SangamDocument);
  }

  get doc(): SangamDocument {
    return this.current;
  }

  async save(path: string): Promise<void> {
    const validation = validateDocument(this.current);
    if (!validation.ok) {
      throw new DocumentError('refusing to persist invalid document', validation.issues);
    }
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(this.current, null, 2), 'utf8');
  }

  /**
   * Apply a batch of edit ops transactionally. `batchId` makes retries
   * idempotent: a batch already applied returns its recorded result without
   * touching the document again.
   */
  applyEdits(ops: EditOp[], options?: { description?: string; batchId?: string }): ApplyResult | ApplyError {
    if (options?.batchId) {
      const prior = this.appliedBatches.get(options.batchId);
      if (prior) return prior;
    }

    const outcome = applyEdits(this.current, ops);
    if (!outcome.ok) return outcome;

    const entry: HistoryEntry = {
      description: options?.description ?? `${ops.length} op(s)`,
      at: new Date().toISOString(),
      ...(options?.batchId !== undefined ? { batchId: options.batchId } : {}),
    };
    this.undoStack.push({ doc: this.current, entry });
    if (this.undoStack.length > MAX_UNDO_DEPTH) this.undoStack.shift();
    this.redoStack = [];
    this.historyLog.push(entry);
    this.current = outcome.doc;

    if (options?.batchId) this.appliedBatches.set(options.batchId, outcome);
    return outcome;
  }

  /** Replace the document wholesale (used by import and AI-job results). Validates first. */
  replaceDocument(doc: SangamDocument, description: string): void {
    const validation = validateDocument(doc);
    if (!validation.ok) {
      throw new DocumentError('refusing to apply invalid document', validation.issues);
    }
    this.undoStack.push({
      doc: this.current,
      entry: { description, at: new Date().toISOString() },
    });
    if (this.undoStack.length > MAX_UNDO_DEPTH) this.undoStack.shift();
    this.redoStack = [];
    this.historyLog.push({ description, at: new Date().toISOString() });
    this.current = doc;
  }

  undo(): boolean {
    const prev = this.undoStack.pop();
    if (!prev) return false;
    this.redoStack.push({
      doc: this.current,
      entry: { description: `undo of: ${prev.entry.description}`, at: new Date().toISOString() },
    });
    this.current = prev.doc;
    this.historyLog.push({ description: `undo: ${prev.entry.description}`, at: new Date().toISOString() });
    return true;
  }

  redo(): boolean {
    const next = this.redoStack.pop();
    if (!next) return false;
    this.undoStack.push({
      doc: this.current,
      entry: { description: 'redo', at: new Date().toISOString() },
    });
    this.current = next.doc;
    this.historyLog.push({ description: 'redo', at: new Date().toISOString() });
    return true;
  }

  /** Take a named snapshot of the current document. Returns the snapshot id. */
  snapshot(label: string): string {
    const id = `snap_${++this.snapshotCounter}`;
    this.snapshots.set(id, {
      id,
      label,
      createdAt: new Date().toISOString(),
      doc: structuredClone(this.current),
    });
    return id;
  }

  getSnapshot(id: string): Snapshot | undefined {
    return this.snapshots.get(id);
  }

  listSnapshots(): Array<Omit<Snapshot, 'doc'>> {
    return [...this.snapshots.values()].map(({ id, label, createdAt }) => ({ id, label, createdAt }));
  }

  restoreSnapshot(id: string): boolean {
    const snap = this.snapshots.get(id);
    if (!snap) return false;
    this.replaceDocument(structuredClone(snap.doc), `restore snapshot ${id} (${snap.label})`);
    return true;
  }

  history(): HistoryEntry[] {
    return [...this.historyLog];
  }
}
