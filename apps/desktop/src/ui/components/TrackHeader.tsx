/**
 * Track header cell: name + lock/mute toggles. apply_edits has no op for
 * track lock/mute yet, so the toggles are honest view state (they do gate
 * local drag/razor interactions) — wired to real ops when the contract grows
 * them. Sticky-left inside the scrolling timeline canvas.
 */

import { Lock, LockOpen, Volume2, VolumeX } from 'lucide-react';

export interface TrackHeaderProps {
  name: string;
  /** Short kind tag: V, A, CC. */
  kindLabel: string;
  locked?: boolean;
  muted?: boolean;
  onToggleLock?: () => void;
  onToggleMute?: () => void;
}

export function TrackHeader({ name, kindLabel, locked, muted, onToggleLock, onToggleMute }: TrackHeaderProps) {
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
            aria-label={muted ? `Unmute ${name}` : `Mute ${name}`}
            aria-pressed={muted === true}
            title={muted ? 'Unmute track' : 'Mute track'}
            onClick={onToggleMute}
            style={muted ? { color: 'var(--text-bright)' } : undefined}
          >
            {muted ? <VolumeX size={12} /> : <Volume2 size={12} />}
          </button>
        )}
      </span>
    </div>
  );
}
