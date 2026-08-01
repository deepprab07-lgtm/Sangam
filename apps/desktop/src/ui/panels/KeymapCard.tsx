/**
 * The keyboard card (Doc 04 §5: "every mouse action has a shortcut; the
 * keymap ships printed on one card").
 *
 * It is generated from the same list the Settings toggle governs, and it
 * says plainly when the keymap is switched off — a reference card that lists
 * shortcuts which do nothing is worse than no card.
 */

import { KEYMAP, type KeymapGroup } from '../keymap.ts';
import { useT } from '../i18n.ts';
import './onboarding.css';

export function KeymapCard({ enabled, onClose }: { enabled: boolean; onClose: () => void }) {
  const t = useT();
  return (
    <div className="onboarding-scrim" role="dialog" aria-modal="true" aria-label={t('keymap.dialog')}>
      <div className="onboarding-card keymap-card">
        <div className="onboarding-head">
          <h2>{t('keymap.title')}</h2>
        </div>
        {!enabled && <p className="keymap-off">{t('keymap.disabled')}</p>}
        <div className="keymap-groups">
          {KEYMAP.map((group: KeymapGroup) => (
            <div key={group.titleKey} className="keymap-group">
              <h3>{t(group.titleKey)}</h3>
              <dl>
                {group.keys.map(([combo, what]) => (
                  <div key={combo} className="keymap-row">
                    <dt>
                      <kbd>{combo}</kbd>
                    </dt>
                    <dd>{what}</dd>
                  </div>
                ))}
              </dl>
            </div>
          ))}
        </div>
        <div className="onboarding-actions">
          <button className="primary" style={{ marginLeft: 'auto' }} onClick={onClose}>
            {t('keymap.close')}
          </button>
        </div>
      </div>
    </div>
  );
}
