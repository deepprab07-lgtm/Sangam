// @vitest-environment node
/**
 * Unit tests for the escape hatch's two halves: the PERMISSION GATE (which
 * must fail closed) and the reference resolver (which must never hand the
 * engine an "undefined" id).
 */

import { describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_MAX_SCRIPT_STEPS,
  HOST_SCRIPT_COMMANDS,
  MAX_SCRIPT_STEPS,
  SCRIPT_PERMISSION_FILE,
  ScriptError,
  disabledRefusal,
  parseSteps,
  readScriptPermission,
  resolveRefs,
  runScriptSteps,
} from '../src/run-script.js';

async function projectWith(contents: string | null): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'sangam-script-perm-'));
  if (contents !== null) await writeFile(join(dir, SCRIPT_PERMISSION_FILE), contents);
  return dir;
}

describe('run_script permission gate', () => {
  it('is OFF when the project has no permission file', async () => {
    const dir = await projectWith(null);
    try {
      const perm = await readScriptPermission(dir);
      expect(perm.enabled).toBe(false);
      expect(perm.reason).toContain('no permission file');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('is OFF for an unrelated or malformed file (fails closed, and says why)', async () => {
    for (const contents of ['{"somethingElse": true}', 'not json at all', '{"runScript": false}']) {
      const dir = await projectWith(contents);
      try {
        const perm = await readScriptPermission(dir);
        expect(perm.enabled).toBe(false);
        expect(perm.reason).toBeTruthy();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  it('turns ON only for an explicit human opt-in, and clamps maxSteps', async () => {
    const shorthand = await projectWith('{"runScript": true}');
    const full = await projectWith('{"runScript": {"enabled": true, "maxSteps": 9999}}');
    const off = await projectWith('{"runScript": {"enabled": false, "maxSteps": 10}}');
    try {
      expect(await readScriptPermission(shorthand)).toMatchObject({
        enabled: true,
        maxSteps: DEFAULT_MAX_SCRIPT_STEPS,
      });
      expect(await readScriptPermission(full)).toMatchObject({ enabled: true, maxSteps: MAX_SCRIPT_STEPS });
      expect((await readScriptPermission(off)).enabled).toBe(false);
    } finally {
      await rm(shorthand, { recursive: true, force: true });
      await rm(full, { recursive: true, force: true });
      await rm(off, { recursive: true, force: true });
    }
  });

  it('refuses with instructions a HUMAN can act on (never a tool)', () => {
    const refusal = disabledRefusal('/tmp/proj', { enabled: false, maxSteps: 50, reason: 'no permission file' });
    expect(refusal['code']).toBe('run_script.disabled');
    const enable = refusal['enable'] as { file: string; contents: unknown; note: string };
    expect(enable.file).toBe(join('/tmp/proj', SCRIPT_PERMISSION_FILE));
    expect(enable.contents).toEqual({ runScript: { enabled: true, maxSteps: DEFAULT_MAX_SCRIPT_STEPS } });
    expect(enable.note).toContain('Ask the user');
    expect(String(refusal['message'])).toContain('a human has to');
  });

  it('never lists a command that could write the permission file or delete media', () => {
    // The guarantee is structural: the allow-list is read + compose + import.
    expect(HOST_SCRIPT_COMMANDS).not.toContain('run_script');
    expect(HOST_SCRIPT_COMMANDS).not.toContain('read_preview_file');
    expect(HOST_SCRIPT_COMMANDS).not.toContain('import_lut');
    expect(HOST_SCRIPT_COMMANDS).not.toContain('start_export');
    expect(HOST_SCRIPT_COMMANDS).not.toContain('run_ai_job');
    expect(HOST_SCRIPT_COMMANDS).not.toContain('open_project');
  });
});

describe('run_script step validation', () => {
  const allow = new Set(['get_summary', 'apply_edits']);

  it('rejects a command that is not on the allow-list, and names what is', () => {
    try {
      parseSteps([{ cmd: 'start_export' }], allow, 50);
      throw new Error('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(ScriptError);
      expect((err as ScriptError).code).toBe('run_script.command_not_allowed');
      expect((err as ScriptError).detail['allowed']).toEqual(['apply_edits', 'get_summary']);
    }
  });

  it('rejects an over-long script against the project cap', () => {
    const steps = Array.from({ length: 4 }, () => ({ cmd: 'get_summary' }));
    expect(() => parseSteps(steps, allow, 3)).toThrow(/4 steps/);
  });

  it('rejects malformed steps', () => {
    expect(() => parseSteps([], allow, 50)).toThrow(/non-empty/);
    expect(() => parseSteps(['get_summary'], allow, 50)).toThrow(/must be an object/);
    expect(() => parseSteps([{ cmd: 'get_summary', args: [] }], allow, 50)).toThrow(/JSON object/);
  });
});

describe('${ref} resolution', () => {
  const scope = { '0': { results: [{ created: ['t_abc'] }] }, track: { id: 't_xyz', n: 2 } };

  it('takes the referenced VALUE (not its string form) for a whole-string reference', () => {
    expect(resolveRefs('${0.results.0.created.0}', scope)).toBe('t_abc');
    expect(resolveRefs('${track.n}', scope)).toBe(2);
    expect(resolveRefs({ track: '${track.id}', start: 0 }, scope)).toEqual({ track: 't_xyz', start: 0 });
  });

  it('interpolates inside a longer string', () => {
    expect(resolveRefs('laid on ${track.id}', scope)).toBe('laid on t_xyz');
  });

  it('errors on an unresolved reference rather than passing undefined to the engine', () => {
    expect(() => resolveRefs('${0.results.5.created.0}', scope)).toThrow(/unresolved reference/);
    expect(() => resolveRefs({ deep: ['${nope}'] }, scope)).toThrow(/unresolved reference/);
  });
});

describe('the runner', () => {
  it('feeds each step the earlier results and stops at the first failure', async () => {
    const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
    const outcome = await runScriptSteps({
      steps: [
        { cmd: 'a', as: 'first' },
        { cmd: 'b', args: { id: '${first.id}' } },
        { cmd: 'c' },
      ],
      allow: new Set(['a', 'b', 'c']),
      maxSteps: 10,
      invoke: async (cmd, args) => {
        calls.push({ cmd, args });
        if (cmd === 'a') return { id: 'x_1' };
        if (cmd === 'b') return { ok: false, issues: ['nope'] };
        return { ok: true };
      },
      isFailure: (r) => (r as { ok?: boolean }).ok === false,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.failedStep).toBe(1);
    expect(calls).toEqual([
      { cmd: 'a', args: {} },
      { cmd: 'b', args: { id: 'x_1' } },
    ]);
    expect(outcome.steps).toHaveLength(2);
    expect(outcome.steps[1]!.error).toMatchObject({ ok: false });
  });

  it('reports a thrown step as a failure instead of crashing the server', async () => {
    const outcome = await runScriptSteps({
      steps: [{ cmd: 'boom' }],
      allow: new Set(['boom']),
      maxSteps: 10,
      invoke: async () => {
        throw new Error('ffmpeg exploded');
      },
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.steps[0]!.error).toMatchObject({ code: 'run_script.step_failed' });
  });
});
