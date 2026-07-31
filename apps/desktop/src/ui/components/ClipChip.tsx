/**
 * A clip on the timeline: rounded-rect chip, raised bg, 1px border, name +
 * duration. Selected = 2px white border; caption chips render red-tint
 * (Doc 04 §3.1). Positions are set instantly — the timeline never animates.
 */

import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from 'react';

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
  onClick,
  onPointerDown,
  onTrimStart,
}: ClipChipProps) {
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
