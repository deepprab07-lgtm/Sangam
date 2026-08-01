/**
 * Track header cell: the target badge, the name, and the lock / output / solo
 * toggles. All three toggles are REAL document state (apply_edits
 * `set_track_props`): a locked track rejects every op that would change its
 * clips, a muted track contributes nothing to the render, and a soloed track
 * silences the rest without touching their mute flags.
 *
 * One flag, two names — deliberately. `Track.muted` suppresses a track's
 * contribution whatever its kind, but Premiere calls that two different
 * things and puts two different icons on it: a speaker (Mute) on audio, an
 * eye (Toggle Track Output) on video. A speaker icon that blanks your
 * picture is a mislabelled control, so the icon and the wording follow the
 * track kind even though the underlying state does not.
 *
 * **Targeting is the kind badge itself** — the "V1"/"A1" box, exactly where
 * Premiere puts it — rather than a fifth icon. Four icons in a 132px header
 * is where a track header stops being readable, and the badge was already a
 * per-track label doing nothing else.
 *
 * The height button is the odd one out: it is the only control here that
 * changes nothing in the document (see hooks/trackHeights.ts).
 *
 * The caller passes the values straight from the timeline summary.
 * Sticky-left inside the scrolling timeline canvas.
 */

import { ChevronsUpDown, Eye, EyeOff, Lock, LockOpen, Volume2, VolumeX } from 'lucide-react';

export interface TrackHeaderProps {
  name: string;
  /** Short kind tag: V, A, CC. */
  kindLabel: string;
  /** Video tracks say "hide"; audio tracks say "mute". */
  kind?: 'video' | 'audio' | 'caption';
  locked?: boolean;
  muted?: boolean;
  solo?: boolean;
  targeted?: boolean;
  onToggleLock?: () => void;
  onToggleMute?: () => void;
  onToggleSolo?: () => void;
  onToggleTarget?: () => void;
  /** Cycle small → medium → large (view state, not the document). */
  onCycleHeight?: () => void;
  heightLabel?: string;
}

export function TrackHeader({
  name,
  kindLabel,
  kind = 'video',
  locked,
  muted,
  solo,
  targeted,
  onToggleLock,
  onToggleMute,
  onToggleSolo,
  onToggleTarget,
  onCycleHeight,
  heightLabel,
}: TrackHeaderProps) {
  const isAudio = kind === 'audio';
  const OnIcon = isAudio ? Volume2 : Eye;
  const OffIcon = isAudio ? VolumeX : EyeOff;
  const label = muted
    ? isAudio
      ? `Unmute ${name}`
      : `Show ${name}`
    : isAudio
      ? `Mute ${name}`
      : `Hide ${name}`;
  const tip = isAudio
    ? muted
      ? 'Unmute track'
      : 'Mute track'
    : muted
      ? 'Show track'
      : 'Hide track (no picture from this track)';

  return (
    <div className="tl-head">
      {onToggleTarget ? (
        <button
          className={`tl-head-kind tl-head-target ${targeted === true ? 'targeted' : ''}`}
          aria-label={targeted === true ? `Untarget ${name}` : `Target ${name}`}
          aria-pressed={targeted === true}
          title={
            targeted === true
              ? 'Targeted: this track rides inserts and ripple deletes made elsewhere. Click to untarget.'
              : 'Not targeted: an insert elsewhere will leave this track where it is (and out of sync). Click to target.'
          }
          onClick={onToggleTarget}
        >
          {kindLabel}
        </button>
      ) : (
        <span className="tl-head-kind muted">{kindLabel}</span>
      )}
      <span className="tl-head-name">{name}</span>
      <span className="tl-head-actions">
        {onCycleHeight && (
          <button
            className="ghost tl-head-btn"
            aria-label={`Track height for ${name}${heightLabel === undefined ? '' : ` (${heightLabel})`}`}
            title={`Track height: ${heightLabel ?? 'medium'} — click to cycle small / medium / large`}
            onClick={onCycleHeight}
          >
            <ChevronsUpDown size={12} />
          </button>
        )}
        {onToggleSolo && (
          <button
            className={`ghost tl-head-btn tl-head-solo ${solo === true ? 'on' : ''}`}
            aria-label={solo === true ? `Unsolo ${name}` : `Solo ${name}`}
            aria-pressed={solo === true}
            title={
              solo === true
                ? 'Soloed — click to hear (and see) everything again'
                : 'Solo this track. Other tracks keep their own mute state.'
            }
            onClick={onToggleSolo}
          >
            S
          </button>
        )}
        {onToggleLock && (
          <button
            className="ghost tl-head-btn"
            aria-label={locked ? `Unlock ${name}` : `Lock ${name}`}
            aria-pressed={locked === true}
            title={locked ? 'Unlock track' : 'Lock track'}
            onClick={onToggleLock}
            style={locked ? { color: 'var(--text-bright)' } : undefined}
          >
            {locked ? <Lock size={12} /> : <LockOpen size={12} />}
          </button>
        )}
        {onToggleMute && (
          <button
            className="ghost tl-head-btn"
            aria-label={label}
            aria-pressed={muted === true}
            title={tip}
            onClick={onToggleMute}
            style={muted ? { color: 'var(--text-bright)' } : undefined}
          >
            {muted ? <OffIcon size={12} /> : <OnIcon size={12} />}
          </button>
        )}
      </span>
    </div>
  );
}
