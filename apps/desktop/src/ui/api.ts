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
