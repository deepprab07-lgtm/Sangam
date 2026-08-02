/**
 * Media workspace (Doc 04 §3.1): import and organize, at full width.
 *
 * The Edit workspace's bin is a narrow strip for the shot you are cutting
 * right now. This is the room you walk into with an unsorted card dump:
 * poster frames, search, kind filters, sort, a metadata inspector, how many
 * times each file is actually used on the timeline, and bulk proxy
 * generation for everything that would otherwise scrub badly.
 *
 * It drives the same command API as everything else — import_media,
 * apply_edits, make_proxy — plus get_media_thumbnail for the posters.
 */

import { useEffect, useMemo, useState, type DragEvent } from 'react';
import {
  AudioLines,
  Check,
  Film,
  Image as ImageIcon,
  Import,
  LayoutGrid,
  List,
  ListPlus,
  Link2,
  Loader2,
  Search,
  Zap,
} from 'lucide-react';
import { invoke } from '../api.ts';
import { useProject } from '../store.tsx';
import { baseName, useMediaList, type MediaListItem } from '../hooks/useMediaList.ts';
import { useMediaThumbnail } from '../hooks/useMediaThumbnail.ts';
import { useAiJob } from '../hooks/useAiJob.ts';
import { describeError, describeIssues } from '../hooks/errors.ts';
import { formatTimecode, parseFps } from '../components/Timecode.tsx';
import { useT, type StringKey } from '../i18n.ts';
import './media.css';

const round3 = (n: number): number => Math.round(n * 1000) / 1000;

type KindFilter = 'all' | 'video' | 'audio' | 'image';
type SortKey = 'name' | 'duration' | 'kind' | 'usage';

const KIND_FILTERS: Array<{ id: KindFilter; labelKey: StringKey }> = [
  { id: 'all', labelKey: 'media.filter.all' },
  { id: 'video', labelKey: 'media.filter.video' },
  { id: 'audio', labelKey: 'media.filter.audio' },
  { id: 'image', labelKey: 'media.filter.image' },
];

function KindIcon({ kind, size = 14 }: { kind: string; size?: number }) {
  if (kind === 'audio') return <AudioLines size={size} />;
  if (kind === 'image') return <ImageIcon size={size} />;
  return <Film size={size} />;
}

function Thumb({ item }: { item: MediaListItem }) {
  const src = useMediaThumbnail(item.id, item.kind);
  if (src === null) {
    return (
      <div className="media-thumb placeholder" aria-hidden="true">
        <KindIcon kind={item.kind} size={22} />
      </div>
    );
  }
  return <img className="media-thumb" src={src} alt="" draggable={false} />;
}

function dragPayload(item: MediaListItem): {
  mediaId: string;
  kind: string;
  name: string;
  durationSeconds: number;
} {
  return { mediaId: item.id, kind: item.kind, name: item.name, durationSeconds: item.durationSeconds };
}

export function MediaWorkspace() {
  const { summary, playhead, mutate, refresh } = useProject();
  const { items, error: listError } = useMediaList();
  const t = useT();
  const fps = parseFps(summary?.settings.fps);

  const [query, setQuery] = useState('');
  const [kindFilter, setKindFilter] = useState<KindFilter>('all');
  const [sortKey, setSortKey] = useState<SortKey>('name');
  const [view, setView] = useState<'grid' | 'list'>('grid');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [importPath, setImportPath] = useState('');
  const [importUrl, setImportUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);

  /** Relink: the folder to look in, and what was found there. */
  const [searchDir, setSearchDir] = useState('');
  const [candidates, setCandidates] = useState<
    Array<{ media: string; path: string; match: 'exact' | 'name'; sizeBytes: number }>
  >([]);
  const [searched, setSearched] = useState(false);

  const [proxyQueue, setProxyQueue] = useState<string[]>([]);
  const [proxyingMediaId, setProxyingMediaId] = useState<string | null>(null);

  /**
   * Look for replacements in `searchDir`. A READ — nothing is changed until
   * somebody picks one, because relinking to the wrong file is a cut that
   * silently plays different frames.
   */
  const searchForRelinks = async (): Promise<void> => {
    setBusy(true);
    setStatus(null);
    try {
      const res = await invoke('list_media', { searchDir: searchDir.trim() });
      setCandidates(res.relinkCandidates ?? []);
      setSearched(true);
    } catch (err) {
      setStatus(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  /** The relink itself: an ordinary undoable edit, not a special mode. */
  const relinkTo = async (mediaId: string, path: string, sizeBytes: number): Promise<void> => {
    setBusy(true);
    try {
      const res = await mutate(() =>
        invoke('apply_edits', {
          ops: [{ op: 'relink_media', media: mediaId, path, sizeBytes }],
          description: `relink ${baseName(path)}`,
        }),
      );
      if (res.ok) {
        setCandidates([]);
        setSearched(false);
      }
    } catch (err) {
      setStatus(describeError(err));
    } finally {
      setBusy(false);
    }
  };
  const { status: proxyStatus, busy: proxyBusy, start: startProxyJob } = useAiJob();

  // Virtual media (adjustment layers, title layers) are engine plumbing, not
  // footage — they have no source file and nothing to browse.
  const pool = useMemo(
    () => items.filter((item) => item.kind !== 'adjustment' && item.kind !== 'text'),
    [items],
  );

  /** How many timeline clips reference each media item. */
  const usage = useMemo(() => {
    const counts = new Map<string, number>();
    for (const track of summary?.tracks ?? []) {
      for (const clip of track.clips) counts.set(clip.media, (counts.get(clip.media) ?? 0) + 1);
    }
    return counts;
  }, [summary]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = pool.filter(
      (item) =>
        (kindFilter === 'all' || item.kind === kindFilter) &&
        (q === '' || item.name.toLowerCase().includes(q) || item.path.toLowerCase().includes(q)),
    );
    const sorted = [...filtered];
    sorted.sort((a, b) => {
      if (sortKey === 'duration') return b.durationSeconds - a.durationSeconds;
      if (sortKey === 'usage') return (usage.get(b.id) ?? 0) - (usage.get(a.id) ?? 0);
      if (sortKey === 'kind' && a.kind !== b.kind) return a.kind.localeCompare(b.kind);
      return a.name.localeCompare(b.name);
    });
    return sorted;
  }, [pool, query, kindFilter, sortKey, usage]);

  const selected = pool.find((item) => item.id === selectedId) ?? null;
  const needProxy = pool.filter((item) => item.kind === 'video' && !item.hasProxy);

  /**
   * Bulk proxies run one at a time: the job queue would serialize them anyway
   * and ffmpeg transcodes are already CPU-saturating. When one settles this
   * effect starts the next, so the queue drains without a driver loop.
   */
  useEffect(() => {
    if (proxyingMediaId === null || proxyBusy || proxyStatus === null) return;
    if (proxyStatus.state === 'error') {
      setStatus(proxyStatus.error ?? 'proxy job failed');
      setProxyQueue([]);
    } else {
      void refresh();
    }
    setProxyingMediaId(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [proxyStatus, proxyBusy, proxyingMediaId, refresh]);

  useEffect(() => {
    if (proxyingMediaId !== null || proxyBusy || proxyQueue.length === 0) return;
    const [next, ...rest] = proxyQueue;
    if (next === undefined) return;
    setProxyQueue(rest);
    setProxyingMediaId(next);
    setStatus(t('media.buildingProxy', { name: pool.find((m) => m.id === next)?.name ?? next }));
    invoke('make_proxy', { mediaId: next })
      .then((res) => startProxyJob(res.jobId))
      .catch((err: unknown) => {
        setStatus(describeError(err));
        setProxyingMediaId(null);
        setProxyQueue([]);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [proxyQueue, proxyingMediaId, proxyBusy]);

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

  /**
   * Doc 01 §6's "directly into the media bin": paste the URL of something a
   * generator (or a stock site) produced and it becomes ordinary project media.
   *
   * The browser does NOT fetch it — the host does, through
   * import_media_from_url, which is where all the guarding lives (https only,
   * no loopback/LAN, per-hop redirect checks, a streaming size cap, ffprobe
   * deciding what the bytes are). Doing it here would bypass every one of
   * those and would break the one-command-API rule besides.
   *
   * Refusals are shown exactly as the host worded them: "only https URLs can
   * be imported" is a sentence a user can act on; "import failed" is not.
   */
  const doImportUrl = async (): Promise<void> => {
    const url = importUrl.trim();
    if (url === '' || busy || summary === null) return;
    setBusy(true);
    setStatus(t('media.downloading', { url }));
    try {
      const res = await mutate(() => invoke('import_media_from_url', { url }));
      setImportUrl('');
      const kb = res.bytes >= 1024 * 1024
        ? `${(res.bytes / 1024 / 1024).toFixed(1)} MB`
        : `${Math.max(1, Math.round(res.bytes / 1024))} KB`;
      setStatus(
        t(res.redirects.length > 0 ? 'media.importedUrlVia' : 'media.importedUrl', {
          name: res.fileName,
          kind: res.kind,
          duration: res.durationSeconds.toFixed(1),
          size: kb,
          redirects: res.redirects.length,
        }),
      );
    } catch (err) {
      setStatus(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const addAtPlayhead = async (item: MediaListItem): Promise<void> => {
    if (busy || summary === null) return;
    setBusy(true);
    setStatus(null);
    const wantKind = item.kind === 'audio' ? 'audio' : 'video';
    try {
      let trackId = summary.tracks.find((track) => track.kind === wantKind)?.id;
      if (trackId === undefined) {
        const created = await invoke('apply_edits', {
          ops: [{ op: 'add_track', kind: wantKind }],
          description: `add ${wantKind} track`,
        });
        if (!created.ok) throw new Error(describeIssues(created.issues));
        trackId = created.results?.[0]?.created[0];
        if (trackId === undefined) throw new Error(t('error.noTrackId'));
      }
      const res = await invoke('apply_edits', {
        ops: [{ op: 'add_clip', track: trackId, media: item.id, start: round3(playhead) }],
        description: `add ${item.name} at playhead`,
      });
      if (!res.ok) throw new Error(describeIssues(res.issues));
      setStatus(t('bin.added', { name: item.name, time: formatTimecode(playhead, fps) }));
    } catch (err) {
      setStatus(describeError(err));
    } finally {
      await refresh();
      setBusy(false);
    }
  };

  const disabled = summary === null;

  return (
    <div className="workspace-grid" style={{ gridTemplateColumns: '1fr 300px' }}>
      <div className="panel media-shell">
        <div className="panel-header media-toolbar">
          <span>{t('media.title')}</span>
          <div className="media-search">
            <Search size={13} aria-hidden="true" />
            <input
              value={query}
              placeholder={t('media.search')}
              aria-label={t('media.search')}
              disabled={disabled}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <div className="media-chips" role="group" aria-label={t('media.filterGroup')}>
            {KIND_FILTERS.map((f) => (
              <button
                key={f.id}
                className={`media-chip ${kindFilter === f.id ? 'active' : ''}`}
                aria-pressed={kindFilter === f.id}
                disabled={disabled}
                onClick={() => setKindFilter(f.id)}
              >
                {t(f.labelKey)}
              </button>
            ))}
          </div>
          <select
            aria-label={t('media.sortLabel')}
            value={sortKey}
            disabled={disabled}
            onChange={(e) => setSortKey(e.target.value as SortKey)}
          >
            <option value="name">{t('media.sort.name')}</option>
            <option value="duration">{t('media.sort.duration')}</option>
            <option value="kind">{t('media.sort.kind')}</option>
            <option value="usage">{t('media.sort.usage')}</option>
          </select>
          <button
            className="ghost media-view-btn"
            aria-label={t(view === 'grid' ? 'media.listView' : 'media.gridView')}
            disabled={disabled}
            onClick={() => setView(view === 'grid' ? 'list' : 'grid')}
          >
            {view === 'grid' ? <List size={14} /> : <LayoutGrid size={14} />}
          </button>
        </div>

        <div className="media-import">
          <input
            value={importPath}
            placeholder={t('bin.pathPlaceholder')}
            aria-label={t('bin.pathLabel')}
            disabled={disabled}
            onChange={(e) => setImportPath(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void doImport();
            }}
          />
          <button disabled={disabled || busy || importPath.trim() === ''} onClick={() => void doImport()}>
            <Import size={14} />
            {t('media.import')}
          </button>
          <button
            className="ghost"
            title={t('media.proxyAll.title')}
            disabled={disabled || needProxy.length === 0 || proxyQueue.length > 0 || proxyingMediaId !== null}
            onClick={() => setProxyQueue(needProxy.map((m) => m.id))}
          >
            {proxyQueue.length > 0 || proxyingMediaId !== null ? (
              <Loader2 size={13} className="spin" />
            ) : (
              <Zap size={13} />
            )}
            {t('media.proxyAll', { count: needProxy.length })}
          </button>
        </div>

        <div className="media-import media-import-url">
          <input
            value={importUrl}
            placeholder={t('media.importUrl.placeholder')}
            aria-label={t('media.importUrl.label')}
            disabled={disabled}
            onChange={(e) => setImportUrl(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void doImportUrl();
            }}
          />
          <button disabled={disabled || busy || importUrl.trim() === ''} onClick={() => void doImportUrl()}>
            <Link2 size={14} />
            {t('media.importUrl')}
          </button>
          <p className="muted media-url-note">
            {t('media.importUrl.note')}
          </p>
        </div>

        <div
          className={`media-body ${view} ${dragOver ? 'drag-over' : ''}`}
          aria-label={t('media.browser')}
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
          {disabled ? (
            <div className="empty-state">
              <span>{t('media.noProject')}</span>
            </div>
          ) : visible.length === 0 ? (
            <div className="empty-state">
              <span>
                {pool.length === 0 ? t('media.empty') : t('media.noMatch')}
              </span>
            </div>
          ) : (
            visible.map((item) => (
              <div
                key={item.id}
                className={`media-card ${item.id === selectedId ? 'selected' : ''}`}
                data-testid={`media-card-${item.id}`}
                role="button"
                tabIndex={0}
                aria-pressed={item.id === selectedId}
                draggable
                onDragStart={(e) => {
                  const payload = dragPayload(item);
                  e.dataTransfer.setData('application/x-sangam-media', JSON.stringify(payload));
                  e.dataTransfer.effectAllowed = 'copy';
                  setSelectedId(item.id);
                  window.dispatchEvent(new CustomEvent('sangam:media-drag', { detail: payload }));
                }}
                onDragEnd={() => window.dispatchEvent(new CustomEvent('sangam:media-drag', { detail: null }))}
                onClick={() => setSelectedId(item.id)}
                onDoubleClick={() => void addAtPlayhead(item)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') setSelectedId(item.id);
                }}
              >
                <Thumb item={item} />
                <div className="media-card-text">
                  <span className="media-card-name" title={item.path}>
                    {item.name}
                  </span>
                  <span className="media-card-meta muted">
                    <KindIcon kind={item.kind} size={11} />
                    <span className="timecode">{formatTimecode(item.durationSeconds, fps)}</span>
                    {item.width !== undefined && item.height !== undefined && (
                      <span>
                        {item.width}×{item.height}
                      </span>
                    )}
                    {(usage.get(item.id) ?? 0) > 0 && (
                      <span className="media-usage" title={t('media.usage.title')}>
                        ×{usage.get(item.id)}
                      </span>
                    )}
                    {item.hasProxy && (
                      <span className="bin-proxy-badge" title={t('bin.proxyBadge')}>
                        PROXY
                      </span>
                    )}
                    {/*
                      The one badge that is RED. Doc 04 reserves red for the
                      playhead, the primary action, recording and Claude — and
                      for error states, which this is: the file is gone and
                      every clip using it renders a placeholder card.
                    */}
                    {!item.online && (
                      <span className="media-offline-badge" title={t('media.offline.title')}>
                        {t('media.offline.badge')}
                      </span>
                    )}
                  </span>
                </div>
              </div>
            ))
          )}
        </div>

        {(status !== null || listError !== null) && (
          <div className="bin-status muted">
            <span>{status ?? listError}</span>
          </div>
        )}
      </div>

      <div className="panel media-inspector">
        <div className="panel-header">
          {t('media.inspector')}
          <span className="muted" style={{ marginLeft: 'auto', fontWeight: 400, textTransform: 'none' }}>
            {t('media.shown', { shown: visible.length, total: pool.length })}
          </span>
        </div>
        {selected === null ? (
          <div className="empty-state">
            <span>{t('media.selectPrompt')}</span>
          </div>
        ) : (
          <div className="media-inspector-body">
            <Thumb item={selected} />
            <div className="media-inspector-name">{selected.name}</div>
            <dl className="media-facts">
              <dt>{t('media.fact.kind')}</dt>
              <dd>{selected.kind}</dd>
              <dt>{t('media.fact.duration')}</dt>
              <dd className="timecode">{formatTimecode(selected.durationSeconds, fps)}</dd>
              {selected.width !== undefined && selected.height !== undefined && (
                <>
                  <dt>{t('media.fact.resolution')}</dt>
                  <dd>
                    {selected.width}×{selected.height}
                  </dd>
                </>
              )}
              <dt>{t('media.fact.audio')}</dt>
              <dd>{t(selected.hasAudio ? 'media.fact.audio.yes' : 'media.fact.audio.none')}</dd>
              <dt>{t('media.fact.proxy')}</dt>
              <dd>{t(selected.hasProxy ? 'media.fact.proxy.ready' : 'media.fact.proxy.none')}</dd>
              <dt>{t('media.fact.usedBy')}</dt>
              <dd>
                {t(
                  (usage.get(selected.id) ?? 0) === 1
                    ? 'media.fact.usedByOne'
                    : 'media.fact.usedByMany',
                  { count: usage.get(selected.id) ?? 0 },
                )}
              </dd>
              <dt>{t('media.fact.path')}</dt>
              <dd className="media-path">{selected.path}</dd>
            </dl>
            <div className="media-inspector-actions">
              <button disabled={busy} onClick={() => void addAtPlayhead(selected)}>
                <ListPlus size={14} />
                {t('media.addAtPlayhead')}
              </button>
              {selected.kind === 'video' && (
                <button
                  className="ghost"
                  disabled={selected.hasProxy || proxyingMediaId !== null}
                  onClick={() => setProxyQueue([selected.id])}
                >
                  {selected.hasProxy ? <Check size={13} /> : <Zap size={13} />}
                  {selected.hasProxy ? t('media.proxyReady') : t('media.makeProxy')}
                </button>
              )}
            </div>
            {!selected.online && (
              <div className="media-relink" role="group" aria-label={t('media.relink.group')}>
                <p className="media-relink-note">{t('media.offline.explain')}</p>
                <label className="export-field">
                  {t('media.relink.searchDir')}
                  <input
                    value={searchDir}
                    disabled={busy}
                    placeholder={t('media.relink.searchDirHint')}
                    onChange={(e) => setSearchDir(e.target.value)}
                  />
                </label>
                <button
                  className="ghost"
                  disabled={busy || searchDir.trim() === ''}
                  onClick={() => void searchForRelinks()}
                >
                  <Search size={13} />
                  {t('media.relink.find')}
                </button>
                {candidates.filter((c) => c.media === selected.id).length === 0 && searched && (
                  <p className="muted media-relink-note">{t('media.relink.none')}</p>
                )}
                {candidates
                  .filter((c) => c.media === selected.id)
                  .map((c) => (
                    <div key={c.path} className="media-relink-hit">
                      <span className="media-path" title={c.path}>
                        {baseName(c.path)}
                      </span>
                      {/*
                        SAID, not silently used. A same-named file of a
                        different size is very probably the right clip
                        re-encoded — which means different frames, and a cut
                        that quietly moves.
                      */}
                      <span className={c.match === 'exact' ? 'muted' : 'media-relink-warn'}>
                        {t(c.match === 'exact' ? 'media.relink.exact' : 'media.relink.nameOnly')}
                      </span>
                      <button
                        disabled={busy}
                        onClick={() => void relinkTo(selected.id, c.path, c.sizeBytes)}
                      >
                        {t('media.relink.use')}
                      </button>
                    </div>
                  ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
