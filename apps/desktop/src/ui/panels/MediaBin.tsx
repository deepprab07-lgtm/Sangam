/**
 * Project bin: media list + path import + "add at playhead" (Doc 04 §3.1).
 * Import takes a server-side path for now (drag-drop lands later); items show
 * a colored kind badge until real thumbnails arrive.
 */

import { useEffect, useState } from 'react';
import { AudioLines, Film, Image as ImageIcon, Import, ListPlus, Loader2 } from 'lucide-react';
import { invoke } from '../api.ts';
import { useProject } from '../store.tsx';
import { baseName, useMediaList, type MediaListItem } from '../hooks/useMediaList.ts';
import { useAiJob } from '../hooks/useAiJob.ts';
import { describeError, describeIssues } from '../hooks/errors.ts';
import { formatTimecode, parseFps } from '../components/Timecode.tsx';
import './panels.css';

const round3 = (n: number): number => Math.round(n * 1000) / 1000;

function KindBadge({ kind }: { kind: string }) {
  const cls = kind === 'audio' ? 'audio' : kind === 'image' ? 'image' : 'video';
  return (
    <span className={`bin-kind ${cls}`} aria-label={kind} title={kind}>
      {kind === 'audio' ? <AudioLines size={13} /> : kind === 'image' ? <ImageIcon size={13} /> : <Film size={13} />}
    </span>
  );
}

export function MediaBin() {
  const { summary, playhead, mutate, refresh } = useProject();
  const { items, error: listError } = useMediaList();
  const fps = parseFps(summary?.settings.fps);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [importPath, setImportPath] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [proxyingMediaId, setProxyingMediaId] = useState<string | null>(null);
  const { status: proxyStatus, busy: proxyBusy, start: startProxyJob } = useAiJob();

  const selected: MediaListItem | null = items.find((item) => item.id === selectedId) ?? null;

  // Same pattern as AiToolsWorkspace: poll_state's own refresh loop would
  // eventually pick up the job's completion (its callback bumps seq), but
  // refreshing here as soon as OUR job settles keeps the row's spinner and
  // PROXY badge in step without waiting on the 2s poll.
  useEffect(() => {
    if (proxyingMediaId === null || proxyBusy || proxyStatus === null) return;
    if (proxyStatus.state === 'done') {
      setStatus(`Proxy ready for ${items.find((m) => m.id === proxyingMediaId)?.name ?? proxyingMediaId}`);
      void refresh();
    } else if (proxyStatus.state === 'error') {
      setStatus(proxyStatus.error ?? 'proxy job failed');
    }
    setProxyingMediaId(null);
    // items is intentionally excluded — it would re-run this effect on every
    // list refresh (including the one this effect itself triggers).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [proxyStatus, proxyBusy, proxyingMediaId, refresh]);

  const makeProxyFor = async (mediaId: string): Promise<void> => {
    if (proxyBusy) return;
    setProxyingMediaId(mediaId);
    setStatus(null);
    try {
      const res = await invoke('make_proxy', { mediaId });
      startProxyJob(res.jobId);
    } catch (err) {
      setStatus(describeError(err));
      setProxyingMediaId(null);
    }
  };

  const doImport = async (): Promise<void> => {
    const path = importPath.trim();
    if (path === '' || busy || summary === null) return;
    setBusy(true);
    setStatus(null);
    try {
      const res = await mutate(() => invoke('import_media', { path }));
      setImportPath('');
      setStatus(`Imported ${baseName(path)} (${res.kind}, ${res.durationSeconds.toFixed(1)}s)`);
    } catch (err) {
      setStatus(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const addAtPlayhead = async (): Promise<void> => {
    if (selected === null || busy || summary === null) return;
    setBusy(true);
    setStatus(null);
    const media = selected;
    try {
      let trackId = summary.tracks.find((t) => t.kind === 'video')?.id;
      if (trackId === undefined) {
        // Created IDs are minted engine-side, so an empty timeline needs the
        // add_track batch to land first before add_clip can name its track.
        const created = await invoke('apply_edits', {
          ops: [{ op: 'add_track', kind: 'video' }],
          description: 'add video track',
        });
        if (!created.ok) throw new Error(describeIssues(created.issues));
        trackId = created.results?.[0]?.created[0];
        if (trackId === undefined) throw new Error('add_track reported no new track id');
      }
      const res = await invoke('apply_edits', {
        ops: [{ op: 'add_clip', track: trackId, media: media.id, start: round3(playhead) }],
        description: `add ${media.name} at playhead`,
      });
      if (!res.ok) throw new Error(describeIssues(res.issues));
      setStatus(`Added ${media.name} at ${formatTimecode(playhead, fps)}`);
    } catch (err) {
      setStatus(describeError(err));
    } finally {
      // Refresh even after a partial failure (e.g. track added, clip rejected).
      await refresh();
      setBusy(false);
    }
  };

  return (
    <>
      <div className="panel-header">
        Project
        {summary !== null && (
          <span className="muted" style={{ marginLeft: 'auto', fontWeight: 400, textTransform: 'none' }}>
            {items.length} item{items.length === 1 ? '' : 's'}
          </span>
        )}
      </div>
      <div className="bin-import">
        <input
          value={importPath}
          placeholder="/path/to/footage.mp4"
          aria-label="Media file path to import"
          disabled={summary === null}
          onChange={(e) => setImportPath(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void doImport();
          }}
        />
        <button
          aria-label="Import media"
          disabled={summary === null || busy || importPath.trim() === ''}
          onClick={() => void doImport()}
        >
          <Import size={14} />
          Import
        </button>
      </div>
      <div className="bin-list">
        {summary === null ? (
          <div className="empty-state">
            <span>No project open.</span>
          </div>
        ) : items.length === 0 ? (
          <div className="empty-state">
            <span>Import a clip by its file path above — or ask Claude to pull footage in.</span>
          </div>
        ) : (
          items.map((item) => (
            <div
              key={item.id}
              className={`bin-item ${item.id === selectedId ? 'selected' : ''}`}
              role="button"
              tabIndex={0}
              aria-pressed={item.id === selectedId}
              onClick={() => setSelectedId(item.id === selectedId ? null : item.id)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') setSelectedId(item.id);
              }}
            >
              <KindBadge kind={item.kind} />
              <span className="bin-text">
                <span className="bin-name">{item.name}</span>
                <span className="bin-meta muted">
                  <span className="timecode">{formatTimecode(item.durationSeconds, fps)}</span>
                  {item.width !== undefined && item.height !== undefined && (
                    <span>
                      {item.width}×{item.height}
                    </span>
                  )}
                  {item.hasProxy && (
                    <span className="bin-proxy-badge" title="Scrubbing proxy generated">
                      PROXY
                    </span>
                  )}
                </span>
              </span>
              {item.kind === 'video' && (
                <button
                  className="ghost bin-proxy-btn"
                  aria-label={`Make proxy for ${item.name}`}
                  title="Generate a 720p scrubbing proxy (make_proxy)"
                  disabled={proxyBusy && proxyingMediaId === item.id}
                  onClick={(e) => {
                    e.stopPropagation();
                    void makeProxyFor(item.id);
                  }}
                >
                  {proxyBusy && proxyingMediaId === item.id ? (
                    <Loader2 size={12} className="spin" />
                  ) : (
                    'Make proxy'
                  )}
                </button>
              )}
            </div>
          ))
        )}
      </div>
      <div className="bin-actions">
        <button
          disabled={selected === null || busy || summary === null}
          title="apply_edits add_clip on the first video track at the playhead"
          onClick={() => void addAtPlayhead()}
        >
          <ListPlus size={14} />
          Add to timeline at playhead
        </button>
      </div>
      {(status !== null || listError !== null) && (
        <div className="bin-status muted">
          <span>{status ?? listError}</span>
        </div>
      )}
    </>
  );
}
