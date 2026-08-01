/**
 * Import an existing subtitle file (Doc 01 §6's SRT/ASS interchange, inbound).
 *
 * The other front door to a caption track, beside CaptionGenerator: a creator
 * arriving from another tool already has an `.srt` and should not have to
 * re-transcribe to get it onto this timeline.
 *
 * The browser cannot hand the host a path, so the file's TEXT goes over the
 * command API the way a `.cube` goes as base64 — `import_captions` accepts
 * either, and subtitle files are small enough that sending the content beats
 * staging it on disk first.
 *
 * WHY THE WARNINGS ARE THE MAIN EVENT HERE. A subtitle file stores one time
 * per LINE; a caption track stores one per WORD, which is what Karaoke Fill,
 * Word Pop and Typewriter animate. So the word times are estimated, inline
 * styling is dropped, and overlapping cues are shortened. Showing a success
 * tick and hiding that would leave someone picking Karaoke Fill and quietly
 * wondering why the sweep does not land on the beat. The list is rendered
 * every time, not behind a disclosure.
 */

import { useRef, useState } from 'react';
import { AlertTriangle, FileUp, Loader2 } from 'lucide-react';
import type { CaptionTrack } from '@sangam/formats';
import { invoke } from '../api.ts';
import { useProject } from '../store.tsx';
import { describeError } from '../hooks/errors.ts';
import { useT } from '../i18n.ts';

/** What the parser will accept; detection reads the CONTENT, not this. */
const ACCEPT = '.srt,.vtt,.ass,.ssa,text/plain';

export function SubtitleImport({ style }: { style: CaptionTrack['style'] }) {
  const { mutate } = useProject();
  const t = useT();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  const pick = async (file: File): Promise<void> => {
    setBusy(true);
    setError(null);
    setWarnings([]);
    setStatus(t('captions.import.reading', { name: file.name }));
    try {
      const text = await file.text();
      const result = await mutate(() =>
        invoke('import_captions', { text, fileName: file.name, style }),
      );
      setStatus(
        t('captions.import.done', {
          count: result.cueCount ?? 0,
          name: file.name,
          format: (result.format ?? '').toUpperCase(),
        }),
      );
      setWarnings(result.warnings ?? []);
    } catch (err) {
      setStatus(null);
      setError(t('captions.import.failed', { name: file.name, message: describeError(err) }));
    } finally {
      setBusy(false);
      // Let the same file be picked again after a failure — a browser file
      // input fires no change event when the value is unchanged.
      if (inputRef.current) inputRef.current.value = '';
    }
  };

  return (
    <div className="caption-import">
      <div className="caption-import-head">
        <FileUp size={13} />
        <span>{t('captions.import')}</span>
      </div>
      <p className="muted caption-import-hint">{t('captions.import.hint')}</p>

      <input
        ref={inputRef}
        type="file"
        accept={ACCEPT}
        style={{ display: 'none' }}
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void pick(file);
        }}
      />
      <button disabled={busy} onClick={() => inputRef.current?.click()}>
        {busy ? <Loader2 size={14} className="spin" /> : <FileUp size={14} />}
        {t('captions.import.button')}
      </button>

      {status !== null && <p className="muted caption-import-status">{status}</p>}
      {error !== null && <p className="caption-gen-error">{error}</p>}

      {warnings.length > 0 && (
        <div className="caption-import-warnings">
          <div className="caption-import-warn-head">
            <AlertTriangle size={12} />
            {t('captions.import.notes')}
          </div>
          <ul>
            {warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
