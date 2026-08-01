/**
 * First-run setup (Doc 04 §6): three screens, no more.
 *
 *   1. What this machine can actually do — probed, not promised. ffmpeg, the
 *      Python worker and the GPU are checked live and reported honestly:
 *      "everything runs locally" vs "captions run on CPU, enhancement needs
 *      cloud" are different sentences and the user deserves the true one.
 *   2. The language pair, defaulting to Hindi → Hinglish.
 *   3. The three things worth doing first.
 *
 * Nothing here is a gate: Skip closes it and marks setup done. It is shown
 * once (localStorage) and reachable again from the topbar.
 */

import { useEffect, useState } from 'react';
import { Check, ChevronRight, CircleAlert, Cpu, Languages, Sparkles, X } from 'lucide-react';
import { invoke } from '../api.ts';
import { LANG_PAIRS, getLangMode, markOnboarded, setLangMode } from '../prefs.ts';
import { tNow, useT, type StringKey } from '../i18n.ts';
import './onboarding.css';

interface Capability {
  label: string;
  detail: string;
  ok: boolean;
}

/** The honest capability read-out Doc 04 §6 asks for. */
function verdictKey(caps: Capability[]): StringKey {
  const gpu = caps.find((c) => c.label === 'GPU');
  const worker = caps.find((c) => c.label === 'AI worker');
  if (gpu?.ok === true) return 'setup.verdict.local';
  return worker?.ok === true ? 'setup.verdict.cpu' : 'setup.verdict.noWorker';
}

export function Onboarding({ onClose }: { onClose: () => void }) {
  const t = useT();
  const [screen, setScreen] = useState(0);
  const [caps, setCaps] = useState<Capability[] | null>(null);
  const [lang, setLang] = useState(() => getLangMode());

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const found: Capability[] = [];
      try {
        const health = await invoke('check_health', {});
        found.push({
          label: 'ffmpeg',
          detail: health.ffmpeg.split('\n')[0] ?? health.ffmpeg,
          ok: true,
        });
        found.push({
          label: 'AI worker',
          // The PATH is in the failure line on purpose: "not installed" alone
          // sent someone hunting a pip command when the real answer was that
          // the app was looking inside its own asar.
          detail: health.aiWorker
            ? tNow('setup.cap.worker.ok')
            : tNow('setup.cap.worker.missing', { path: health.aiWorkerPath }),
          ok: health.aiWorker,
        });
      } catch {
        found.push({ label: 'ffmpeg', detail: tNow('setup.cap.ffmpeg.missing'), ok: false });
      }
      try {
        const doctor = await invoke('ai_doctor', {});
        const cuda = doctor.device.toLowerCase().includes('cuda');
        found.push({
          label: 'GPU',
          detail: cuda
            ? tNow('setup.cap.gpu.cuda', { device: doctor.device })
            : doctor.advice.length > 0
              ? tNow('setup.cap.gpu.cpuAdvice', { device: doctor.device, advice: doctor.advice[0] ?? '' })
              : tNow('setup.cap.gpu.cpu', { device: doctor.device }),
          ok: cuda,
        });
      } catch {
        found.push({
          label: 'GPU',
          detail: tNow('setup.cap.gpu.unknown'),
          ok: false,
        });
      }
      if (!cancelled) setCaps(found);
    })();
    return () => {
      cancelled = true;
    };
    // Deps stay EMPTY: useT() hands back a new closure every render, so
    // listing it here would re-run a probe that calls setCaps — an infinite
    // loop. The capability line is a snapshot of what answered at check time.
  }, []);

  const finish = (): void => {
    setLangMode(lang);
    markOnboarded();
    onClose();
  };

  return (
    <div className="onboarding-scrim" role="dialog" aria-modal="true" aria-label={t('setup.title')}>
      <div className="onboarding-card">
        <button className="ghost onboarding-close" aria-label={t('setup.skip')} onClick={finish}>
          <X size={14} />
        </button>

        {screen === 0 && (
          <>
            <div className="onboarding-head">
              <Cpu size={16} />
              <h2>{t('setup.capability.title')}</h2>
            </div>
            <p className="muted">{t('setup.capability.subtitle')}</p>
            {caps === null ? (
              <p className="muted">{t('setup.capability.checking')}</p>
            ) : (
              <>
                <ul className="onboarding-caps">
                  {caps.map((c) => (
                    <li key={c.label} className={c.ok ? 'ok' : 'warn'}>
                      {c.ok ? <Check size={14} /> : <CircleAlert size={14} />}
                      <span>
                        <strong>{c.label}</strong>
                        <span className="muted">{c.detail}</span>
                      </span>
                    </li>
                  ))}
                </ul>
                <p className="onboarding-verdict">{t(verdictKey(caps))}</p>
              </>
            )}
          </>
        )}

        {screen === 1 && (
          <>
            <div className="onboarding-head">
              <Languages size={16} />
              <h2>{t('setup.language.title')}</h2>
            </div>
            <p className="muted">{t('setup.language.subtitle')}</p>
            <div className="onboarding-langs">
              {LANG_PAIRS.map((p) => (
                <button
                  key={p.id}
                  className={`onboarding-lang ${lang === p.id ? 'active' : ''}`}
                  aria-pressed={lang === p.id}
                  onClick={() => setLang(p.id)}
                >
                  <strong>{p.label}</strong>
                  <span className="muted">{p.hint}</span>
                </button>
              ))}
            </div>
          </>
        )}

        {screen === 2 && (
          <>
            <div className="onboarding-head">
              <Sparkles size={16} />
              <h2>{t('setup.next.title')}</h2>
            </div>
            <ol className="onboarding-steps">
              {(['import', 'caption', 'claude'] as const).map((step) => (
                <li key={step}>
                  <strong>{t(`setup.step.${step}.title` as StringKey)}</strong>{' '}
                  {t(`setup.step.${step}.body` as StringKey)}
                </li>
              ))}
            </ol>
          </>
        )}

        <div className="onboarding-actions">
          <span className="onboarding-dots" aria-hidden="true">
            {[0, 1, 2].map((i) => (
              <span key={i} className={i === screen ? 'active' : ''} />
            ))}
          </span>
          {screen > 0 && (
            <button className="ghost" onClick={() => setScreen(screen - 1)}>
              {t('setup.back')}
            </button>
          )}
          {screen < 2 ? (
            <button className="primary" onClick={() => setScreen(screen + 1)}>
              {t('setup.next')}
              <ChevronRight size={14} />
            </button>
          ) : (
            <button className="primary" onClick={finish}>
              {t('setup.start')}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
