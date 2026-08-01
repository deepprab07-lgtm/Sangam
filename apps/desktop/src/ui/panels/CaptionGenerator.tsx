/**
 * Generate captions — the wedge feature's front door (Doc 01 §4.1).
 *
 * Until now the Hinglish pipeline was only reachable through Claude or the
 * MCP server: the Captions workspace could style and fix an existing track
 * but never make one. This is the two-click path — pick a clip, pick the
 * language pair, pick a style, go.
 *
 * It is deliberately the same two commands Claude calls: transcribe on the
 * SOURCE media, then add_captions with remapFromMedia so word times are
 * mapped through whatever cuts already exist on the timeline (words landing
 * in removed regions are dropped, and we say how many).
 */

import { useState } from 'react';
import { Loader2, Wand2 } from 'lucide-react';
import type { CaptionTrack } from '@sangam/formats';
import { invoke } from '../api.ts';
import { useProject } from '../store.tsx';
import { useMediaList } from '../hooks/useMediaList.ts';
import { describeError } from '../hooks/errors.ts';
import { getLangMode, LANG_PAIRS, setLangMode } from '../prefs.ts';
import { useT, type StringKey } from '../i18n.ts';

/** ASR backends the worker understands (docs/engineering/ai-jobs.md). */
const BACKENDS: Array<{ id: string; labelKey: StringKey; hintKey: StringKey }> = [
  { id: 'auto', labelKey: 'captions.engine.auto', hintKey: 'captions.engine.auto.hint' },
  { id: 'faster-whisper', labelKey: 'captions.engine.whisper', hintKey: 'captions.engine.whisper.hint' },
  { id: 'mock', labelKey: 'captions.engine.mock', hintKey: 'captions.engine.mock.hint' },
];

/** BCP-47-ish tag stored on the caption track, per language pair. */
const LANG_TAG: Record<string, string> = { hinglish: 'hi-Latn', hi: 'hi', en: 'en' };

export function CaptionGenerator({
  style,
  onStyleChange,
  styles,
}: {
  style: CaptionTrack['style'];
  onStyleChange: (style: CaptionTrack['style']) => void;
  styles: Array<{ id: CaptionTrack['style']; name: string }>;
}) {
  const { summary, mutate } = useProject();
  const { items } = useMediaList();
  const t = useT();
  const [mediaId, setMediaId] = useState('');
  const [lang, setLang] = useState(() => getLangMode());
  const [backend, setBackend] = useState('auto');
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const candidates = items.filter((m) => m.hasAudio && m.kind !== 'adjustment' && m.kind !== 'text');
  const chosen = mediaId !== '' ? mediaId : (candidates[0]?.id ?? '');

  const generate = async (): Promise<void> => {
    if (chosen === '' || busy || summary === null) return;
    setBusy(true);
    setError(null);
    setLangMode(lang);
    try {
      setStep(t('captions.transcribing'));
      const transcript = await invoke('transcribe', { mediaId: chosen, backend, langMode: lang });
      if (!transcript.ok || transcript.words === undefined) {
        throw new Error(transcript.message ?? 'transcription failed');
      }
      if (transcript.words.length === 0) {
        setError(t('captions.noSpeech'));
        return;
      }
      setStep(t('captions.placing', { count: transcript.words.length }));
      const res = await mutate(() =>
        invoke('add_captions', {
          words: transcript.words ?? [],
          style,
          lang: LANG_TAG[lang] ?? lang,
          remapFromMedia: chosen,
        }),
      );
      if (!res.ok) throw new Error('add_captions was rejected');
      const dropped = res.droppedByRemap ?? 0;
      setStep(
        t('captions.done', {
          count: res.wordCount ?? 0,
          backend: transcript.stats?.backend ?? backend,
        }) + (dropped > 0 ? ` · ${t('captions.dropped', { count: dropped })}` : ''),
      );
    } catch (err) {
      setError(describeError(err));
      setStep(null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="caption-gen">
      <div className="caption-gen-row">
        <label htmlFor="cap-media">{t('captions.clip')}</label>
        <select
          id="cap-media"
          value={chosen}
          disabled={busy || candidates.length === 0}
          onChange={(e) => setMediaId(e.target.value)}
        >
          {candidates.length === 0 && <option value="">{t('captions.noAudioClips')}</option>}
          {candidates.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name} ({m.durationSeconds.toFixed(1)}s)
            </option>
          ))}
        </select>
      </div>

      <div className="caption-gen-row">
        <label htmlFor="cap-lang">{t('captions.language')}</label>
        <select id="cap-lang" value={lang} disabled={busy} onChange={(e) => setLang(e.target.value)}>
          {LANG_PAIRS.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </select>
      </div>
      <p className="muted caption-gen-hint">{LANG_PAIRS.find((p) => p.id === lang)?.hint}</p>

      <div className="caption-gen-row">
        <label htmlFor="cap-style">{t('captions.style')}</label>
        <select
          id="cap-style"
          value={style}
          disabled={busy}
          onChange={(e) => onStyleChange(e.target.value as CaptionTrack['style'])}
        >
          {styles.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </div>

      <div className="caption-gen-row">
        <label htmlFor="cap-backend">{t('captions.engine')}</label>
        <select id="cap-backend" value={backend} disabled={busy} onChange={(e) => setBackend(e.target.value)}>
          {BACKENDS.map((b) => (
            <option key={b.id} value={b.id}>
              {t(b.labelKey)}
            </option>
          ))}
        </select>
      </div>
      <p className="muted caption-gen-hint">
        {t(BACKENDS.find((b) => b.id === backend)?.hintKey ?? 'captions.engine.auto.hint')}
      </p>

      <button className="primary" disabled={busy || chosen === ''} onClick={() => void generate()}>
        {busy ? <Loader2 size={14} className="spin" /> : <Wand2 size={14} />}
        {t('captions.generate')}
      </button>

      {step !== null && <p className="muted caption-gen-status">{step}</p>}
      {error !== null && <p className="caption-gen-error">{error}</p>}
    </div>
  );
}
