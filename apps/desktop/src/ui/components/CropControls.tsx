/**
 * Timeline-toolbar controls for crop & rounded crop (Doc 01 §4.8, the
 * podcast-clip look): edge crops as percentages, corner radius and edge
 * feather in output pixels. Renders when a clip is selected (Timeline keeps
 * clip and transition selection mutually exclusive). Values commit on
 * change-end through the same applyOps plumbing as every other timeline
 * edit — a `set_clip_props` op with the full crop object, or `crop: null`
 * to remove it.
 */

import { useEffect, useState } from 'react';
import { Crop as CropIcon, X } from 'lucide-react';
import type { WireEditOp } from '../../shared/commands.ts';

export interface ClipCrop {
  left: number;
  top: number;
  right: number;
  bottom: number;
  radius: number;
  feather?: number;
}

export interface CropControlsProps {
  clipId: string;
  /** Current committed crop (undefined = clip has none yet). */
  crop: ClipCrop | undefined;
  onApply: (ops: WireEditOp[], description: string) => Promise<boolean>;
}

const EMPTY: ClipCrop = { left: 0, top: 0, right: 0, bottom: 0, radius: 0, feather: 0 };

const isEmpty = (c: ClipCrop): boolean =>
  c.left === 0 && c.top === 0 && c.right === 0 && c.bottom === 0 && c.radius === 0 && (c.feather ?? 0) === 0;

export function CropControls({ clipId, crop, onApply }: CropControlsProps) {
  const [draft, setDraft] = useState<ClipCrop>(crop ?? EMPTY);
  const [open, setOpen] = useState(false);

  // Re-seed when the selected clip (or its committed crop) changes identity.
  useEffect(() => {
    setDraft(crop ?? EMPTY);
  }, [clipId, crop]);

  const commit = (next: ClipCrop): void => {
    setDraft(next);
    const payload = isEmpty(next)
      ? null
      : {
          left: next.left,
          top: next.top,
          right: next.right,
          bottom: next.bottom,
          radius: next.radius,
          ...((next.feather ?? 0) > 0 ? { feather: next.feather } : {}),
        };
    void onApply(
      [{ op: 'set_clip_props', clip: clipId, crop: payload }],
      payload === null ? 'remove crop' : 'set crop',
    );
  };

  const edge = (key: 'left' | 'top' | 'right' | 'bottom', label: string) => (
    <label className="crop-field">
      <span className="muted">{label}</span>
      <input
        type="range"
        min={0}
        max={45}
        step={1}
        value={Math.round(draft[key] * 100)}
        aria-label={`Crop ${key} percent`}
        onChange={(e) => setDraft({ ...draft, [key]: Number(e.target.value) / 100 })}
        onMouseUp={() => commit(draft)}
        onTouchEnd={() => commit(draft)}
        onDoubleClick={() => commit({ ...draft, [key]: 0 })}
      />
      <span className="timecode">{Math.round(draft[key] * 100)}%</span>
    </label>
  );

  const pixels = (key: 'radius' | 'feather', label: string, max: number) => (
    <label className="crop-field">
      <span className="muted">{label}</span>
      <input
        type="range"
        min={0}
        max={max}
        step={1}
        value={Math.round(draft[key] ?? 0)}
        aria-label={`Crop ${label.toLowerCase()} pixels`}
        onChange={(e) => setDraft({ ...draft, [key]: Number(e.target.value) })}
        onMouseUp={() => commit(draft)}
        onTouchEnd={() => commit(draft)}
        onDoubleClick={() => commit({ ...draft, [key]: 0 })}
      />
      <span className="timecode">{Math.round(draft[key] ?? 0)}px</span>
    </label>
  );

  return (
    <span className="crop-controls">
      <button
        className={`ghost ${open || crop !== undefined ? 'toggled' : ''}`}
        aria-label="Crop controls"
        aria-pressed={open}
        title="Crop & rounded crop (edges %, radius/feather px)"
        onClick={() => setOpen(!open)}
      >
        <CropIcon size={14} />
        {crop !== undefined && <span className="crop-active-dot" />}
      </button>
      {open && (
        <span className="crop-popover" role="group" aria-label="Crop parameters">
          {edge('left', 'L')}
          {edge('top', 'T')}
          {edge('right', 'R')}
          {edge('bottom', 'B')}
          {pixels('radius', 'Radius', 400)}
          {pixels('feather', 'Feather', 100)}
          <button
            className="ghost"
            aria-label="Remove crop"
            title="Remove crop from this clip"
            disabled={crop === undefined}
            onClick={() => commit(EMPTY)}
          >
            <X size={13} />
          </button>
        </span>
      )}
    </span>
  );
}
