/**
 * Track header cell: name + lock/output toggles. Both are REAL document state
 * (apply_edits `set_track_props`): a locked track rejects every op that would
 * change its clips, and a muted track contributes nothing to the render.
 *
 * One flag, two names — deliberately. `Track.muted` suppresses a track's
 * contribution whatever its kind, but Premiere calls that two different
 * things and puts two different icons on it: a speaker (Mute) on audio, an
 * eye (Toggle Track Output) on video. A speaker icon that blanks your
 * picture is a mislabelled control, so the icon and the wording follow the
 * track kind even though the underlying state does not.
 *
 * The caller passes the values straight from the timeline summary.
 * Sticky-left inside the scrolling timeline canvas.
 */

import { Eye, EyeOff, Lock, LockOpen, Volume2, VolumeX } from 'lucide-react';

export interface TrackHeaderProps {
  name: string;
  /** Short kind tag: V, A, CC. */
  kindLabel: string;
  /** Video tracks say "hide"; audio tracks say "mute". */
  kind?: 'video' | 'audio' | 'caption';
  locked?: boolean;
  muted?: boolean;
  onToggleLock?: () => void;
  onToggleMute?: () => void;
}

export function TrackHeader({
  name,
  kindLabel,
  kind = 'video',
  locked,
  muted,
  onToggleLock,
  onToggleMute,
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
      <span className="tl-head-kind muted">{kindLabel}</span>
      <span className="tl-head-name">{name}</span>
      <span className="tl-head-actions">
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
