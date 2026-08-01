/**
 * Settings popover in the topbar: the handful of choices that belong to the
 * person rather than the project. Deliberately small — anything that changes
 * the picture belongs on the timeline or in an effect, not in a preferences
 * dialog.
 */

import { useEffect, useRef, useState } from 'react';
import { Globe, Keyboard, RotateCcw, Scaling, Sparkle, SquareChevronRight } from 'lucide-react';
import { UI_LANGUAGES, useT, type UiLanguage } from '../i18n.ts';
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
  setUiLanguage,
  getUiLanguage,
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
  const [uiLang, setUiLang] = useState<UiLanguage>(() => getUiLanguage());
  const t = useT();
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
    <div className="settings-pop" ref={ref} role="dialog" aria-label={t('app.settings')}>
      <label className="settings-row">
        <Keyboard size={14} />
        <span>
          {t('settings.shortcuts')}
          <span className="muted">{t('settings.shortcuts.hint')}</span>
        </span>
        <input
          type="checkbox"
          checked={shortcuts}
          aria-label={t('settings.shortcuts')}
          onChange={(e) => {
            setShortcuts(e.target.checked);
            setShortcutsEnabled(e.target.checked);
          }}
        />
      </label>

      <label className="settings-row">
        <Sparkle size={14} />
        <span>
          {t('settings.reducedMotion')}
          <span className="muted">{t('settings.reducedMotion.hint')}</span>
        </span>
        <input
          type="checkbox"
          checked={motion}
          aria-label={t('settings.reducedMotion')}
          onChange={(e) => {
            setMotion(e.target.checked);
            setReducedMotion(e.target.checked);
          }}
        />
      </label>

      <div className="settings-row">
        <Scaling size={14} />
        <span>
          {t('settings.uiScale')}
          <span className="muted">
            {scalable ? t('settings.uiScale.hint') : t('settings.uiScale.browserHint')}
          </span>
        </span>
        <select
          aria-label={t('settings.uiScale')}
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
        <Globe size={14} />
        <span>
          {t('settings.language')}
          <span className="muted">{t('settings.language.hint')}</span>
        </span>
        <select
          aria-label={t('settings.language')}
          value={uiLang}
          onChange={(e) => {
            const next = e.target.value as UiLanguage;
            setUiLang(next);
            setUiLanguage(next);
          }}
        >
          {UI_LANGUAGES.map((l) => (
            <option key={l.id} value={l.id}>
              {l.label}
            </option>
          ))}
        </select>
      </div>

      <div className="settings-row">
        <span>
          {t('settings.captionLanguage')}
          <span className="muted">{t('settings.captionLanguage.hint')}</span>
        </span>
        <select
          aria-label={t('settings.captionLanguage')}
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
        {t('settings.keymapCard')}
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
        {t('settings.rerunSetup')}
      </button>
    </div>
  );
}
