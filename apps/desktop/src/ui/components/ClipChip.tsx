/**
 * A clip on the timeline: rounded-rect chip, raised bg, 1px border, name +
 * duration. Selected = 2px white border; caption chips render red-tint
 * (Doc 04 §3.1). Positions are set instantly — the timeline never animates.
 *
 * When `waveformMediaId` is set (the clip's media hasAudio, per list_media),
 * a low-opacity waveform strip renders behind the labels along the bottom of
 * the chip — decorative only: it never changes chip geometry and is
 * pointer-events:none so it can't interfere with drag/trim.
 */

import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from 'react';
import { useWaveform } from '../hooks/useWaveform.ts';

export interface ClipChipProps {
  id: string;
  label: string;
  /** Duration timecode; empty string hides it. */
  durationLabel: string;
  /** Pixel geometry inside the lane. */
  left: number;
  width: number;
  selected: boolean;
  /** Caption-track chip: red-tint fill, no trim handles. */
  caption?: boolean;
  /** Media id to show a waveform strip for; omit when the media has no audio. */
  waveformMediaId?: string;
  onClick?: (e: ReactMouseEvent<HTMLDivElement>) => void;
  onPointerDown?: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onTrimStart?: (e: ReactPointerEvent<HTMLDivElement>, edge: 'in' | 'out') => void;
}

export function ClipChip({
  id,
  label,
  durationLabel,
  left,
  width,
  selected,
  caption,
  waveformMediaId,
  onClick,
  onPointerDown,
  onTrimStart,
}: ClipChipProps) {
  const waveformUrl = useWaveform(caption ? null : (waveformMediaId ?? null));
  const classes = ['tl-clip'];
  if (selected) classes.push('selected');
  if (caption) classes.push('caption');
  return (
    <div
      className={classes.join(' ')}
      data-testid={`clip-${id}`}
      data-selected={selected ? 'true' : 'false'}
      style={{ left, width }}
      title={label}
      role="button"
      tabIndex={-1}
      onClick={onClick}
      onPointerDown={onPointerDown}
    >
      {waveformUrl !== null && (
        <img className="tl-clip-waveform" src={waveformUrl} alt="" aria-hidden="true" draggable={false} />
      )}
      {onTrimStart && (
        <div
          className="tl-trim in"
          aria-hidden="true"
          onPointerDown={(e) => onTrimStart(e, 'in')}
        />
      )}
      <span className="tl-clip-name">{label}</span>
      {durationLabel !== '' && <span className="tl-clip-dur timecode">{durationLabel}</span>}
      {onTrimStart && (
        <div
          className="tl-trim out"
          aria-hidden="true"
          onPointerDown={(e) => onTrimStart(e, 'out')}
        />
      )}
    </div>
  );
}
