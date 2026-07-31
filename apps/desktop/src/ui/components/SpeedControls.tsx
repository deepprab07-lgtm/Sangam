/**
 * Timeline-toolbar speed controls (Doc 01 §4.12 v1): set a selected clip's
 * playback speed as a percentage, Premiere Speed/Duration-style. With
 * "adjust duration" checked (default) it commits a single-segment ramp_speed
 * — the clip's timeline length recalculates so the same source range plays,
 * and later clips ripple. Unchecked commits set_clip_props speed only (the
 * clip keeps its length and reads more/less source). Multi-segment ramps are
 * available to Claude via ramp_speed; a gesture editor arrives with keyframes.
 */

import { useEffect, useState } from 'react';
import { Gauge } from 'lucide-react';
import type { WireEditOp } from '../../shared/commands.ts';

export interface SpeedControlsProps {
  clipId: string;
  /** Current speed as a 'num/den' string from the summary. */
  speed: string;
  durationSeconds: number;
  onApply: (ops: WireEditOp[], description: string) => Promise<boolean>;
}

const round3 = (n: number): number => Math.round(n * 1000) / 1000;

export function parseSpeedFactor(speed: string): number {
  const [num, den] = speed.split('/').map(Number);
  return num !== undefined && den !== undefined && den !== 0 ? num / den : 1;
}

export function SpeedControls({ clipId, speed, durationSeconds, onApply }: SpeedControlsProps) {
  const committedPct = Math.round(parseSpeedFactor(speed) * 100);
  const [open, setOpen] = useState(false);
  const [pct, setPct] = useState(committedPct);
  const [adjustDuration, setAdjustDuration] = useState(true);

  useEffect(() => {
    setPct(committedPct);
  }, [clipId, committedPct]);

  const apply = (): void => {
    const clamped = Math.min(400, Math.max(10, Math.round(pct)));
    if (clamped === committedPct) return;
    if (adjustDuration) {
      // Same source range at the new speed: dur' = dur * oldSpeed / newSpeed.
      const newDur = round3((durationSeconds * parseSpeedFactor(speed)) / (clamped / 100));
      void onApply(
        [{ op: 'ramp_speed', clip: clipId, segments: [{ speed: { num: clamped, den: 100 }, dur: newDur }] }],
        `speed ${clamped}%`,
      );
    } else {
      void onApply(
        [{ op: 'set_clip_props', clip: clipId, speed: { num: clamped, den: 100 } }],
        `speed ${clamped}% (keep duration)`,
      );
    }
  };

  return (
    <span className="crop-controls">
      <button
        className={`ghost ${open || committedPct !== 100 ? 'toggled' : ''}`}
        aria-label="Speed controls"
        aria-pressed={open}
        title="Clip speed (Premiere Speed/Duration)"
        onClick={() => setOpen(!open)}
      >
        <Gauge size={14} />
        {committedPct !== 100 && <span className="crop-active-dot" />}
      </button>
      {open && (
        <span className="crop-popover" role="group" aria-label="Speed parameters">
          <label className="crop-field">
            <span className="muted">Speed</span>
            <input
              type="number"
              min={10}
              max={400}
              step={5}
              value={pct}
              aria-label="Clip speed percent"
              style={{ width: 56 }}
              onChange={(e) => setPct(Number(e.target.value))}
            />
            <span className="timecode">%</span>
          </label>
          <label className="crop-field" title="Recalculate the clip's length so the same footage plays (ripples later clips)">
            <input
              type="checkbox"
              checked={adjustDuration}
              aria-label="Adjust clip duration"
              onChange={(e) => setAdjustDuration(e.target.checked)}
            />
            <span className="muted">adjust duration</span>
          </label>
          <button aria-label="Apply speed" onClick={apply}>
            Apply
          </button>
        </span>
      )}
    </span>
  );
}
