/** Placeholder — replaced by the Claude-panel build. */
export function ClaudePanel({
  collapsed,
  onToggleCollapsed,
}: {
  collapsed: boolean;
  onToggleCollapsed: () => void;
}) {
  return (
    <>
      <div className="panel-header">
        <span className="presence-dot" />
        Claude
        <button className="ghost" style={{ marginLeft: 'auto' }} onClick={onToggleCollapsed}>
          {collapsed ? '⟨' : '⟩'}
        </button>
      </div>
      {!collapsed && (
        <div className="panel-body">
          <div className="empty-state">
            <span>Ask Claude to edit, fix, or explain…</span>
          </div>
        </div>
      )}
    </>
  );
}
