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
import './onboarding.css';

interface Capability {
  label: string;
  detail: string;
  ok: boolean;
}

/** The honest capability read-out Doc 04 §6 asks for. */
function summarize(caps: Capability[]): string {
  const gpu = caps.find((c) => c.label === 'GPU');
  const worker = caps.find((c) => c.label === 'AI worker');
  if (gpu?.ok === true) return 'Everything runs locally on this machine.';
  if (worker?.ok === true) {
    return 'Captions, clip detection and reframing run on the CPU here — slower, but they work. Enhancement and background removal will want a GPU or a cloud run.';
  }
  return 'Editing, colour and export work now. Install the Python worker to unlock captions and the AI tools.';
}

export function Onboarding({ onClose }: { onClose: () => void }) {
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
          detail: health.aiWorker
            ? 'Python modules found — captions and AI tools available'
            : 'not installed — run: python -m pip install -e ai-worker',
          ok: health.aiWorker,
        });
      } catch {
        found.push({ label: 'ffmpeg', detail: 'not reachable — rendering and export will fail', ok: false });
      }
      try {
        const doctor = await invoke('ai_doctor', {});
        const cuda = doctor.device.toLowerCase().includes('cuda');
        found.push({
          label: 'GPU',
          detail: cuda
            ? `${doctor.device} — model inference runs on the GPU`
            : `${doctor.device} — models will run on the CPU${doctor.advice.length > 0 ? `. ${doctor.advice[0]}` : ''}`,
          ok: cuda,
        });
      } catch {
        found.push({
          label: 'GPU',
          detail: 'could not be checked (the Python worker is not installed)',
          ok: false,
        });
      }
      if (!cancelled) setCaps(found);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const finish = (): void => {
    setLangMode(lang);
    markOnboarded();
    onClose();
  };

  return (
    <div className="onboarding-scrim" role="dialog" aria-modal="true" aria-label="Sangam setup">
      <div className="onboarding-card">
        <button className="ghost onboarding-close" aria-label="Skip setup" onClick={finish}>
          <X size={14} />
        </button>

        {screen === 0 && (
          <>
            <div className="onboarding-head">
              <Cpu size={16} />
              <h2>What this machine can do</h2>
            </div>
            <p className="muted">
              Checked just now — no promises, only what actually responded.
            </p>
            {caps === null ? (
              <p className="muted">Checking…</p>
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
                <p className="onboarding-verdict">{summarize(caps)}</p>
              </>
            )}
          </>
        )}

        {screen === 1 && (
          <>
            <div className="onboarding-head">
              <Languages size={16} />
              <h2>Caption language</h2>
            </div>
            <p className="muted">
              The default for new transcriptions. Every caption track can override it later.
            </p>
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
              <h2>Three things worth doing first</h2>
            </div>
            <ol className="onboarding-steps">
              <li>
                <strong>Drop footage into Media.</strong> Drag files anywhere in the panel, then
                double-click one to drop it on the timeline.
              </li>
              <li>
                <strong>Caption it.</strong> Open Captions, pick a clip and a style, and hit
                Generate — Hinglish comes out romanized with English left alone.
              </li>
              <li>
                <strong>Ask Claude for a teaser.</strong> The panel on the right of Edit can cut,
                caption and reframe, and it looks at the rendered frames to check its own work.
              </li>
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
              Back
            </button>
          )}
          {screen < 2 ? (
            <button className="primary" onClick={() => setScreen(screen + 1)}>
              Next
              <ChevronRight size={14} />
            </button>
          ) : (
            <button className="primary" onClick={finish}>
              Start editing
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
