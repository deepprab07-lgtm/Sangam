/**
 * run_script — the permission-gated escape hatch (Doc 02 §6.1: "full scripting
 * API access for the long tail, off by default per project").
 *
 * WHAT IT RUNS, AND WHY NOT SHELL
 * -------------------------------
 * A video editor that can run arbitrary shell on request is a remote-code-
 * execution hole wearing a timeline: the model is steered by transcripts,
 * file names and frame contents, all of which are attacker-reachable data
 * (Doc 02 §10's prompt-injection risk). So run_script does NOT execute shell,
 * JavaScript, or anything else with an escape from the sandbox. It executes a
 * SCRIPT OVER THE COMMAND API: an ordered list of steps, each one an
 * allow-listed command with JSON arguments, where a later step may reference
 * an earlier step's result.
 *
 * That reading is defensible for three reasons:
 *
 *  1. It grants no new CAPABILITY. Every command on the allow-list is already
 *     an individual tool the same caller can invoke. run_script only lets it
 *     COMPOSE them in one round trip — which is exactly the long tail Doc 02
 *     asks for (30 imports laid end to end, a per-clip pass over a 90-clip
 *     sequence) and exactly what a tool-at-a-time loop is bad at.
 *  2. It closes a real, documented wart: apply_edits cannot forward-reference
 *     IDs minted earlier in the same batch, so "add a track, then put a clip
 *     on it" is two round trips. A script step can read step 0's created ids
 *     through a ${0.results.0.created.0} reference.
 *  3. Its blast radius is the same as the tools it composes. In particular
 *     THE SOURCE-MEDIA GUARANTEE SURVIVES BY CONSTRUCTION: no command in the
 *     Sangam command API deletes or overwrites a source file (import copies,
 *     exports refuse to clobber, delete_clip removes a timeline reference and
 *     never a file), and run_script cannot reach the filesystem except through
 *     those commands. There is no path from a script to `rm`.
 *
 * THE GATE
 * --------
 * Off unless a HUMAN turned it on for THIS project, by writing
 * <project>/sangam.permissions.json. No tool can write that file: the command
 * API has no write-arbitrary-file command, and run_script's own allow-list
 * excludes anything that could (a tool that can enable its own escape hatch is
 * not gated). When disabled, the refusal is machine-readable and tells the
 * caller exactly what a human would have to do.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const SCRIPT_PERMISSION_FILE = 'sangam.permissions.json';

/** Hard ceiling regardless of what the permission file asks for. */
export const MAX_SCRIPT_STEPS = 200;
export const DEFAULT_MAX_SCRIPT_STEPS = 50;

export interface ScriptPermission {
  enabled: boolean;
  maxSteps: number;
  /** Why it is off, when it is off — surfaced in the refusal. */
  reason?: string;
}

export interface ScriptStep {
  cmd: string;
  args?: Record<string, unknown>;
  /** Optional label so later steps can say ${label.path} instead of ${0.path}. */
  as?: string;
}

export interface ScriptStepResult {
  step: number;
  cmd: string;
  ok: boolean;
  result?: unknown;
  error?: unknown;
}

export class ScriptError extends Error {
  readonly code: string;
  readonly detail: Record<string, unknown>;
  constructor(code: string, message: string, detail: Record<string, unknown> = {}) {
    super(message);
    this.code = code;
    this.detail = detail;
    this.name = 'ScriptError';
  }
}

/**
 * Read the per-project permission file. Absent or malformed = DISABLED (fail
 * closed); a parse error is reported rather than swallowed so a typo does not
 * look like a deliberate "off".
 */
export async function readScriptPermission(projectDir: string): Promise<ScriptPermission> {
  const path = join(projectDir, SCRIPT_PERMISSION_FILE);
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    return { enabled: false, maxSteps: DEFAULT_MAX_SCRIPT_STEPS, reason: 'no permission file' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return {
      enabled: false,
      maxSteps: DEFAULT_MAX_SCRIPT_STEPS,
      reason: `${SCRIPT_PERMISSION_FILE} is not valid JSON (${(err as Error).message})`,
    };
  }
  const raw = (parsed as { runScript?: unknown } | null)?.runScript;
  if (raw === true) return { enabled: true, maxSteps: DEFAULT_MAX_SCRIPT_STEPS };
  if (typeof raw === 'object' && raw !== null) {
    const cfg = raw as { enabled?: unknown; maxSteps?: unknown };
    const enabled = cfg.enabled === true;
    const asked = typeof cfg.maxSteps === 'number' && Number.isFinite(cfg.maxSteps) ? Math.floor(cfg.maxSteps) : DEFAULT_MAX_SCRIPT_STEPS;
    return {
      enabled,
      maxSteps: Math.min(MAX_SCRIPT_STEPS, Math.max(1, asked)),
      ...(enabled ? {} : { reason: `${SCRIPT_PERMISSION_FILE} has runScript.enabled != true` }),
    };
  }
  return {
    enabled: false,
    maxSteps: DEFAULT_MAX_SCRIPT_STEPS,
    reason: `${SCRIPT_PERMISSION_FILE} has no "runScript" key`,
  };
}

/** The refusal body: machine-readable, and it says what a human must do. */
export function disabledRefusal(projectDir: string, permission: ScriptPermission): Record<string, unknown> {
  return {
    ok: false,
    code: 'run_script.disabled',
    message:
      'run_script is OFF for this project. It is the escape hatch (Doc 02 §6.1) and is off by ' +
      'default per project; no tool can switch it on — a human has to.',
    reason: permission.reason ?? 'disabled',
    enable: {
      file: join(projectDir, SCRIPT_PERMISSION_FILE),
      contents: { runScript: { enabled: true, maxSteps: DEFAULT_MAX_SCRIPT_STEPS } },
      note:
        'Ask the user to create that file themselves. Everything run_script can do is also ' +
        'available one command at a time through the ordinary tools, which need no permission.',
    },
  };
}

/**
 * The allow-list for the APP's command API (live mode + the desktop host).
 * Deliberately the smallest set that covers the long tail: read the document,
 * compose edits, import, snapshot. Every name here is already an ordinary
 * tool, so a script grants composition, never new reach.
 *
 * Excluded on purpose: create_project/open_project (switching the project out
 * from under the user), every vision command (a 30-step script returning 30
 * images is a token bomb — look afterwards with get_frame), every job starter
 * (start_export, run_ai_job, make_proxy: asynchronous, poll them as tools),
 * undo/restore_snapshot (a script that rewinds itself mid-run is unreadable),
 * set_selection (the agent does not move the user's cursor), read_preview_file
 * and import_lut (file I/O), and run_script itself (no recursion).
 */
export const HOST_SCRIPT_COMMANDS: readonly string[] = [
  'get_summary',
  'get_selection',
  'list_media',
  'import_media',
  'apply_edits',
  'snapshot_project',
  'get_history',
];

/* ------------------------------------------------------------------ */
/* Reference resolution                                                */
/* ------------------------------------------------------------------ */

const REF = /\$\{([^}]+)\}/g;

function lookup(scope: Record<string, unknown>, path: string): unknown {
  const parts = path.split('.').map((p) => p.trim()).filter((p) => p.length > 0);
  let cursor: unknown = scope;
  for (const part of parts) {
    if (cursor === null || cursor === undefined) return undefined;
    if (Array.isArray(cursor)) {
      const index = Number(part);
      if (!Number.isInteger(index)) return undefined;
      cursor = cursor[index];
    } else if (typeof cursor === 'object') {
      cursor = (cursor as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return cursor;
}

/**
 * Substitute ${step.path} references from earlier results. A string that is
 * ENTIRELY one reference takes the referenced value with its type (so ids stay
 * strings and numbers stay numbers); a reference inside a longer string
 * interpolates as text. Unknown references are an error, never a silent
 * "undefined" that would reach the engine as a bad id.
 */
export function resolveRefs(value: unknown, scope: Record<string, unknown>): unknown {
  if (typeof value === 'string') {
    const whole = /^\$\{([^}]+)\}$/.exec(value);
    if (whole) {
      const found = lookup(scope, whole[1]!);
      if (found === undefined) {
        throw new ScriptError('run_script.bad_ref', `unresolved reference \${${whole[1]!}}`);
      }
      return found;
    }
    return value.replace(REF, (_m, path: string) => {
      const found = lookup(scope, path);
      if (found === undefined) {
        throw new ScriptError('run_script.bad_ref', `unresolved reference \${${path}}`);
      }
      return typeof found === 'string' ? found : JSON.stringify(found);
    });
  }
  if (Array.isArray(value)) return value.map((v) => resolveRefs(v, scope));
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = resolveRefs(v, scope);
    }
    return out;
  }
  return value;
}

/* ------------------------------------------------------------------ */
/* The runner                                                          */
/* ------------------------------------------------------------------ */

export interface RunScriptOptions {
  steps: unknown;
  /** Commands this mode is willing to run inside a script. */
  allow: ReadonlySet<string>;
  maxSteps: number;
  /** Execute one command. Rejects (or returns an error envelope) on failure. */
  invoke: (cmd: string, args: Record<string, unknown>) => Promise<unknown>;
  /** True when a result means "this failed" (error envelopes are not thrown). */
  isFailure?: (result: unknown) => boolean;
}

export interface RunScriptOutcome {
  ok: boolean;
  steps: ScriptStepResult[];
  /** Index of the step that stopped the run, when one did. */
  failedStep?: number;
}

/** Validate a step list without running anything (preflight). */
export function parseSteps(steps: unknown, allow: ReadonlySet<string>, maxSteps: number): ScriptStep[] {
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new ScriptError('run_script.bad_script', 'steps must be a non-empty array of {cmd, args?}');
  }
  if (steps.length > maxSteps) {
    throw new ScriptError(
      'run_script.too_long',
      `script has ${steps.length} steps; this project allows ${maxSteps}`,
      { maxSteps },
    );
  }
  return steps.map((raw, i) => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new ScriptError('run_script.bad_script', `step ${i} must be an object {cmd, args?}`);
    }
    const step = raw as { cmd?: unknown; args?: unknown; as?: unknown };
    if (typeof step.cmd !== 'string' || step.cmd.length === 0) {
      throw new ScriptError('run_script.bad_script', `step ${i} has no "cmd"`);
    }
    if (!allow.has(step.cmd)) {
      throw new ScriptError(
        'run_script.command_not_allowed',
        `step ${i}: "${step.cmd}" is not on the run_script allow-list`,
        { allowed: [...allow].sort() },
      );
    }
    if (step.args !== undefined && (typeof step.args !== 'object' || step.args === null || Array.isArray(step.args))) {
      throw new ScriptError('run_script.bad_script', `step ${i}: args must be a JSON object`);
    }
    if (step.as !== undefined && typeof step.as !== 'string') {
      throw new ScriptError('run_script.bad_script', `step ${i}: "as" must be a string label`);
    }
    return {
      cmd: step.cmd,
      ...(step.args !== undefined ? { args: step.args as Record<string, unknown> } : {}),
      ...(step.as !== undefined ? { as: step.as as string } : {}),
    };
  });
}

/**
 * Run the steps in order, stopping at the first failure (a script is a plan,
 * and half a plan that keeps going is worse than a stopped one). Individual
 * apply_edits batches stay transactional; the SCRIPT is not atomic, which is
 * why callers snapshot first and the outcome reports exactly how far it got.
 */
export async function runScriptSteps(options: RunScriptOptions): Promise<RunScriptOutcome> {
  const parsed = parseSteps(options.steps, options.allow, options.maxSteps);
  const isFailure = options.isFailure ?? (() => false);
  const scope: Record<string, unknown> = {};
  const results: ScriptStepResult[] = [];
  for (let i = 0; i < parsed.length; i++) {
    const step = parsed[i]!;
    let args: Record<string, unknown>;
    try {
      args = resolveRefs(step.args ?? {}, scope) as Record<string, unknown>;
    } catch (err) {
      results.push({
        step: i,
        cmd: step.cmd,
        ok: false,
        error: err instanceof ScriptError ? { code: err.code, message: err.message } : String(err),
      });
      return { ok: false, steps: results, failedStep: i };
    }
    let result: unknown;
    try {
      result = await options.invoke(step.cmd, args);
    } catch (err) {
      results.push({
        step: i,
        cmd: step.cmd,
        ok: false,
        error: { code: 'run_script.step_failed', message: err instanceof Error ? err.message : String(err) },
      });
      return { ok: false, steps: results, failedStep: i };
    }
    if (isFailure(result)) {
      results.push({ step: i, cmd: step.cmd, ok: false, error: result });
      return { ok: false, steps: results, failedStep: i };
    }
    scope[String(i)] = result;
    if (step.as !== undefined) scope[step.as] = result;
    results.push({ step: i, cmd: step.cmd, ok: true, result });
  }
  return { ok: true, steps: results };
}
