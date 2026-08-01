/**
 * Settings popover in the topbar: the handful of choices that belong to the
 * person rather than the project. Deliberately small — anything that changes
 * the picture belongs on the timeline or in an effect, not in a preferences
 * dialog.
 */

import { useEffect, useRef, useState } from 'react';
import { Keyboard, RotateCcw, Scaling, Sparkle, SquareChevronRight } from 'lucide-react';
import {
  LANG_PAIRS,
  UI_SCALES,
  getLangMode,
  getReducedMotion,
  getShortcutsEnabled,
  getUiScale,
  resetOnboarding,
  setLangMode,
  setReducedMotion,
  setShortcutsEnabled,
  setUiScale,
  uiScaleAvailable,
} from '../prefs.ts';

export function Settings({
  onClose,
  onShowSetup,
  onShowKeymap,
}: {
  onClose: () => void;
  onShowSetup: () => void;
  onShowKeymap: () => void;
}) {
  const [shortcuts, setShortcuts] = useState(() => getShortcutsEnabled());
  const [motion, setMotion] = useState(() => getReducedMotion());
  const [lang, setLang] = useState(() => getLangMode());
  const [scale, setScale] = useState(() => getUiScale());
  const scalable = uiScaleAvailable();
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onDown = (e: MouseEvent): void => {
      if (ref.current !== null && !ref.current.contains(e.target as Node)) onClose();
    };
    const onEsc = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onEsc);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onEsc);
    };
  }, [onClose]);

  return (
    <div className="settings-pop" ref={ref} role="dialog" aria-label="Settings">
      <label className="settings-row">
        <Keyboard size={14} />
        <span>
          Editor keyboard shortcuts
          <span className="muted">JKL, I/O, C/V, razor, zoom (Doc 04 §5)</span>
        </span>
        <input
          type="checkbox"
          checked={shortcuts}
          aria-label="Editor keyboard shortcuts"
          onChange={(e) => {
            setShortcuts(e.target.checked);
            setShortcutsEnabled(e.target.checked);
          }}
        />
      </label>

      <label className="settings-row">
        <Sparkle size={14} />
        <span>
          Reduced motion
          <span className="muted">Stops every UI animation except the playhead</span>
        </span>
        <input
          type="checkbox"
          checked={motion}
          aria-label="Reduced motion"
          onChange={(e) => {
            setMotion(e.target.checked);
            setReducedMotion(e.target.checked);
          }}
        />
      </label>

      <div className="settings-row">
        <Scaling size={14} />
        <span>
          UI scale
          <span className="muted">
            {scalable
              ? 'Scales the whole window'
              : 'Desktop app only — in a browser, use its own zoom (Ctrl and +/-)'}
          </span>
        </span>
        <select
          aria-label="UI scale"
          value={scale}
          disabled={!scalable}
          onChange={(e) => {
            const next = Number(e.target.value);
            setScale(next);
            setUiScale(next);
          }}
        >
          {UI_SCALES.map((s) => (
            <option key={s} value={s}>
              {s}%
            </option>
          ))}
        </select>
      </div>

      <div className="settings-row">
        <span>
          Caption language
          <span className="muted">Default for new transcriptions</span>
        </span>
        <select
          aria-label="Default caption language"
          value={lang}
          onChange={(e) => {
            setLang(e.target.value);
            setLangMode(e.target.value);
          }}
        >
          {LANG_PAIRS.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </select>
      </div>

      <button
        className="ghost settings-setup"
        onClick={() => {
          onShowKeymap();
          onClose();
        }}
      >
        <SquareChevronRight size={13} />
        Keyboard shortcut card
      </button>

      <button
        className="ghost settings-setup"
        onClick={() => {
          resetOnboarding();
          onShowSetup();
          onClose();
        }}
      >
        <RotateCcw size={13} />
        Run the setup check again
      </button>
    </div>
  );
}
