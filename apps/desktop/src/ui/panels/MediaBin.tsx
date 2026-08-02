/**
 * Project bin: media list + drag-drop / path import + "add at playhead"
 * (Doc 04 §3.1). Dropped files stream to the host's /api/upload-media route
 * (browsers never expose a drop's filesystem path); in Electron the preload
 * exposes the real path and the plain import_media command is used instead.
 * Bin items are draggable onto the timeline (application/x-sangam-media).
 */

import { useEffect, useState, type DragEvent } from 'react';
import { AudioLines, Film, Image as ImageIcon, Import, ListPlus, Loader2 } from 'lucide-react';
import { invoke } from '../api.ts';
import { useProject } from '../store.tsx';
import { baseName, useMediaList, type MediaListItem } from '../hooks/useMediaList.ts';
import { useAiJob } from '../hooks/useAiJob.ts';
import { describeError, describeIssues } from '../hooks/errors.ts';
import { formatTimecode, parseFps } from '../components/Timecode.tsx';
import { useT } from '../i18n.ts';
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
  const { summary, playhead, mutate, refresh, setSourceMediaId } = useProject();
  const { items, error: listError } = useMediaList();
  const t = useT();
  const fps = parseFps(summary?.settings.fps);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [importPath, setImportPath] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [proxyingMediaId, setProxyingMediaId] = useState<string | null>(null);
  const { status: proxyStatus, busy: proxyBusy, start: startProxyJob } = useAiJob();

  // The virtual 'adjustment' / 'text' / 'shape' media are engine plumbing for
  // source-less layers, not browsable footage.
  const VIRTUAL_KINDS = new Set(['adjustment', 'text', 'shape']);
  const binItems = items.filter((item) => !VIRTUAL_KINDS.has(item.kind));
  const selected: MediaListItem | null = binItems.find((item) => item.id === selectedId) ?? null;

  // Same pattern as AiToolsWorkspace: poll_state's own refresh loop would
  // eventually pick up the job's completion (its callback bumps seq), but
  // refreshing here as soon as OUR job settles keeps the row's spinner and
  // PROXY badge in step without waiting on the 2s poll.
  useEffect(() => {
    if (proxyingMediaId === null || proxyBusy || proxyStatus === null) return;
    if (proxyStatus.state === 'done') {
      setStatus(
        t('bin.proxyReadyFor', {
          name: items.find((m) => m.id === proxyingMediaId)?.name ?? proxyingMediaId,
        }),
      );
      void refresh();
    } else if (proxyStatus.state === 'error') {
      setStatus(proxyStatus.error ?? t('bin.proxyFailed'));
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

  const [dragOver, setDragOver] = useState(false);

  /**
   * Import one dropped File. Electron's preload exposes the real path on the
   * File object — use the normal command. In the browser, stream the bytes to
   * the dev host's upload route (fetch streams Blobs without buffering).
   */
  const importDroppedFile = async (file: File): Promise<void> => {
    const electronPath = (file as File & { path?: string }).path;
    if (typeof electronPath === 'string' && electronPath.length > 0) {
      const res = await mutate(() => invoke('import_media', { path: electronPath }));
      setStatus(
        t('bin.imported', {
          name: file.name,
          kind: res.kind,
          duration: res.durationSeconds.toFixed(1),
        }),
      );
      return;
    }
    const res = await fetch(`/api/upload-media?name=${encodeURIComponent(file.name)}`, {
      method: 'POST',
      body: file,
    });
    const payload = (await res.json()) as
      | { mediaId: string; kind: string; durationSeconds: number }
      | { error: { message: string } };
    if ('error' in payload) throw new Error(payload.error.message);
    await refresh();
    setStatus(
      t('bin.imported', {
        name: file.name,
        kind: payload.kind,
        duration: payload.durationSeconds.toFixed(1),
      }),
    );
  };

  const onDrop = async (e: DragEvent): Promise<void> => {
    e.preventDefault();
    setDragOver(false);
    if (summary === null || busy) return;
    const files = Array.from(e.dataTransfer.files);
    if (files.length === 0) return;
    setBusy(true);
    try {
      for (const file of files) {
        setStatus(t('bin.importing', { name: file.name }));
        await importDroppedFile(file);
      }
    } catch (err) {
      setStatus(describeError(err));
    } finally {
      setBusy(false);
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
      setStatus(
        t('bin.imported', {
          name: baseName(path),
          kind: res.kind,
          duration: res.durationSeconds.toFixed(1),
        }),
      );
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
      let trackId = summary.tracks.find((track) => track.kind === 'video')?.id;
      if (trackId === undefined) {
        // Created IDs are minted engine-side, so an empty timeline needs the
        // add_track batch to land first before add_clip can name its track.
        const created = await invoke('apply_edits', {
          ops: [{ op: 'add_track', kind: 'video' }],
          description: 'add video track', // English: history, read by agents
        });
        if (!created.ok) throw new Error(describeIssues(created.issues));
        trackId = created.results?.[0]?.created[0];
        if (trackId === undefined) throw new Error(t('error.noTrackId'));
      }
      const res = await invoke('apply_edits', {
        ops: [{ op: 'add_clip', track: trackId, media: media.id, start: round3(playhead) }],
        description: `add ${media.name} at playhead`,
      });
      if (!res.ok) throw new Error(describeIssues(res.issues));
      setStatus(t('bin.added', { name: media.name, time: formatTimecode(playhead, fps) }));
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
        {t('bin.title')}
        {summary !== null && (
          <span className="muted" style={{ marginLeft: 'auto', fontWeight: 400, textTransform: 'none' }}>
            {t('bin.count', { count: binItems.length })}
          </span>
        )}
      </div>
      <div className="bin-import">
        <input
          value={importPath}
          placeholder={t('bin.pathPlaceholder')}
          aria-label={t('bin.pathLabel')}
          disabled={summary === null}
          onChange={(e) => setImportPath(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void doImport();
          }}
        />
        <button
          aria-label={t('bin.importLabel')}
          disabled={summary === null || busy || importPath.trim() === ''}
          onClick={() => void doImport()}
        >
          <Import size={14} />
          {t('media.import')}
        </button>
      </div>
      <div
        className={`bin-list ${dragOver ? 'drag-over' : ''}`}
        aria-label={t('bin.dropZone')}
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes('Files')) {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
            setDragOver(true);
          }
        }}
        onDragLeave={(e) => {
          if (e.currentTarget === e.target || !e.currentTarget.contains(e.relatedTarget as Node)) {
            setDragOver(false);
          }
        }}
        onDrop={(e) => void onDrop(e)}
      >
        {summary === null ? (
          <div className="empty-state">
            <span>{t('media.noProject')}</span>
          </div>
        ) : binItems.length === 0 ? (
          <div className="empty-state">
            <span>{t('bin.empty')}</span>
          </div>
        ) : (
          binItems.map((item) => (
            <div
              key={item.id}
              className={`bin-item ${item.id === selectedId ? 'selected' : ''}`}
              role="button"
              tabIndex={0}
              aria-pressed={item.id === selectedId}
              draggable
              onDragStart={(e) => {
                const payload = { mediaId: item.id, kind: item.kind, name: item.name, durationSeconds: item.durationSeconds };
                e.dataTransfer.setData('application/x-sangam-media', JSON.stringify(payload));
                e.dataTransfer.effectAllowed = 'copy';
                setSelectedId(item.id);
                // dataTransfer payloads are unreadable during dragover (spec),
                // so the timeline learns what's in flight from this event and
                // can draw a correctly sized ghost while hovering.
                window.dispatchEvent(new CustomEvent('sangam:media-drag', { detail: payload }));
              }}
              onDragEnd={() => window.dispatchEvent(new CustomEvent('sangam:media-drag', { detail: null }))}
              onClick={() => {
                const next = item.id === selectedId ? null : item.id;
                setSelectedId(next);
                // The bin selection IS the source clip for three-point edits.
                setSourceMediaId(next);
              }}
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
                    <span className="bin-proxy-badge" title={t('bin.proxyBadge')}>
                      PROXY
                    </span>
                  )}
                </span>
              </span>
              {item.kind === 'video' && (
                <button
                  className="ghost bin-proxy-btn"
                  aria-label={t('bin.makeProxyFor', { name: item.name })}
                  title={t('bin.makeProxy.title')}
                  disabled={proxyBusy && proxyingMediaId === item.id}
                  onClick={(e) => {
                    e.stopPropagation();
                    void makeProxyFor(item.id);
                  }}
                >
                  {proxyBusy && proxyingMediaId === item.id ? (
                    <Loader2 size={12} className="spin" />
                  ) : (
                    t('media.makeProxy')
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
          title={t('bin.addAtPlayhead.title')}
          onClick={() => void addAtPlayhead()}
        >
          <ListPlus size={14} />
          {t('bin.addAtPlayhead')}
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
