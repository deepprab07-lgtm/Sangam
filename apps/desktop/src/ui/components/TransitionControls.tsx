/**
 * Timeline-toolbar controls for transitions (Doc 01 §4.7): either "Add
 * transition" (a clip is selected and its next neighbor on the same track
 * touches it exactly) or "Update"/"Remove" (a transition chip is selected).
 * Only one of the two ever renders — Timeline.tsx keeps clip and transition
 * selection mutually exclusive. Submits through the same applyOps plumbing
 * the rest of the timeline uses, so engine rejections (e.g.
 * transition.no_in_handle) surface verbatim in the toolbar status line.
 */

import { useEffect, useState } from 'react';
// Type-only: formats' runtime module chain pulls in id.ts's node:crypto
// import, which is not browser-bundlable — the UI must only take the type.
import type { TransitionKind } from '@sangam/formats';
import type { WireEditOp } from '../../shared/commands.ts';
import { useT } from '../i18n.ts';

/**
 * Human labels for the 20-kind catalog.
 *
 * NOT translated, in any catalogue: "Cross Dissolve" and "Dip to Black" are
 * parity vocabulary an Indian editor learned in English from English tutorials
 * (see the register note in i18n.ts), and a Devanagari calque for them would
 * be harder to read than the original. (formats/src/types.ts TRANSITION_KINDS).
 * `Record<TransitionKind, string>` makes this exhaustive at compile time, so
 * TRANSITION_KIND_LIST below is guaranteed to stay in sync with the catalog
 * without importing the (non-browser-safe) runtime constant.
 */
export const TRANSITION_KIND_LABELS: Record<TransitionKind, string> = {
  crossfade: 'Cross Dissolve',
  dip_black: 'Dip to Black',
  dip_white: 'Dip to White',
  wipe_left: 'Wipe Left',
  wipe_right: 'Wipe Right',
  wipe_up: 'Wipe Up',
  wipe_down: 'Wipe Down',
  slide_left: 'Slide Left',
  slide_right: 'Slide Right',
  slide_up: 'Slide Up',
  slide_down: 'Slide Down',
  smooth_left: 'Smooth Left',
  smooth_right: 'Smooth Right',
  circle_open: 'Circle Open',
  circle_close: 'Circle Close',
  radial: 'Radial',
  pixelize: 'Pixelize',
  zoom_in: 'Zoom In',
  dissolve: 'Dissolve',
  distance: 'Distance',
};

/** Declaration order above == TRANSITION_KINDS order (crossfade first/default). */
const TRANSITION_KIND_LIST = Object.keys(TRANSITION_KIND_LABELS) as TransitionKind[];

const DEFAULT_KIND: TransitionKind = 'crossfade';
const DEFAULT_DUR_SECONDS = 0.5;

export interface AdjacentClip {
  /** The outgoing clip; add_transition puts the transition on this cut. */
  fromClip: string;
}

export interface SelectedTransition {
  id: string;
  kind: TransitionKind;
  durSeconds: number;
}

export interface TransitionControlsProps {
  /** Set when a clip is selected and it touches a next clip on its track. */
  adjacent: AdjacentClip | null;
  /** Set when a transition chip is selected; pre-fills kind + duration. */
  selected: SelectedTransition | null;
  onApply: (ops: WireEditOp[], description: string) => Promise<boolean>;
  /** Called after a successful add. */
  onAdded: () => void;
  /** Called after a successful remove. */
  onRemoved: () => void;
}

export function TransitionControls({ adjacent, selected, onApply, onAdded, onRemoved }: TransitionControlsProps) {
  const t = useT();
  const [kind, setKind] = useState<TransitionKind>(selected?.kind ?? DEFAULT_KIND);
  const [dur, setDur] = useState<number>(selected?.durSeconds ?? DEFAULT_DUR_SECONDS);

  // Re-seed the fields whenever the target changes identity (a different
  // transition selected, or the add-mode duration/kind is reset for a fresh
  // adjacency) — never while the user is mid-edit on the same target.
  useEffect(() => {
    if (selected !== null) {
      setKind(selected.kind);
      setDur(selected.durSeconds);
    } else if (adjacent !== null) {
      setKind(DEFAULT_KIND);
      setDur(DEFAULT_DUR_SECONDS);
    }
  }, [selected?.id, adjacent?.fromClip]);

  if (selected === null && adjacent === null) return null;

  const kindSelect = (
    <select
      aria-label={t('transition.kind')}
      value={kind}
      onChange={(e) => setKind(e.target.value as TransitionKind)}
    >
      {TRANSITION_KIND_LIST.map((k) => (
        <option key={k} value={k}>
          {TRANSITION_KIND_LABELS[k]}
        </option>
      ))}
    </select>
  );

  const durInput = (
    <input
      aria-label={t('transition.duration')}
      type="number"
      min={0.1}
      step={0.1}
      value={dur}
      onChange={(e) => setDur(Number(e.target.value))}
    />
  );

  if (selected !== null) {
    return (
      <span className="tl-transition-controls">
        <span className="tl-sep" />
        {kindSelect}
        {durInput}
        <button
          aria-label={t('transition.update.aria')}
          onClick={() => {
            void onApply(
              [{ op: 'set_transition', transition: selected.id, kind, dur }],
              'update transition',
            ).then((ok) => {
              if (ok) onAdded();
            });
          }}
        >
          {t('transition.update')}
        </button>
        <button
          aria-label={t('transition.remove.aria')}
          onClick={() => {
            void onApply([{ op: 'remove_transition', transition: selected.id }], 'remove transition').then((ok) => {
              if (ok) onRemoved();
            });
          }}
        >
          {t('common.remove')}
        </button>
      </span>
    );
  }

  return (
    <span className="tl-transition-controls">
      <span className="tl-sep" />
      {kindSelect}
      {durInput}
      <button
        aria-label={t('transition.add')}
        onClick={() => {
          if (adjacent === null) return;
          void onApply(
            [{ op: 'add_transition', fromClip: adjacent.fromClip, kind, dur }],
            'add transition',
          ).then((ok) => {
            if (ok) onAdded();
          });
        }}
      >
        {t('transition.add')}
      </button>
    </span>
  );
}
