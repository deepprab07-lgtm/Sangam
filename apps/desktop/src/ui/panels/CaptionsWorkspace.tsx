/**
 * Captions workspace v0 (Doc 04 §3.2): word-chip transcript of the first
 * caption track on the left (double-click a chip to fix spelling — timing
 * preserved), one-click style gallery + live styled frame on the right.
 *
 * The engine has no per-word edit op yet, so a spelling fix rebuilds the
 * track: remove_caption_track + add_caption_track with the edited words, in
 * ONE transactional apply_edits batch (times pass through as exact rationals).
 *
 * The full caption items are read via read_preview_file('project.sangam') —
 * the summary only carries word counts, and the command surface is frozen.
 */

import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { Captions as CaptionsIcon, Loader2 } from 'lucide-react';
import type { CaptionTrack, RationalTime } from '@sangam/formats';
import { invoke } from '../api.ts';
import { useProject } from '../store.tsx';
import type { WireEditOp } from '../../shared/commands.ts';
import { CaptionGenerator } from './CaptionGenerator.tsx';
import { SubtitleImport } from './SubtitleImport.tsx';
import { useT } from '../i18n.ts';
import './claude.css';
import './captions.css';

const STYLES: Array<{ id: CaptionTrack['style']; name: string }> = [
  { id: 'karaoke_fill', name: 'Karaoke Fill' },
  { id: 'word_pop', name: 'Word Pop' },
  { id: 'bold_chunk', name: 'Bold Chunk' },
  { id: 'minimal', name: 'Minimal' },
  { id: 'bounce', name: 'Bounce' },
  { id: 'neon_glow', name: 'Neon Glow' },
  { id: 'typewriter', name: 'Typewriter' },
  { id: 'lyric', name: 'Lyric Mode' },
];

function toSec(t: RationalTime): number {
  return t.den !== 0 ? t.num / t.den : 0;
}

function decodeBase64Utf8(base64: string): string {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function StyleMini({ style }: { style: CaptionTrack['style'] }) {
  switch (style) {
    case 'karaoke_fill':
      return (
        <div className="style-mini karaoke_fill">
          <span>swagat hai</span>
        </div>
      );
    case 'word_pop':
      return (
        <div className="style-mini word_pop">
          swagat <span className="pop">hai</span>
        </div>
      );
    case 'bold_chunk':
      return (
        <div className="style-mini bold_chunk">
          <span>swagat</span>
          <span className="accent">hai</span>
        </div>
      );
    case 'minimal':
      return <div className="style-mini minimal">swagat hai</div>;
    case 'bounce':
      return (
        <div className="style-mini bounce">
          swagat <span className="pop">hai</span>
        </div>
      );
    case 'neon_glow':
      return <div className="style-mini neon_glow">swagat hai</div>;
    case 'typewriter':
      return (
        <div className="style-mini typewriter">
          swagat ha<span className="caret">|</span>
        </div>
      );
    case 'lyric':
      return (
        <div className="style-mini lyric">
          <span>swagat hai</span>
        </div>
      );
  }
}

export function CaptionsWorkspace() {
  const { revision, mutate } = useProject();
  const t = useT();

  const [track, setTrack] = useState<CaptionTrack | null>(null);
  const [docLoaded, setDocLoaded] = useState(false);
  /** Style for a track that does not exist yet — the generator's picker. */
  const [newStyle, setNewStyle] = useState<CaptionTrack['style']>('karaoke_fill');
  const [editing, setEditing] = useState<{ itemId: string; value: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [applyingStyle, setApplyingStyle] = useState<CaptionTrack['style'] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [frame, setFrame] = useState<{ dataUrl: string; atSeconds: number } | null>(null);
  const [frameLoading, setFrameLoading] = useState(false);
  const editInputRef = useRef<HTMLInputElement | null>(null);

  // The document of record: read project.sangam through the command API.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await invoke('read_preview_file', { path: 'project.sangam' });
        const parsed = JSON.parse(decodeBase64Utf8(res.base64)) as {
          captionTracks?: CaptionTrack[];
        };
        if (!cancelled) {
          setTrack(parsed.captionTracks?.[0] ?? null);
          setDocLoaded(true);
        }
      } catch {
        if (!cancelled) {
          setTrack(null);
          setDocLoaded(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [revision]);

  useEffect(() => {
    if (editing) editInputRef.current?.focus();
  }, [editing]);

  // Middle of the first caption line — where the live styled frame renders.
  const firstLineMid = useMemo(() => {
    if (!track || track.items.length === 0) return null;
    const first = track.items[0];
    if (!first) return null;
    const lineItems = track.items.filter((it) => it.line === first.line);
    const startS = Math.min(...lineItems.map((it) => toSec(it.start)));
    const endS = Math.max(...lineItems.map((it) => toSec(it.start) + toSec(it.dur)));
    return (startS + endS) / 2;
  }, [track]);

  // Live styled frame (full quality), re-fetched on style change / edits.
  const trackStyle = track?.style ?? null;
  useEffect(() => {
    if (firstLineMid === null) {
      setFrame(null);
      return;
    }
    let cancelled = false;
    setFrameLoading(true);
    void invoke('get_frame', { at: firstLineMid, quality: 'full', source: 'ui' })
      .then((res) => {
        if (!cancelled) {
          setFrame({ dataUrl: `data:image/png;base64,${res.pngBase64}`, atSeconds: res.atSeconds });
        }
      })
      .catch(() => {
        if (!cancelled) setFrame(null);
      })
      .finally(() => {
        if (!cancelled) setFrameLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [firstLineMid, trackStyle, revision]);

  const commitEdit = async () => {
    if (!track || !editing || saving) return;
    const nextText = editing.value.trim();
    const original = track.items.find((it) => it.id === editing.itemId);
    if (!original || nextText.length === 0 || nextText === original.text) {
      setEditing(null);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      // No per-word edit op in the engine yet: rebuild the track in ONE
      // transactional batch, timings passed through as exact rationals.
      const ops: WireEditOp[] = [
        { op: 'remove_caption_track', captionTrack: track.id },
        {
          op: 'add_caption_track',
          style: track.style,
          lang: track.lang,
          verticalPosition: track.verticalPosition,
          items: track.items.map((it) => ({
            text: it.id === editing.itemId ? nextText : it.text,
            start: it.start,
            dur: it.dur,
            line: it.line,
          })),
        },
      ];
      const result = await mutate(() =>
        invoke('apply_edits', {
          ops,
          description: `fix caption word "${original.text}" → "${nextText}"`,
        }),
      );
      if (!result.ok) {
        setError(t('captions.editFailed'));
      } else {
        setEditing(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const applyStyle = async (style: CaptionTrack['style']) => {
    if (!track || style === track.style || applyingStyle !== null) return;
    setApplyingStyle(style);
    setError(null);
    try {
      await mutate(() => invoke('set_caption_style', { captionTrackId: track.id, style }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setApplyingStyle(null);
    }
  };

  if (docLoaded && !track) {
    return (
      <div className="workspace-grid" style={{ gridTemplateColumns: '1fr minmax(300px, 380px) 1fr' }}>
        <div />
        <div className="panel">
          <div className="panel-header">
            <CaptionsIcon size={13} />
            {t('captions.generate')}
          </div>
          <CaptionGenerator style={newStyle} onStyleChange={setNewStyle} styles={STYLES} />
          {/*
            The second front door, under the first. Generating is the wedge and
            goes at the top; importing is what a creator arriving from another
            tool needs, and it shares the style picker above it so the file
            lands in the style they already chose.
          */}
          <SubtitleImport style={newStyle} />
        </div>
        <div />
      </div>
    );
  }

  return (
    <div className="workspace-grid captions-ws">
      <div className="panel">
        <div className="panel-header">
          {t('captions.transcript')}
          <span className="captions-lang-pill">Hindi → Hinglish (Roman)</span>
          {track && (
            <span className="muted" style={{ marginLeft: 'auto', textTransform: 'none' }}>
              {t('captions.wordCount', { count: track.items.length })}
            </span>
          )}
        </div>
        <div className="panel-body">
          {!track ? (
            <div className="empty-state">
              <Loader2 size={16} className="claude-spin" />
            </div>
          ) : (
            <div className="caption-chips">
              {track.items.map((item, i) => {
                const prev = i > 0 ? track.items[i - 1] : undefined;
                const lineBreak = prev !== undefined && prev.line !== item.line;
                if (editing?.itemId === item.id) {
                  return (
                    <Fragment key={item.id}>
                      {lineBreak && <span className="caption-line-break" />}
                      <span className="caption-chip-edit">
                        <input
                          ref={editInputRef}
                          value={editing.value}
                          disabled={saving}
                          onChange={(e) =>
                            setEditing({ itemId: item.id, value: e.target.value })
                          }
                          onBlur={() => void commitEdit()}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') void commitEdit();
                            if (e.key === 'Escape') setEditing(null);
                          }}
                        />
                      </span>
                    </Fragment>
                  );
                }
                return (
                  <Fragment key={item.id}>
                    {lineBreak && <span className="caption-line-break" />}
                    <span
                      className="caption-chip"
                      title={`${toSec(item.start).toFixed(2)}s +${toSec(item.dur).toFixed(2)}s · line ${item.line}`}
                      onDoubleClick={() => setEditing({ itemId: item.id, value: item.text })}
                    >
                      {item.text}
                    </span>
                  </Fragment>
                );
              })}
            </div>
          )}
        </div>
      </div>

      <div className="captions-right">
        <div className="panel" style={{ flex: 'none' }}>
          <div className="panel-header">{t('captions.styleGallery')}</div>
          <div className="caption-style-grid">
            {STYLES.map((style) => (
              <button
                key={style.id}
                className={`caption-style-card ${track?.style === style.id ? 'active' : ''}`}
                onClick={() => void applyStyle(style.id)}
                disabled={!track || applyingStyle !== null}
              >
                <StyleMini style={style.id} />
                <span className="style-name">
                  {style.name}
                  {applyingStyle === style.id && <Loader2 size={11} className="claude-spin" />}
                </span>
              </button>
            ))}
          </div>
        </div>

        <div className="panel captions-frame-panel">
          <div className="panel-header">
            {t('captions.styledFrame')}
            {frame && (
              <span className="timecode" style={{ marginLeft: 'auto' }}>
                {frame.atSeconds.toFixed(2)}s
              </span>
            )}
          </div>
          <div className="captions-frame">
            {frameLoading && <Loader2 size={16} className="claude-spin" />}
            {!frameLoading && frame && (
              <img src={frame.dataUrl} alt={t('captions.styledFrame.alt')} />
            )}
            {!frameLoading && !frame && <span className="muted">{t('captions.noFrame')}</span>}
          </div>
        </div>
      </div>

      {error !== null && (
        <div className="claude-error-row" style={{ position: 'fixed', right: 16, bottom: 16, zIndex: 50 }}>
          <span>{error}</span>
          <button className="ghost" onClick={() => setError(null)}>
            dismiss
          </button>
        </div>
      )}
    </div>
  );
}
