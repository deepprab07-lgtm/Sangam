/**
 * Timeline-toolbar control for TRACK MATTES: cutting the selected clip with
 * another LAYER (Doc 01 §4.10's masks/mattes).
 *
 * A mask cuts with a shape the document owns. A matte cuts with a placed clip,
 * so the cut carries that clip's own effects, transform and animation — which
 * is why "text filled with footage" and the shape-driven reveal are this one
 * feature. The op is `set_clip_props` with a `trackMatte`, exactly the op an
 * agent sends; there is no second path.
 *
 * Only clips that OVERLAP the selection in time are offered. A matte that ends
 * before the layer does leaves the rest of the layer uncut — legal, and the
 * export warns about it — but it is never what someone picking from a menu
 * meant, so the menu does not suggest it. Clips that are themselves matted are
 * excluded too, because the engine refuses chains (`matte.chained`) and a menu
 * that offers a choice the engine will reject is a menu that lies.
 */

import { useEffect, useState } from 'react';
import { SquareStack } from 'lucide-react';
import type { WireEditOp } from '../../shared/commands.ts';
import { useT, type StringKey } from '../i18n.ts';

export type MatteMode = 'alpha' | 'alpha_inverted' | 'luma' | 'luma_inverted';

export interface MatteSource {
  id: string;
  /** Track name plus what the clip is, e.g. "V3 · SANGAM". */
  label: string;
}

export interface MatteControlsProps {
  clipId: string;
  /** The committed matte (undefined = this clip is not cut by anything). */
  matte: { source: string; mode: MatteMode } | undefined;
  /** Clips this one may legally be cut by, already filtered by the caller. */
  candidates: MatteSource[];
  /** Clips this one is currently CUTTING, if any — it then draws nothing. */
  mattes: string[];
  onApply: (ops: WireEditOp[], description: string) => Promise<boolean>;
}

const MODES: Array<{ value: MatteMode; key: StringKey }> = [
  { value: 'alpha', key: 'matte.mode.alpha' },
  { value: 'alpha_inverted', key: 'matte.mode.alphaInverted' },
  { value: 'luma', key: 'matte.mode.luma' },
  { value: 'luma_inverted', key: 'matte.mode.lumaInverted' },
];

export function MatteControls({ clipId, matte, candidates, mattes, onApply }: MatteControlsProps) {
  const t = useT();
  const [open, setOpen] = useState(false);

  // Close when the selection moves: a popover left open over a different
  // clip's parameters is how someone edits the wrong layer.
  useEffect(() => {
    setOpen(false);
  }, [clipId]);

  const commit = (source: string | null, mode: MatteMode): void => {
    const payload = source === null ? null : { source, mode };
    void onApply(
      [{ op: 'set_clip_props', clip: clipId, trackMatte: payload }],
      payload === null ? 'remove track matte' : 'set track matte',
    );
  };

  const isSource = mattes.length > 0;

  return (
    <span className="matte-controls">
      <button
        className={`ghost ${open || matte !== undefined || isSource ? 'toggled' : ''}`}
        aria-label={t('matte.controls')}
        aria-pressed={open}
        title={t('matte.controls.title')}
        onClick={() => setOpen(!open)}
      >
        <SquareStack size={14} />
        {matte !== undefined && <span className="crop-active-dot" />}
      </button>
      {open && (
        <span className="matte-popover" role="group" aria-label={t('matte.params')}>
          {/*
            Said first, because it is the confusing state: this clip is on top,
            unmuted and full of picture, and draws nothing at all. Without a
            line here that reads as a rendering bug.
          */}
          {isSource && (
            <span className="muted matte-note">
              {t('matte.isSource', { count: String(mattes.length) })}
            </span>
          )}
          <label className="crop-field">
            <span className="muted">{t('matte.source')}</span>
            <select
              aria-label={t('matte.aria.source')}
              value={matte?.source ?? ''}
              onChange={(e) => {
                const next = e.target.value;
                commit(next === '' ? null : next, matte?.mode ?? 'alpha');
              }}
            >
              <option value="">{t('matte.none')}</option>
              {candidates.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
          {candidates.length === 0 && (
            <span className="muted matte-note">{t('matte.noCandidates')}</span>
          )}
          <label className="crop-field">
            <span className="muted">{t('matte.mode')}</span>
            <select
              aria-label={t('matte.aria.mode')}
              disabled={matte === undefined}
              value={matte?.mode ?? 'alpha'}
              onChange={(e) => {
                if (matte === undefined) return;
                commit(matte.source, e.target.value as MatteMode);
              }}
            >
              {MODES.map((m) => (
                <option key={m.value} value={m.value}>
                  {t(m.key)}
                </option>
              ))}
            </select>
          </label>
        </span>
      )}
    </span>
  );
}
