/**
 * Timeline-toolbar controls for crop & rounded crop (Doc 01 §4.8, the
 * podcast-clip look): edge crops as percentages, corner radius and edge
 * feather in output pixels, and the zoom-to-fill toggle. Crop REVEALS what is
 * behind it by default, the way Premiere's Crop does; "Zoom" scales the
 * cropped region back up to fill the frame instead.
 * Renders when a clip is selected (Timeline keeps
 * clip and transition selection mutually exclusive). Values commit on
 * change-end through the same applyOps plumbing as every other timeline
 * edit — a `set_clip_props` op with the full crop object, or `crop: null`
 * to remove it.
 */

import { useEffect, useState } from 'react';
import { Crop as CropIcon, X } from 'lucide-react';
import type { WireEditOp } from '../../shared/commands.ts';
import { useT, type StringKey } from '../i18n.ts';

export interface ClipCrop {
  left: number;
  top: number;
  right: number;
  bottom: number;
  radius: number;
  feather?: number;
  /** Zoom-to-fill: scale the cropped region back up to fill the frame. */
  zoom?: boolean;
}

export interface CropControlsProps {
  clipId: string;
  /** Current committed crop (undefined = clip has none yet). */
  crop: ClipCrop | undefined;
  onApply: (ops: WireEditOp[], description: string) => Promise<boolean>;
}

const EMPTY: ClipCrop = { left: 0, top: 0, right: 0, bottom: 0, radius: 0, feather: 0, zoom: false };

const isEmpty = (c: ClipCrop): boolean =>
  c.left === 0 &&
  c.top === 0 &&
  c.right === 0 &&
  c.bottom === 0 &&
  c.radius === 0 &&
  (c.feather ?? 0) === 0 &&
  c.zoom !== true;

/**
 * L/T/R/B stay Latin letters in every language: they are the edge abbreviations
 * every editor uses, and the screen-reader names beside them carry the words.
 */
const EDGE_ARIA: Record<'left' | 'top' | 'right' | 'bottom', StringKey> = {
  left: 'crop.aria.left',
  top: 'crop.aria.top',
  right: 'crop.aria.right',
  bottom: 'crop.aria.bottom',
};

export function CropControls({ clipId, crop, onApply }: CropControlsProps) {
  const t = useT();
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
          ...(next.zoom === true ? { zoom: true } : {}),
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
        aria-label={t(EDGE_ARIA[key])}
        onChange={(e) => setDraft({ ...draft, [key]: Number(e.target.value) / 100 })}
        onMouseUp={() => commit(draft)}
        onTouchEnd={() => commit(draft)}
        onDoubleClick={() => commit({ ...draft, [key]: 0 })}
      />
      <span className="timecode">{Math.round(draft[key] * 100)}%</span>
    </label>
  );

  const pixels = (key: 'radius' | 'feather', max: number) => (
    <label className="crop-field">
      <span className="muted">{t(key === 'radius' ? 'crop.radius' : 'crop.feather')}</span>
      <input
        type="range"
        min={0}
        max={max}
        step={1}
        value={Math.round(draft[key] ?? 0)}
        aria-label={t(key === 'radius' ? 'crop.aria.radius' : 'crop.aria.feather')}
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
        aria-label={t('crop.controls')}
        aria-pressed={open}
        title={t('crop.controls.title')}
        onClick={() => setOpen(!open)}
      >
        <CropIcon size={14} />
        {crop !== undefined && <span className="crop-active-dot" />}
      </button>
      {open && (
        <span className="crop-popover" role="group" aria-label={t('crop.params')}>
          {edge('left', 'L')}
          {edge('top', 'T')}
          {edge('right', 'R')}
          {edge('bottom', 'B')}
          {pixels('radius', 400)}
          {pixels('feather', 100)}
          <label
            className="crop-field"
            title={t('crop.zoom.title')}
          >
            <span className="muted">{t('crop.zoom')}</span>
            <input
              type="checkbox"
              aria-label={t('crop.zoom.aria')}
              checked={draft.zoom === true}
              onChange={(e) => commit({ ...draft, zoom: e.target.checked })}
            />
            <span className="timecode">
              {t(draft.zoom === true ? 'crop.zoom.fill' : 'crop.zoom.reveal')}
            </span>
          </label>
          <button
            className="ghost"
            aria-label={t('crop.remove')}
            title={t('crop.remove.title')}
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
