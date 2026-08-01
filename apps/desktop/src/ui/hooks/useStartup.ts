/**
 * What happens between the window appearing and the editor being usable.
 *
 * Every NLE reopens what you had open last time, and Sangam did not: the only
 * way into a project was the SANGAM_PROJECT_DIR environment variable, which a
 * Start Menu shortcut cannot set. This is the boot sequence that fixes it, and
 * the order matters more than the code:
 *
 *   1. Is a project ALREADY open? (`poll_state`.) The shell opens
 *      SANGAM_PROJECT_DIR before the window loads, so this is also how the
 *      environment override wins — it has already won by the time we look.
 *   2. Did the environment NAME a directory that failed to open?
 *      (`get_shell_info`.) Then stop, and say so. Quietly opening a different
 *      project than the one the machine was told to open would be the worst
 *      possible resolution of that conflict.
 *   3. Otherwise reopen the most recent project from the person's own recents
 *      (src/ui/prefs.ts). If the folder has moved or been deleted, that is not
 *      an error the user can act on from a dialog — it degrades to the
 *      first-run panel with the reason attached and the dead entry marked.
 *
 * Runs AT MOST ONCE per window. The guard is module-level rather than a ref
 * because React 18's StrictMode mounts every effect twice in development, and
 * "reopen the last project" is not something to do twice.
 */

import { useEffect, useState } from 'react';
import { invoke } from '../api.ts';
import { describeError } from './errors.ts';
import { lastProject, rememberProject } from '../prefs.ts';
import { loadShellInfo } from '../shell.ts';

export interface StartupState {
  /** False until the boot sequence above has finished (or given up). */
  settled: boolean;
  /** The directory we tried to reopen, when we tried. */
  reopenDirectory: string | null;
  /** Why it did not open. Shown verbatim beside the first-run panel. */
  reopenError: string | null;
}

const INITIAL: StartupState = { settled: false, reopenDirectory: null, reopenError: null };

let started = false;

/** Test seam: a fresh window is a fresh boot. */
export function resetStartupForTests(): void {
  started = false;
}

export function useStartup(onOpened: () => void | Promise<void>): StartupState {
  const [state, setState] = useState<StartupState>(INITIAL);

  useEffect(() => {
    if (started) {
      // A second mount (StrictMode, or a re-render of the shell) must not
      // re-run the sequence, but it must not leave the UI waiting either.
      setState((s) => (s.settled ? s : { ...s, settled: true }));
      return;
    }
    started = true;
    let cancelled = false;
    const settle = (patch: Partial<StartupState> = {}): void => {
      if (!cancelled) setState({ ...INITIAL, ...patch, settled: true });
    };

    void (async () => {
      try {
        // 1. Already open — by SANGAM_PROJECT_DIR, or because this window is
        //    reattaching to a host that has been running.
        const live = await invoke('poll_state', {});
        if (live.project !== null) {
          settle();
          return;
        }

        // 2. The environment named one and it did not open. Stop here.
        const shell = await loadShellInfo();
        if (shell.envProjectDir !== null) {
          settle();
          return;
        }

        // 3. Reopen the newest recent.
        const recent = lastProject();
        if (recent === null) {
          settle();
          return;
        }
        try {
          const opened = await invoke('open_project', { directory: recent.directory });
          // Re-remember: this refreshes `openedAt`, and stores the path the
          // HOST resolved rather than the one we happened to have saved.
          rememberProject({ directory: opened.directory, name: recent.name });
          await onOpened();
          settle();
        } catch (err) {
          // Moved, deleted, or corrupt. The first-run panel takes it from
          // here — the entry stays in the list, marked, so the user can see
          // what happened and remove it themselves.
          settle({ reopenDirectory: recent.directory, reopenError: describeError(err) });
        }
      } catch (err) {
        // The host is not answering at all; the down banner is the honest
        // surface for that, not a project error. Settle so the UI stops
        // waiting on us.
        void err;
        settle();
      }
    })();

    return () => {
      cancelled = true;
    };
    // onOpened is the store's `refresh`, which is stable (useCallback). Listing
    // it would still be safe — the module guard makes a re-run a no-op — but
    // an empty list says plainly that this is a once-per-window sequence.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return state;
}
