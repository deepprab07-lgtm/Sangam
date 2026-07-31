/**
 * Command-API client. In the browser (dev) it POSTs to the HTTP host; inside
 * Electron the preload exposes window.sangam.invoke over IPC. Same contract
 * either way.
 */

import {
  isCommandError,
  type CommandMap,
  type CommandName,
} from '../shared/commands.ts';

declare global {
  interface Window {
    sangam?: {
      invoke: (cmd: string, args: unknown) => Promise<unknown>;
    };
  }
}

export class ApiError extends Error {
  code: string;
  issues: unknown;
  constructor(code: string, message: string, issues?: unknown) {
    super(message);
    this.code = code;
    this.issues = issues;
  }
}

export async function invoke<C extends CommandName>(
  cmd: C,
  args: CommandMap[C]['args'],
): Promise<CommandMap[C]['result']> {
  let payload: unknown;
  if (window.sangam) {
    payload = await window.sangam.invoke(cmd, args);
  } else {
    const res = await fetch('/api/command', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cmd, args }),
    });
    payload = await res.json();
  }
  if (isCommandError(payload)) {
    throw new ApiError(payload.error.code, payload.error.message, payload.error.issues);
  }
  return payload as CommandMap[C]['result'];
}

/**
 * Raw transport for get_job_status only: the frozen contract returns a
 * top-level `error: string` on a FAILED job, which isCommandError() would
 * misclassify as a transport-error envelope — callers must check `state`
 * first (docs/engineering/mcp.md "known warts").
 */
export async function invokeRaw(cmd: string, args: unknown): Promise<unknown> {
  if (window.sangam) {
    return window.sangam.invoke(cmd, args);
  }
  const res = await fetch('/api/command', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cmd, args }),
  });
  return res.json();
}
