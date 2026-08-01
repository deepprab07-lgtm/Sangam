import { useEffect, useState } from 'react';
import { Settings as SettingsIcon } from 'lucide-react';
import { ProjectProvider, useProject } from './store.tsx';
import { applyReducedMotion, applyUiLanguage, applyUiScale, hasOnboarded } from './prefs.ts';
import { useT, type StringKey } from './i18n.ts';
import { Onboarding } from './panels/Onboarding.tsx';
import { Settings } from './panels/Settings.tsx';
import { KeymapCard } from './panels/KeymapCard.tsx';
import { useShortcutsEnabled } from './keyboardShortcuts.ts';
import { MediaBin } from './panels/MediaBin.tsx';
import { Viewer } from './panels/Viewer.tsx';
import { Timeline } from './panels/Timeline.tsx';
import { ClaudePanel } from './panels/ClaudePanel.tsx';
import { CaptionsWorkspace } from './panels/CaptionsWorkspace.tsx';
import { AiToolsWorkspace } from './panels/AiToolsWorkspace.tsx';
import { ExportWorkspace } from './panels/ExportWorkspace.tsx';
import { ColorWorkspace } from './panels/ColorWorkspace.tsx';
import { MotionWorkspace } from './panels/MotionWorkspace.tsx';
import { MediaWorkspace } from './panels/MediaWorkspace.tsx';
import { FirstRun } from './panels/FirstRun.tsx';
import { useStartup } from './hooks/useStartup.ts';
import { useShellInfo } from './shell.ts';

/** All seven workspaces of Doc 04 §3 are real. */
const WORKSPACES = ['Media', 'Edit', 'Motion', 'Color', 'Captions', 'AI Tools', 'Export'] as const;
type Workspace = (typeof WORKSPACES)[number];

/** Tab labels translate; the internal names never do. */
const WORKSPACE_KEY: Record<Workspace, StringKey> = {
  Media: 'app.workspace.media',
  Edit: 'app.workspace.edit',
  Motion: 'app.workspace.motion',
  Color: 'app.workspace.color',
  Captions: 'app.workspace.captions',
  'AI Tools': 'app.workspace.aiTools',
  Export: 'app.workspace.export',
};

/**
 * The two states in which the editor cannot be used, and what each gets.
 *
 *   host down    → a banner. It is a transport failure, and in practice a
 *                  BROWSER-DEV one: the Electron window reaches the engine
 *                  over IPC in its own process, and main.cjs turns every
 *                  handler failure into an error envelope, so "the host is not
 *                  running" cannot happen while the window exists. That is why
 *                  this one message may still name a dev command — and why it
 *                  switches to the app wording if the host ever told us we are
 *                  the desktop app before it stopped answering.
 *
 *   no project   → the FIRST-RUN PANEL, not a banner. This used to be a strip
 *                  of text telling the user to run `pnpm -C apps/desktop
 *                  dev:all`, which is a build tool, inside a shipped app, with
 *                  no other way in. See panels/FirstRun.tsx.
 *
 * The panel waits for the boot sequence (hooks/useStartup.ts) to settle, so a
 * window that is about to reopen the last project does not flash a "no
 * project" dialog on the way.
 */
function ProjectGate({
  setupOpen,
  switching,
  onCloseSwitching,
}: {
  setupOpen: boolean;
  /** Settings → "Open another project…" asked for the panel over a live project. */
  switching: boolean;
  onCloseSwitching: () => void;
}) {
  const { summary, hostDown, refresh } = useProject();
  const { shell } = useShellInfo();
  const startup = useStartup(refresh);
  const t = useT();

  if (hostDown) {
    return (
      <div className="host-banner down" role="alert">
        <strong>{t('host.down.title')}</strong>
        {shell?.kind === 'electron' ? (
          <span>{t('host.down.body.app')}</span>
        ) : (
          <span>{t('host.down.body', { command: 'pnpm -C apps/desktop dev:all' })}</span>
        )}
      </div>
    );
  }
  if (summary !== null) {
    // Same panel, asked for on purpose over a working editor: it gets a way
    // out, and skips the "what a project is" preamble.
    return switching ? (
      <FirstRun shell={shell} onOpened={refresh} onClose={onCloseSwitching} />
    ) : null;
  }
  // The Doc 04 §6 setup dialog is the welcome and comes first; opening a
  // project is the next thing you do, not a competing modal.
  if (setupOpen || !startup.settled) return null;
  return (
    <FirstRun
      shell={shell}
      reopenDirectory={startup.reopenDirectory}
      reopenError={startup.reopenError}
      onOpened={refresh}
    />
  );
}

export function App() {
  const [workspace, setWorkspace] = useState<Workspace>('Edit');
  const [claudeCollapsed, setClaudeCollapsed] = useState(false);
  const [setupOpen, setSetupOpen] = useState(() => !hasOnboarded());
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [keymapOpen, setKeymapOpen] = useState(false);
  const [projectsOpen, setProjectsOpen] = useState(false);
  const shortcutsEnabled = useShortcutsEnabled();
  const t = useT();

  // Reflect the display preferences once at startup; their setters keep them
  // in step afterwards.
  useEffect(() => {
    applyReducedMotion();
    applyUiScale();
    applyUiLanguage();
  }, []);

  return (
    <ProjectProvider>
      <div className="app">
        {setupOpen && <Onboarding onClose={() => setSetupOpen(false)} />}
        {keymapOpen && <KeymapCard enabled={shortcutsEnabled} onClose={() => setKeymapOpen(false)} />}
        <ProjectGate
          setupOpen={setupOpen}
          switching={projectsOpen}
          onCloseSwitching={() => setProjectsOpen(false)}
        />
        <div className="topbar">
          <div className="brand">
            <span className="brand-mark" />
            SANGAM
          </div>
          <nav className="workspaces" aria-label={t('app.workspaces')}>
            {WORKSPACES.map((w) => (
              <button
                key={w}
                className={`workspace-tab ${w === workspace ? 'active' : ''}`}
                onClick={() => setWorkspace(w)}
              >
                {t(WORKSPACE_KEY[w])}
              </button>
            ))}
          </nav>
          <div className="topbar-right">
            <button
              className="ghost"
              aria-label={t('app.settings')}
              title={t('app.settings')}
              onClick={() => setSettingsOpen((o) => !o)}
            >
              <SettingsIcon size={14} />
            </button>
            {settingsOpen && (
              <Settings
                onClose={() => setSettingsOpen(false)}
                onShowSetup={() => setSetupOpen(true)}
                onShowKeymap={() => setKeymapOpen(true)}
                onShowProjects={() => setProjectsOpen(true)}
              />
            )}
          </div>
        </div>

        {workspace === 'Edit' ? (
          <div className={`workspace-grid edit ${claudeCollapsed ? 'claude-collapsed' : ''}`}>
            <div className="panel area-bin">
              <MediaBin />
            </div>
            <div className="panel area-viewer">
              <Viewer />
            </div>
            <div className="panel area-claude">
              <ClaudePanel collapsed={claudeCollapsed} onToggleCollapsed={() => setClaudeCollapsed((c) => !c)} />
            </div>
            <div className="panel area-timeline">
              <Timeline />
            </div>
          </div>
        ) : workspace === 'Captions' ? (
          <CaptionsWorkspace />
        ) : workspace === 'AI Tools' ? (
          <AiToolsWorkspace />
        ) : workspace === 'Export' ? (
          <ExportWorkspace />
        ) : workspace === 'Color' ? (
          <ColorWorkspace />
        ) : workspace === 'Motion' ? (
          <MotionWorkspace />
        ) : (
          <MediaWorkspace />
        )}
      </div>
    </ProjectProvider>
  );
}
