import { useState } from 'react';
import { ProjectProvider } from './store.tsx';
import { MediaBin } from './panels/MediaBin.tsx';
import { Viewer } from './panels/Viewer.tsx';
import { Timeline } from './panels/Timeline.tsx';
import { ClaudePanel } from './panels/ClaudePanel.tsx';
import { CaptionsWorkspace } from './panels/CaptionsWorkspace.tsx';
import { AiToolsWorkspace } from './panels/AiToolsWorkspace.tsx';
import { ExportWorkspace } from './panels/ExportWorkspace.tsx';
import { ColorWorkspace } from './panels/ColorWorkspace.tsx';

/**
 * Seven workspaces per Doc 04 §3 — Phase 1 v0 ships Edit, Captions and AI
 * Tools; the rest are honest placeholders whose empty states teach what's
 * coming.
 */
const WORKSPACES = ['Media', 'Edit', 'Motion', 'Color', 'Captions', 'AI Tools', 'Export'] as const;
type Workspace = (typeof WORKSPACES)[number];

function PlaceholderWorkspace({ name }: { name: Workspace }) {
  const phase: Record<string, string> = {
    Media: 'Import and organize arrive here in Phase 1 — for now, use the bin in Edit.',
    Motion: 'Keyframes, graph editor and text animators land in Phase 3.',
    Color: 'The Lumetri-class color workspace lands in Phase 2.',
    Export: 'Preset-driven export UI is coming — exports run from the Edit workspace today.',
  };
  return (
    <div className="workspace-grid" style={{ gridTemplateColumns: '1fr' }}>
      <div className="panel">
        <div className="empty-state">
          <strong style={{ color: 'var(--text-primary)' }}>{name}</strong>
          <span>{phase[name]}</span>
        </div>
      </div>
    </div>
  );
}

export function App() {
  const [workspace, setWorkspace] = useState<Workspace>('Edit');
  const [claudeCollapsed, setClaudeCollapsed] = useState(false);

  return (
    <ProjectProvider>
      <div className="app">
        <div className="topbar">
          <div className="brand">
            <span className="brand-mark" />
            SANGAM
          </div>
          <nav className="workspaces" aria-label="Workspaces">
            {WORKSPACES.map((w) => (
              <button
                key={w}
                className={`workspace-tab ${w === workspace ? 'active' : ''}`}
                onClick={() => setWorkspace(w)}
              >
                {w}
              </button>
            ))}
          </nav>
          <div className="topbar-right" />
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
        ) : (
          <PlaceholderWorkspace name={workspace} />
        )}
      </div>
    </ProjectProvider>
  );
}
