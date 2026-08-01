/**
 * The way into a project.
 *
 * WHAT THIS REPLACES. The app used to answer "no project open" with a banner
 * reading *"Restart it as `pnpm -C apps/desktop dev:all`"* — build
 * instructions, inside an installed application, with no alternative: nothing
 * in the UI called `create_project` or `open_project`, and the only door was
 * an environment variable a Start Menu shortcut cannot set.
 *
 * So this panel is not decoration; it is the door. New project, Open project,
 * and the projects you had open before.
 *
 * DESIGN NOTES worth keeping:
 *
 *  - It is a full scrim, not a banner. With no project open every panel behind
 *    it is dead — a bin with nothing to import into, a viewer with nothing to
 *    render. A strip of text above a disabled editor invites people to try the
 *    editor.
 *
 *  - The folder is ALWAYS a typed path, and the native chooser fills it in.
 *    Not "picker in Electron, text field in the browser": one control, with an
 *    extra button where a chooser exists. That keeps the browser path a
 *    first-class route rather than a degraded one, lets anyone paste a path
 *    they already have, and — not least — makes the flow drivable by the
 *    Electron smoke test, which cannot click through a native modal.
 *
 *  - Whether the chooser exists is the HOST's answer (`get_shell_info`), never
 *    a `window.sangam` sniff. src/ui/shell.ts and src/host/shell.ts explain
 *    why at length; the short version is that the same question is already
 *    answered once, by the process, for the MCP switch.
 *
 *  - A recent whose folder is gone is shown, marked and removable — never
 *    silently dropped and never silently offered. And when the check itself
 *    could not run, the panel says the check could not run instead of implying
 *    every entry is fine.
 *
 * Everything here goes through the command API (`create_project`,
 * `open_project`, `probe_project_dirs`) — the same commands an agent has. No
 * side doors, per Doc 02 §2.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CircleAlert,
  Clock,
  FolderOpen,
  FolderPlus,
  Loader2,
  Plus,
  X,
} from 'lucide-react';
import { invoke } from '../api.ts';
import { describeError } from '../hooks/errors.ts';
import { useT, type Translator } from '../i18n.ts';
import {
  forgetProject,
  getRecentProjects,
  rememberProject,
  type RecentProject,
} from '../prefs.ts';
import { pickDirectory, type ShellInfo } from '../shell.ts';
import {
  DEFAULT_PRESET_ID,
  PROJECT_PRESETS,
  createArgsFor,
  folderName,
  type ProjectPreset,
} from '../projectPresets.ts';
import type { CommandMap } from '../../shared/commands.ts';
import './onboarding.css';
import './firstrun.css';

type Probe = CommandMap['probe_project_dirs']['result']['projects'][number];

/** A recents entry plus whatever the host could tell us about its folder. */
interface RecentRow extends RecentProject {
  probe: Probe | null;
}

function relativeTime(t: Translator, ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const mins = Math.floor((Date.now() - ms) / 60000);
  if (mins < 1) return t('project.recent.justNow');
  if (mins < 60) return t('project.recent.minutes', { count: mins });
  const hours = Math.floor(mins / 60);
  if (hours < 24) return t('project.recent.hours', { count: hours });
  return t('project.recent.days', { count: Math.floor(hours / 24) });
}

export function FirstRun({
  shell,
  reopenDirectory,
  reopenError,
  onOpened,
  onClose,
}: {
  /** The host's declaration; null while it is still being asked. */
  shell: ShellInfo | null;
  /** A project the boot sequence tried to reopen and could not. */
  reopenDirectory?: string | null;
  reopenError?: string | null;
  onOpened: () => void | Promise<void>;
  /**
   * Given when there IS a project behind the panel — Settings → "Open another
   * project…". Without it the panel is the only thing on screen and has
   * nothing to go back to, so it shows no way out.
   */
  onClose?: () => void;
}) {
  const t = useT();
  // 'open' exists for the shell that has no native chooser: a browser page
  // cannot be handed a folder, so the path field IS the open dialog there.
  const [mode, setMode] = useState<'home' | 'new' | 'open'>('home');
  const [recents, setRecents] = useState<RecentProject[]>(() => getRecentProjects());
  const [probes, setProbes] = useState<Map<string, Probe> | null>(null);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // NOT seeded from `reopenError`: that already has its own line, which names
  // the directory as well as the reason. Seeding it here printed the same
  // sentence twice — visible only by looking at the panel.
  const [error, setError] = useState<string | null>(null);

  // New-project form.
  const [directory, setDirectory] = useState('');
  const [name, setName] = useState('');
  const [nameEdited, setNameEdited] = useState(false);
  const [presetId, setPresetId] = useState<ProjectPreset['id']>(DEFAULT_PRESET_ID);
  const [occupied, setOccupied] = useState<string | null>(null);

  const preset = PROJECT_PRESETS.find((p) => p.id === presetId) ?? PROJECT_PRESETS[0]!;

  /**
   * Ask the host which of these folders are still there. The list is shown
   * either way — an unchecked list with the check admitted is honest; an
   * emptied list because one command failed is not.
   */
  const checkRecents = useCallback(async (list: RecentProject[]) => {
    if (list.length === 0) {
      setProbes(new Map());
      setProbeError(null);
      return;
    }
    try {
      const res = await invoke('probe_project_dirs', { directories: list.map((r) => r.directory) });
      const map = new Map<string, Probe>();
      // Match on what we SENT, not on what came back: the host resolves paths,
      // so `res.projects[i].directory` may not equal `list[i].directory`.
      res.projects.forEach((p, i) => {
        const key = list[i]?.directory;
        if (key !== undefined) map.set(key, p);
      });
      setProbes(map);
      setProbeError(null);
    } catch (err) {
      setProbes(null);
      setProbeError(describeError(err));
    }
  }, []);

  useEffect(() => {
    void checkRecents(recents);
  }, [checkRecents, recents]);

  // Escape closes it ONLY when there is something behind it. With no project
  // open there is nothing to escape to, and a dialog that vanishes leaving a
  // dead editor is worse than one that stays.
  useEffect(() => {
    if (onClose === undefined) return;
    const onEsc = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onEsc);
    return () => window.removeEventListener('keydown', onEsc);
  }, [onClose]);

  const rows = useMemo<RecentRow[]>(
    () => recents.map((r) => ({ ...r, probe: probes?.get(r.directory) ?? null })),
    [recents, probes],
  );

  const suggested = shell?.suggestedProjectDir ?? null;

  const startNew = (): void => {
    setError(null);
    setOccupied(null);
    if (directory === '' && suggested !== null) {
      setDirectory(suggested);
      if (!nameEdited) setName(folderName(suggested));
    }
    setMode('new');
  };

  /** No chooser here: an existing project is opened by typing its path. */
  const startOpenByPath = (): void => {
    setError(null);
    setOccupied(null);
    setDirectory('');
    setMode('open');
  };

  /**
   * The native chooser (Electron only — `canPickDirectory` gates every caller).
   * Opening goes straight through; choosing a folder for a NEW project only
   * fills the field, because there is still a name and a format to settle.
   */
  const choose = async (intent: 'new' | 'open'): Promise<void> => {
    setError(null);
    // Start where the field already points, else in the machine's projects
    // folder, else wherever the OS would have opened anyway.
    const start = directory !== '' ? directory : (shell?.projectsDir ?? '');
    const res = await pickDirectory({
      mode: intent,
      title: t(intent === 'new' ? 'project.pick.newTitle' : 'project.pick.openTitle'),
      buttonLabel: t(intent === 'new' ? 'project.pick.newButton' : 'project.pick.openButton'),
      ...(start !== '' ? { defaultPath: start } : {}),
    });
    // A dialog that could not open is NOT a cancel, and must not read as one.
    if (res.error !== undefined) {
      setError(res.error);
      return;
    }
    if (res.canceled || res.directory === null) return;
    if (intent === 'open') {
      await open(res.directory);
      return;
    }
    setDirectory(res.directory);
    setOccupied(null);
    if (!nameEdited) setName(folderName(res.directory));
  };

  const open = async (dir: string): Promise<void> => {
    const target = dir.trim();
    if (target === '' || busy) return;
    setBusy(true);
    setError(null);
    try {
      const opened = await invoke('open_project', { directory: target });
      // Remember the path the HOST resolved, and take the project's own name
      // when the probe read one — the folder name is only a fallback.
      const probed = probes?.get(dir)?.name ?? null;
      rememberProject({ directory: opened.directory, name: probed ?? folderName(opened.directory) });
      await onOpened();
      onClose?.();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const create = async (): Promise<void> => {
    const dir = directory.trim();
    if (dir === '' || busy) return;
    setBusy(true);
    setError(null);
    setOccupied(null);
    try {
      // Look before creating. `ProjectSession.create` refuses to write over an
      // existing project.sangam, which is right — but "already exists, use
      // open_project" is an error message, and what the user wants at that
      // moment is a button.
      const probe = await invoke('probe_project_dirs', { directories: [dir] });
      if (probe.projects[0]?.state === 'ok') {
        setOccupied(dir);
        setBusy(false);
        return;
      }
      const projectName = name.trim() === '' ? folderName(dir) : name.trim();
      const created = await invoke('create_project', createArgsFor(preset, dir, projectName));
      rememberProject({ directory: created.directory, name: projectName });
      await onOpened();
      onClose?.();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const drop = (dir: string): void => {
    forgetProject(dir);
    setRecents(getRecentProjects());
  };

  // Only ever true when the HOST said so. The browser branch is not a fallback
  // from a failed sniff — it is the declared answer for that shell.
  const canPick = shell?.canPickDirectory === true;

  return (
    <div
      className="onboarding-scrim firstrun-scrim"
      role="dialog"
      aria-modal="true"
      aria-label={t('project.title')}
    >
      <div className="onboarding-card firstrun-card">
        {onClose !== undefined && (
          <button className="ghost onboarding-close" aria-label={t('project.close')} onClick={onClose}>
            <X size={14} />
          </button>
        )}
        <div className="onboarding-head">
          <FolderOpen size={16} />
          <h2>{onClose !== undefined ? t('project.switchTitle') : t('project.title')}</h2>
        </div>
        {/* The "what a project is" line belongs to the empty state. Someone
            switching projects already knows. */}
        {onClose === undefined && (
          <p className="muted">
            {shell?.kind === 'browser' ? t('host.noProject.body.devHost') : t('host.noProject.body')}
          </p>
        )}

        {/* The environment named a project and it did not open. Say so before
            anything else: the machine was told what to do and could not. */}
        {shell?.envProjectError != null && (
          <p className="firstrun-warn">
            <CircleAlert size={13} />
            <span>{t('project.envFailed', { message: shell.envProjectError })}</span>
          </p>
        )}
        {reopenError != null && reopenDirectory != null && (
          <p className="firstrun-warn">
            <CircleAlert size={13} />
            <span>{t('project.reopenFailed', { directory: reopenDirectory, message: reopenError })}</span>
          </p>
        )}

        {mode === 'home' ? (
          <>
            <div className="firstrun-actions">
              <button className="primary" onClick={startNew} disabled={busy}>
                <Plus size={14} />
                {t('project.new')}
              </button>
              {canPick ? (
                <button onClick={() => void choose('open')} disabled={busy}>
                  <FolderOpen size={14} />
                  {t('project.open')}
                </button>
              ) : (
                <button onClick={startOpenByPath} disabled={busy}>
                  <FolderOpen size={14} />
                  {t('project.openByPath')}
                </button>
              )}
            </div>
            {/* A tooltip is not an explanation. Where there is no chooser, say
                so on screen, next to the button that is missing. */}
            {!canPick && <span className="muted firstrun-hint">{t('project.noPicker')}</span>}

            <div className="firstrun-recents">
              <h3>
                <Clock size={12} />
                {t('project.recent')}
              </h3>
              {rows.length === 0 ? (
                <p className="muted">{t('project.recent.none')}</p>
              ) : (
                <ul>
                  {rows.map((row) => {
                    const gone = row.probe !== null && row.probe.state !== 'ok';
                    return (
                      <li key={row.directory} className={gone ? 'gone' : ''}>
                        <button
                          className="firstrun-recent"
                          disabled={busy || gone}
                          onClick={() => void open(row.directory)}
                        >
                          <strong>{row.probe?.name ?? row.name}</strong>
                          <span className="muted firstrun-path">{row.directory}</span>
                          <span className="muted firstrun-when">
                            {gone
                              ? t(
                                  row.probe?.state === 'missing'
                                    ? 'project.recent.missing'
                                    : row.probe?.state === 'not_a_project'
                                      ? 'project.recent.notAProject'
                                      : 'project.recent.unreadable',
                                )
                              : relativeTime(t, row.openedAt)}
                          </span>
                        </button>
                        <button
                          className="ghost firstrun-forget"
                          aria-label={t('project.recent.forget', { name: row.name })}
                          title={t('project.recent.forget', { name: row.name })}
                          onClick={() => drop(row.directory)}
                        >
                          <X size={12} />
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
              {/* The check itself failed. Never let that read as "all fine". */}
              {probeError !== null && rows.length > 0 && (
                <p className="firstrun-warn">
                  <CircleAlert size={13} />
                  <span>{t('project.recent.unchecked', { message: probeError })}</span>
                </p>
              )}
            </div>
          </>
        ) : mode === 'open' ? (
          <div className="firstrun-field">
            <label htmlFor="firstrun-open-dir">{t('project.folder')}</label>
            <input
              id="firstrun-open-dir"
              className="firstrun-dir"
              value={directory}
              placeholder={t('project.openPath.placeholder')}
              onChange={(e) => setDirectory(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void open(directory);
              }}
            />
            <span className="muted firstrun-hint">{t('project.openPath.hint')}</span>
          </div>
        ) : (
          <>
            <div className="firstrun-field">
              <label htmlFor="firstrun-dir">{t('project.folder')}</label>
              <div className="firstrun-row">
                <input
                  id="firstrun-dir"
                  className="firstrun-dir"
                  value={directory}
                  placeholder={suggested ?? t('project.folder.placeholder')}
                  onChange={(e) => {
                    setDirectory(e.target.value);
                    setOccupied(null);
                    if (!nameEdited) setName(folderName(e.target.value));
                  }}
                />
                {canPick && (
                  <button onClick={() => void choose('new')} disabled={busy}>
                    <FolderPlus size={14} />
                    {t('project.browse')}
                  </button>
                )}
              </div>
              <span className="muted firstrun-hint">
                {canPick ? t('project.folder.hint') : t('project.noPicker')}
              </span>
            </div>

            <div className="firstrun-field">
              <label htmlFor="firstrun-name">{t('project.name')}</label>
              <input
                id="firstrun-name"
                value={name}
                placeholder={t('project.name.placeholder')}
                onChange={(e) => {
                  setName(e.target.value);
                  setNameEdited(true);
                }}
              />
            </div>

            <div className="firstrun-field">
              <label>{t('project.format')}</label>
              <div className="firstrun-presets">
                {PROJECT_PRESETS.map((p) => (
                  <button
                    key={p.id}
                    className={`onboarding-lang ${p.id === presetId ? 'active' : ''}`}
                    aria-pressed={p.id === presetId}
                    onClick={() => setPresetId(p.id)}
                  >
                    <strong>{t(p.labelKey)}</strong>
                    <span className="muted">{t(p.hintKey)}</span>
                  </button>
                ))}
              </div>
            </div>

            {/* Chosen a folder that already holds a project: offer the thing
                they almost certainly meant instead of an error. */}
            {occupied !== null && (
              <p className="firstrun-warn">
                <CircleAlert size={13} />
                <span>{t('project.alreadyThere')}</span>
                <button className="ghost" onClick={() => void open(occupied)} disabled={busy}>
                  {t('project.openThatOne')}
                </button>
              </p>
            )}
          </>
        )}

        {error !== null && (
          <p className="firstrun-warn" role="alert">
            <CircleAlert size={13} />
            <span>{error}</span>
          </p>
        )}

        <div className="onboarding-actions">
          {mode !== 'home' && (
            <button className="ghost" onClick={() => setMode('home')} disabled={busy}>
              {t('project.back')}
            </button>
          )}
          <span style={{ marginLeft: 'auto' }} />
          {mode === 'open' && (
            <button
              className="primary"
              disabled={busy || directory.trim() === ''}
              onClick={() => void open(directory)}
            >
              {busy ? <Loader2 size={13} className="spin" /> : <FolderOpen size={14} />}
              {t('project.openNow')}
            </button>
          )}
          {mode === 'new' && (
            <button
              className="primary"
              disabled={busy || directory.trim() === ''}
              onClick={() => void create()}
            >
              {busy ? <Loader2 size={13} className="spin" /> : <Plus size={14} />}
              {t('project.create')}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
