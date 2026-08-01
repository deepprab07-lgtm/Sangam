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
 * Setup banner: everything in the UI is disabled until the engine host is
 * reachable AND a project is open, so say which of the two is missing and the
 * exact command that fixes it — instead of a wall of silently greyed inputs.
 */
function HostBanner() {
  const { summary, hostDown } = useProject();
  const t = useT();
  const command = 'pnpm -C apps/desktop dev:all';
  if (hostDown) {
    return (
      <div className="host-banner down" role="alert">
        <strong>{t('host.down.title')}</strong>
        <span>{t('host.down.body', { command })}</span>
      </div>
    );
  }
  if (summary === null) {
    return (
      <div className="host-banner" role="status">
        <strong>{t('host.noProject.title')}</strong>
        <span>{t('host.noProject.body', { command })}</span>
      </div>
    );
  }
  return null;
}

export function App() {
  const [workspace, setWorkspace] = useState<Workspace>('Edit');
  const [claudeCollapsed, setClaudeCollapsed] = useState(false);
  const [setupOpen, setSetupOpen] = useState(() => !hasOnboarded());
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [keymapOpen, setKeymapOpen] = useState(false);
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
        <HostBanner />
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
