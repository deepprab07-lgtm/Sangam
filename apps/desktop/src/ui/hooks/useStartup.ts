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
 * Runs AT MOST ONCE per window, as a module-level PROMISE that every mount
 * subscribes to.
 *
 * The obvious shape — a module boolean plus a `cancelled` flag in the effect —
 * is wrong here, and looked right until the panel was photographed: React 18's
 * StrictMode mounts each effect, tears it down, and mounts it again, so the
 * first run's cleanup sets `cancelled` and THROWS AWAY the result the second
 * run then declines to recompute. In the browser that showed up as a
 * first-run panel that never mentioned the project it had just failed to
 * reopen. A promise everyone awaits has neither problem: the work happens
 * once, and every mount — first, second, later — gets the same answer.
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

let boot: Promise<StartupState> | null = null;
/** Kept so a later mount settles synchronously instead of flashing the panel. */
let settled: StartupState | null = null;

/** Test seam: a fresh window is a fresh boot. */
export function resetStartupForTests(): void {
  boot = null;
  settled = null;
}

async function runBoot(onOpened: () => void | Promise<void>): Promise<StartupState> {
  const done = (patch: Partial<StartupState> = {}): StartupState => ({
    ...INITIAL,
    ...patch,
    settled: true,
  });
  try {
    // 1. Already open — by SANGAM_PROJECT_DIR, or because this window is
    //    reattaching to a host that has been running.
    const live = await invoke('poll_state', {});
    if (live.project !== null) return done();

    // 2. The environment named one and it did not open. Stop here.
    const shell = await loadShellInfo();
    if (shell.envProjectDir !== null) return done();

    // 3. Reopen the newest recent.
    const recent = lastProject();
    if (recent === null) return done();
    try {
      const opened = await invoke('open_project', { directory: recent.directory });
      // Re-remember: this refreshes `openedAt`, and stores the path the HOST
      // resolved rather than the one we happened to have saved.
      rememberProject({ directory: opened.directory, name: recent.name });
      await onOpened();
      return done();
    } catch (err) {
      // Moved, deleted, or corrupt. The first-run panel takes it from here —
      // the entry stays in the list, marked, so the user can see what happened
      // and remove it themselves.
      return done({ reopenDirectory: recent.directory, reopenError: describeError(err) });
    }
  } catch {
    // The host is not answering at all; the down banner is the honest surface
    // for that, not a project error. Settle so the UI stops waiting on us.
    return done();
  }
}

export function useStartup(onOpened: () => void | Promise<void>): StartupState {
  const [state, setState] = useState<StartupState>(() => settled ?? INITIAL);

  useEffect(() => {
    if (state.settled) return;
    let live = true;
    boot ??= runBoot(onOpened).then((result) => {
      settled = result;
      return result;
    });
    void boot.then((result) => {
      if (live) setState(result);
    });
    return () => {
      // Only stops THIS mount writing state; the promise itself is untouched,
      // which is the whole point (see the header).
      live = false;
    };
  }, [onOpened, state.settled]);

  return state;
}
