import { useProject } from '../store.tsx';

/** Placeholder — replaced by the Edit-workspace build. */
export function MediaBin() {
  const { summary } = useProject();
  return (
    <>
      <div className="panel-header">Project</div>
      <div className="panel-body">
        <div className="empty-state">
          <span>{summary ? `${summary.mediaCount} media item(s)` : 'No project open'}</span>
        </div>
      </div>
    </>
  );
}
