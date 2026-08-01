/**
 * Settings popover in the topbar: the handful of choices that belong to the
 * person rather than the project. Deliberately small — anything that changes
 * the picture belongs on the timeline or in an effect, not in a preferences
 * dialog.
 *
 * The one exception is the Claude Desktop / MCP section, which is here because
 * it is a property of this machine rather than of the cut. It is also two
 * things rather than one, and the dialog says so plainly: Claude Desktop does
 * not connect to a server Sangam hosts — it SPAWNS the stdio server itself,
 * and that process talks to the loopback command API this app opens. So the
 * switch controls the port, and the setup dialog points Claude Desktop at it.
 * See apps/desktop/src/host/mcp-bridge.ts for the whole design and its threat
 * model.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  CircleAlert,
  Copy,
  FolderOpen,
  Globe,
  Keyboard,
  Plug,
  RotateCcw,
  Scaling,
  Sparkle,
  SquareChevronRight,
} from 'lucide-react';
import { UI_LANGUAGES, useT, type Translator, type UiLanguage } from '../i18n.ts';
import { invoke } from '../api.ts';
import { describeError } from '../hooks/errors.ts';
import type { CommandMap } from '../../shared/commands.ts';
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
import './onboarding.css';
import './mcp.css';

type McpStatus = CommandMap['get_mcp_status']['result'];
type McpClientConfig = CommandMap['get_mcp_client_config']['result'];

export function Settings({
  onClose,
  onShowSetup,
  onShowKeymap,
  onShowProjects,
}: {
  onClose: () => void;
  onShowSetup: () => void;
  onShowKeymap: () => void;
  /**
   * The way back to the project panel once a project IS open.
   *
   * Not a nicety: the app reopens the last project at boot, so without this
   * the first project a person makes would be the only one they could ever
   * reach. It sits here rather than in a File menu because Sangam has no menu
   * bar yet, and a control nobody can find is the same as no control.
   */
  onShowProjects: () => void;
}) {
  const [shortcuts, setShortcuts] = useState(() => getShortcutsEnabled());
  const [motion, setMotion] = useState(() => getReducedMotion());
  const [lang, setLang] = useState(() => getLangMode());
  const [scale, setScale] = useState(() => getUiScale());
  const [uiLang, setUiLang] = useState<UiLanguage>(() => getUiLanguage());
  const [mcpOpen, setMcpOpen] = useState(false);
  const t = useT();
  const scalable = uiScaleAvailable();
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    // While the setup dialog is open the popover must NOT close on an outside
    // click or Escape: the dialog is rendered outside `ref` (it is a fixed
    // scrim), so every click in it would otherwise unmount its own parent.
    if (mcpOpen) return;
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
  }, [onClose, mcpOpen]);

  return (
    <>
      {mcpOpen && <McpSetupDialog onClose={() => setMcpOpen(false)} />}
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

        <McpSwitch onOpenSetup={() => setMcpOpen(true)} />

        <button
          className="ghost settings-setup"
          onClick={() => {
            onShowProjects();
            onClose();
          }}
        >
          <FolderOpen size={13} />
          {t('settings.projects')}
        </button>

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
    </>
  );
}

/**
 * Read the switch's state from the HOST, never from the browser.
 *
 * The obvious shortcut — "if window.sangam exists we are in Electron, so show
 * the toggle" — would put the safety rule in two places at once. The host is
 * the one that knows whether closing the port would disconnect the app from
 * its own engine (it is the process serving both), it refuses the change
 * regardless of what any UI thinks, and it reports `canToggle` + `reason` so
 * the control can be greyed with the true explanation rather than silently.
 */
function useMcpStatus(): {
  status: McpStatus | null;
  error: string | null;
  busy: boolean;
  refresh: () => Promise<void>;
  setEnabled: (enabled: boolean) => Promise<void>;
} {
  const [status, setStatus] = useState<McpStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    try {
      setStatus(await invoke('get_mcp_status', {}));
      setError(null);
    } catch (err) {
      setError(describeError(err));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const setEnabled = useCallback(async (enabled: boolean) => {
    setBusy(true);
    try {
      setStatus(await invoke('set_mcp_enabled', { enabled }));
      setError(null);
    } catch (err) {
      setError(describeError(err));
      // The refusal may have come with the port in a state we did not predict;
      // re-read it rather than leaving a stale checkbox on screen.
      try {
        setStatus(await invoke('get_mcp_status', {}));
      } catch {
        /* keep the error we already have */
      }
    } finally {
      setBusy(false);
    }
  }, []);

  return { status, error, busy, refresh, setEnabled };
}

/** One line of truth about the port, in the user's language. */
function statusLine(t: Translator, status: McpStatus | null, error: string | null): string {
  if (error !== null) return error;
  if (status === null) return t('mcp.status.checking');
  if (!status.supported) return t('mcp.status.unsupported');
  if (status.listening) return t('mcp.status.on', { url: status.url ?? '' });
  if (status.portHeldByOther) return t('mcp.status.heldByOther', { port: status.port });
  return t('mcp.status.off');
}

function McpSwitch({ onOpenSetup }: { onOpenSetup: () => void }) {
  const t = useT();
  const { status, error, busy, setEnabled } = useMcpStatus();
  const on = status?.listening === true;
  const canToggle = status?.canToggle === true;

  return (
    <>
      <label className="settings-row">
        <Plug size={14} />
        <span>
          {t('settings.mcp')}
          <span className={`muted mcp-state ${on ? 'on' : ''}`}>
            <span className="mcp-dot" aria-hidden="true" />
            {statusLine(t, status, error)}
          </span>
        </span>
        <input
          type="checkbox"
          checked={on}
          disabled={!canToggle || busy}
          aria-label={t('settings.mcp')}
          onChange={(e) => void setEnabled(e.target.checked)}
        />
      </label>
      {/* Say WHY it is greyed. A disabled control with no reason is the thing
          this project keeps refusing to ship. */}
      {status !== null && !status.canToggle && status.reason !== undefined && (
        <p className="mcp-note">{status.reason}</p>
      )}
      <button className="ghost settings-setup" onClick={onOpenSetup}>
        <Plug size={13} />
        {t('settings.mcp.setup')}
      </button>
    </>
  );
}

/**
 * "Connect Claude Desktop": the switch, the address, the exact entry for THIS
 * install, and — when the client's config file is really there — a button that
 * merges it in.
 *
 * Everything shown here is measured by the host: the absolute launcher path,
 * the runtime that will run it, the real port, whether the file exists, how
 * many other MCP servers it already holds. Nothing is assumed, and where the
 * host cannot tell (is Claude Desktop installed?) the dialog says what it can
 * see — the config folder — rather than inventing an answer.
 */
function McpSetupDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const { status, error, busy, refresh, setEnabled } = useMcpStatus();
  const [config, setConfig] = useState<McpClientConfig | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);
  const [installing, setInstalling] = useState(false);
  const [outcome, setOutcome] = useState<{ ok: boolean; text: string } | null>(null);
  const [copied, setCopied] = useState(false);

  const loadConfig = useCallback(async () => {
    try {
      setConfig(await invoke('get_mcp_client_config', {}));
      setConfigError(null);
    } catch (err) {
      setConfigError(describeError(err));
    }
  }, []);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  useEffect(() => {
    const onEsc = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onEsc);
    return () => window.removeEventListener('keydown', onEsc);
  }, [onClose]);

  const copy = async (): Promise<void> => {
    if (config?.snippet == null) return;
    try {
      await navigator.clipboard?.writeText(config.snippet);
      setCopied(true);
    } catch {
      // Clipboard access can be refused; the <pre> is `user-select: all`, so
      // the text is still selectable by hand. Never claim a copy that failed.
      setCopied(false);
    }
  };

  const install = async (): Promise<void> => {
    if (config?.configPath == null) return;
    setInstalling(true);
    try {
      // confirmPath is the path THIS dialog showed. The host compares it with
      // the file it resolves and refuses a mismatch, so "we told the user
      // exactly which file" is checked rather than promised.
      const res = await invoke('install_mcp_client_config', { confirmPath: config.configPath });
      setOutcome({
        ok: true,
        text:
          (res.createdFile
            ? t('mcp.install.created', { path: res.path })
            : res.replacedExisting
              ? t('mcp.install.replaced', { path: res.path })
              : t('mcp.install.added', { path: res.path })) +
          ' ' +
          (res.backupPath !== null ? t('mcp.install.backup', { path: res.backupPath }) + ' ' : '') +
          (res.otherServersKept === 1
            ? t('mcp.install.keptOne') + ' '
            : res.otherServersKept > 1
              ? t('mcp.install.keptMany', { count: res.otherServersKept }) + ' '
              : '') +
          t('mcp.install.restart'),
      });
      await loadConfig();
    } catch (err) {
      setOutcome({ ok: false, text: describeError(err) });
    } finally {
      setInstalling(false);
    }
  };

  const on = status?.listening === true;

  return (
    <div className="onboarding-scrim" role="dialog" aria-modal="true" aria-label={t('mcp.title')}>
      <div className="onboarding-card mcp-card">
        <div className="onboarding-head">
          <Plug size={16} />
          <h2>{t('mcp.title')}</h2>
        </div>
        <p className="muted">{t('mcp.intro')}</p>

        {/* 1 — the port */}
        <div className="mcp-section-head">
          <h3>{t('mcp.step1')}</h3>
        </div>
        <label className="settings-row">
          <span>
            {t('mcp.switchLabel')}
            <span className={`muted mcp-state ${on ? 'on' : ''}`}>
              <span className="mcp-dot" aria-hidden="true" />
              {statusLine(t, status, error)}
            </span>
          </span>
          <input
            type="checkbox"
            checked={on}
            disabled={status?.canToggle !== true || busy}
            aria-label={t('mcp.switchLabel')}
            onChange={(e) => void setEnabled(e.target.checked).then(() => loadConfig())}
          />
        </label>
        {status !== null && !status.canToggle && status.reason !== undefined && (
          <p className="mcp-note">{status.reason}</p>
        )}

        {/* 2 — the client */}
        <div className="mcp-section-head">
          <h3>{t('mcp.step2')}</h3>
          {config?.snippet != null && (
            <button className="ghost" onClick={() => void copy()} aria-label={t('mcp.copy')}>
              {copied ? <Check size={13} /> : <Copy size={13} />}
              {copied ? t('mcp.copied') : t('mcp.copy')}
            </button>
          )}
        </div>

        {configError !== null && (
          <div className="mcp-result bad">
            <CircleAlert size={14} />
            <span>{configError}</span>
          </div>
        )}

        {config !== null && (
          <>
            <dl className="mcp-facts">
              <div className="mcp-fact">
                <dt>{t('mcp.fact.address')}</dt>
                <dd className="mono">{config.connectUrl}</dd>
              </div>
              <div className="mcp-fact">
                <dt>{t('mcp.fact.configFile')}</dt>
                <dd className="mono">{config.configPath ?? t('mcp.fact.noConfigPath')}</dd>
              </div>
              <div className="mcp-fact">
                <dt>{t('mcp.fact.state')}</dt>
                <dd>
                  {config.upToDate
                    ? t('mcp.fact.upToDate')
                    : config.alreadyConfigured
                      ? t('mcp.fact.needsUpdate')
                      : config.configFileExists
                        ? t('mcp.fact.notConfigured')
                        : config.configDirExists
                          ? t('mcp.fact.noFile')
                          : t('mcp.fact.noFolder')}
                </dd>
              </div>
              {config.launcher !== null && (
                <div className="mcp-fact">
                  <dt>{t('mcp.fact.server')}</dt>
                  <dd className="mono">{config.launcher.path}</dd>
                </div>
              )}
            </dl>

            {config.snippet != null && <pre className="mcp-code">{config.snippet}</pre>}

            {config.notes.length > 0 && (
              <ul className="mcp-notes">
                {config.notes.map((note) => (
                  <li key={note}>
                    <CircleAlert size={12} />
                    <span>{note}</span>
                  </li>
                ))}
              </ul>
            )}

            {outcome !== null && (
              <div className={`mcp-result ${outcome.ok ? 'ok' : 'bad'}`}>
                {outcome.ok ? <Check size={14} /> : <CircleAlert size={14} />}
                <span>{outcome.text}</span>
              </div>
            )}
          </>
        )}

        <div className="onboarding-actions">
          <button className="ghost" onClick={() => void refresh().then(() => loadConfig())}>
            <RotateCcw size={13} />
            {t('mcp.recheck')}
          </button>
          {/* Disabled once the file already holds this exact entry: there is
              nothing to write, and offering the click anyway would only leave
              another backup behind. It re-enables by itself if the entry ever
              stops matching (a different port, a moved install). */}
          <button
            className="primary"
            style={{ marginLeft: 'auto' }}
            disabled={config?.canInstall !== true || installing || config?.upToDate === true}
            title={
              config?.blockedReason ??
              (config?.upToDate === true
                ? t('mcp.install.upToDate')
                : t('mcp.install.title', { path: config?.configPath ?? '' }))
            }
            onClick={() => void install()}
          >
            {installing
              ? t('mcp.install.running')
              : config?.upToDate === true
                ? t('mcp.install.done')
                : t('mcp.install')}
          </button>
          <button onClick={onClose}>{t('mcp.close')}</button>
        </div>
      </div>
    </div>
  );
}
