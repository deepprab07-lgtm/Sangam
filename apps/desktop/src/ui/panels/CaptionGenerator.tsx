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

/** ASR backends the worker understands (docs/engineering/ai-jobs.md). */
const BACKENDS: Array<{ id: string; label: string; hint: string }> = [
  { id: 'auto', label: 'Auto', hint: 'Real model if installed, mock otherwise' },
  { id: 'faster-whisper', label: 'Whisper (local)', hint: 'Oriserve Hinglish model on your GPU' },
  { id: 'mock', label: 'Mock', hint: 'Deterministic placeholder words — for testing the look' },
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
      setStep('Transcribing… (first run downloads the model — this can take a few minutes)');
      const transcript = await invoke('transcribe', { mediaId: chosen, backend, langMode: lang });
      if (!transcript.ok || transcript.words === undefined) {
        throw new Error(transcript.message ?? 'transcription failed');
      }
      if (transcript.words.length === 0) {
        setError('No speech found in that clip.');
        return;
      }
      setStep(`Placing ${transcript.words.length} words…`);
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
        `${res.wordCount ?? 0} words captioned with the ${transcript.stats?.backend ?? backend} backend` +
          (dropped > 0 ? ` · ${dropped} fell in trimmed-out regions` : ''),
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
        <label htmlFor="cap-media">Clip</label>
        <select
          id="cap-media"
          value={chosen}
          disabled={busy || candidates.length === 0}
          onChange={(e) => setMediaId(e.target.value)}
        >
          {candidates.length === 0 && <option value="">No footage with audio yet</option>}
          {candidates.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name} ({m.durationSeconds.toFixed(1)}s)
            </option>
          ))}
        </select>
      </div>

      <div className="caption-gen-row">
        <label htmlFor="cap-lang">Language</label>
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
        <label htmlFor="cap-style">Style</label>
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
        <label htmlFor="cap-backend">Engine</label>
        <select id="cap-backend" value={backend} disabled={busy} onChange={(e) => setBackend(e.target.value)}>
          {BACKENDS.map((b) => (
            <option key={b.id} value={b.id}>
              {b.label}
            </option>
          ))}
        </select>
      </div>
      <p className="muted caption-gen-hint">{BACKENDS.find((b) => b.id === backend)?.hint}</p>

      <button className="primary" disabled={busy || chosen === ''} onClick={() => void generate()}>
        {busy ? <Loader2 size={14} className="spin" /> : <Wand2 size={14} />}
        Generate captions
      </button>

      {step !== null && <p className="muted caption-gen-status">{step}</p>}
      {error !== null && <p className="caption-gen-error">{error}</p>}
    </div>
  );
}
