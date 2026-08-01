/**
 * The window's side of the shell declaration (apps/desktop/src/host/shell.ts).
 *
 * TWO RULES, and they are different rules:
 *
 *  1. WHAT TO SHOW is decided by the HOST. `useShellInfo()` asks
 *     `get_shell_info` and the UI branches on `canPickDirectory`. It never
 *     tests `window.sangam` to work out which shell it is in, for the reason
 *     written at the top of the host file: that question already has one
 *     answer, declared by whoever owns the process, and a second (sniffed) one
 *     would eventually disagree with it. The `uiTransport` field the MCP
 *     switch reads is the same declaration.
 *
 *  2. HOW TO CALL IT is the preload bridge, because a native modal dialog is
 *     deliberately not on the command API (electron/preload.cjs says why: the
 *     command API is also served over loopback HTTP, and nothing on that port
 *     should be able to throw a modal window over the user's editor).
 *
 * So the flow is: ask the host whether a picker exists, then use the bridge.
 * If the host says yes and the bridge is missing anyway — a renderer running
 * against a preload from an older build — that is reported as a failure with
 * its own sentence, not swallowed into "the user pressed Cancel".
 */

import { useEffect, useState } from 'react';
import { invoke } from './api.ts';
import { describeError } from './hooks/errors.ts';
import type { CommandMap } from '../shared/commands.ts';

export type ShellInfo = CommandMap['get_shell_info']['result'];

export interface DirectoryPickResult {
  /** The user closed the dialog without choosing. Not an error. */
  canceled: boolean;
  directory: string | null;
  /** Why no dialog appeared at all. Shown verbatim. */
  error?: string;
}

interface DirectoryBridge {
  pickDirectory?: (options: {
    mode: 'new' | 'open';
    defaultPath?: string;
    title?: string;
    buttonLabel?: string;
  }) => Promise<DirectoryPickResult>;
}

function directoryBridge(): DirectoryBridge | null {
  const sangam = (globalThis as { sangam?: DirectoryBridge }).sangam;
  return sangam !== undefined && typeof sangam.pickDirectory === 'function' ? sangam : null;
}

/**
 * Open the native folder chooser. Only call this when the host said
 * `canPickDirectory` — the missing-bridge branch below is the build-mismatch
 * case, not the browser case (a browser is told there is no picker and never
 * gets here).
 */
export async function pickDirectory(options: {
  mode: 'new' | 'open';
  defaultPath?: string;
  title?: string;
  buttonLabel?: string;
}): Promise<DirectoryPickResult> {
  const bridge = directoryBridge();
  if (bridge?.pickDirectory === undefined) {
    return {
      canceled: false,
      directory: null,
      error:
        'this window has no folder chooser, although the app said it should. ' +
        'The window and the app may be from different builds — restart Sangam.',
    };
  }
  try {
    return await bridge.pickDirectory(options);
  } catch (err) {
    return { canceled: false, directory: null, error: describeError(err) };
  }
}

/**
 * Cached for the lifetime of the window: which shell we are in cannot change
 * while the app is running, and the first-run panel, the host banner and the
 * new-project form would otherwise each ask on mount.
 *
 * The env-project fields ride along in the same answer and are equally fixed —
 * the shell finished trying to open SANGAM_PROJECT_DIR before the window
 * loaded.
 */
let cached: ShellInfo | null = null;
let inFlight: Promise<ShellInfo> | null = null;

export async function loadShellInfo(): Promise<ShellInfo> {
  if (cached !== null) return cached;
  inFlight ??= invoke('get_shell_info', {}).then(
    (info) => {
      cached = info;
      inFlight = null;
      return info;
    },
    (err: unknown) => {
      inFlight = null;
      throw err;
    },
  );
  return inFlight;
}

/** Test seam — a fresh window is a fresh cache. */
export function resetShellInfoCache(): void {
  cached = null;
  inFlight = null;
}

/** What the UI shows before the host has answered, and if it never does. */
export const UNKNOWN_SHELL: ShellInfo = {
  kind: 'unknown',
  canPickDirectory: false,
  projectsDir: null,
  suggestedProjectDir: null,
  envProjectDir: null,
  envProjectError: null,
  project: null,
};

export function useShellInfo(): { shell: ShellInfo | null; error: string | null } {
  const [shell, setShell] = useState<ShellInfo | null>(cached);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (shell !== null) return;
    let cancelled = false;
    void loadShellInfo().then(
      (info) => {
        if (!cancelled) setShell(info);
      },
      (err: unknown) => {
        // A host that cannot answer this is a host that is down; the banner
        // says so. Recording the reason keeps it out of the console only.
        if (!cancelled) setError(describeError(err));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [shell]);

  return { shell, error };
}
