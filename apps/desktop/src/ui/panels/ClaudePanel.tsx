/**
 * The built-in Claude panel (Doc 04 §4): idle → working → needs-approval,
 * activity feed with per-tool rows, frame-check cards (the trust builder),
 * inline settings (BYO key / model / approval mode / demo), and the collapsed
 * 48px rail. Cmd/Ctrl+J focuses the send box.
 *
 * Claude drives the SAME command API as the UI; after every run (and every
 * mutating tool) the timeline summary is refreshed.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import {
  Camera,
  Captions,
  Check,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Clapperboard,
  Download,
  Eye,
  History,
  LayoutGrid,
  ListTree,
  Loader2,
  Mic,
  Paintbrush,
  Scissors,
  Send,
  Settings,
  Sparkles,
  Undo2,
  type LucideIcon,
} from 'lucide-react';
import { useProject } from '../store.tsx';
import {
  ANTHROPIC_KEY_STORAGE,
  ANTHROPIC_MODEL_STORAGE,
  ANTHROPIC_MODELS,
  AnthropicProvider,
  DEFAULT_ANTHROPIC_MODEL,
  MockProvider,
  type AgentProvider,
  type ConversationMessage,
} from '../agent/provider.ts';
import { buildSystemPrompt, run, type ApprovalMode, type PendingApproval } from '../agent/loop.ts';
import { useShortcutsEnabled } from '../keyboardShortcuts.ts';
import { createAgentTools } from '../agent/tools.ts';
import { useT } from '../i18n.ts';
import './claude.css';

const APPROVAL_STORAGE = 'sangam.claude_approval';
const DEMO_STORAGE = 'sangam.claude_demo';

const TOOL_ICONS: Record<string, LucideIcon> = {
  get_summary: ListTree,
  apply_edits: Scissors,
  get_frame: Eye,
  get_contact_sheet: LayoutGrid,
  transcribe: Mic,
  add_captions: Captions,
  set_caption_style: Paintbrush,
  render_preview: Clapperboard,
  start_export: Download,
  get_job_status: History,
  undo: Undo2,
  snapshot_project: Camera,
};

type FeedItem =
  | { kind: 'user'; key: string; text: string }
  | { kind: 'assistant'; key: string; text: string }
  | {
      kind: 'tool';
      key: string;
      name: string;
      summary: string;
      status: 'running' | 'ok' | 'error';
      errorText?: string;
    }
  | { kind: 'skipped'; key: string; name: string; summary: string }
  | { kind: 'frame-check'; key: string; dataUrl: string; caption: string; atSeconds: number | null }
  | { kind: 'error'; key: string; text: string };

interface ApprovalState extends PendingApproval {
  resolve: (approved: boolean) => void;
}

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Storage unavailable — settings just don't persist.
  }
}

export function ClaudePanel({
  collapsed,
  onToggleCollapsed,
}: {
  collapsed: boolean;
  onToggleCollapsed: () => void;
}) {
  const { summary, refresh } = useProject();
  const shortcutsEnabled = useShortcutsEnabled();
  const t = useT();

  const [apiKey, setApiKey] = useState<string>(() => readStorage(ANTHROPIC_KEY_STORAGE) ?? '');
  const [model, setModel] = useState<string>(
    () => readStorage(ANTHROPIC_MODEL_STORAGE) ?? DEFAULT_ANTHROPIC_MODEL,
  );
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>(() =>
    (() => {
      const stored = readStorage(APPROVAL_STORAGE);
      return stored === 'auto' || stored === 'read-only' ? stored : 'ask-first';
    })(),
  );
  // Zero-key demo mode: default ON when no key has ever been set.
  const [demoMode, setDemoMode] = useState<boolean>(() => {
    const stored = readStorage(DEMO_STORAGE);
    if (stored !== null) return stored === '1';
    return (readStorage(ANTHROPIC_KEY_STORAGE) ?? '') === '';
  });

  const [showSettings, setShowSettings] = useState(false);
  const [feed, setFeed] = useState<FeedItem[]>([]);
  const [input, setInput] = useState('');
  const [working, setWorking] = useState(false);
  const [pending, setPending] = useState<ApprovalState | null>(null);
  const [lightbox, setLightbox] = useState<{ src: string; caption: string } | null>(null);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const feedRef = useRef<HTMLDivElement | null>(null);
  const conversationRef = useRef<ConversationMessage[]>([]);
  /** call.id → feed key (mock call ids repeat across runs; feed keys never do). */
  const toolKeys = useRef(new Map<string, string>());
  const keyCounter = useRef(0);
  const tools = useMemo(() => createAgentTools(), []);

  const nextKey = useCallback((prefix: string): string => {
    keyCounter.current += 1;
    return `${prefix}_${keyCounter.current}`;
  }, []);

  const append = useCallback((item: FeedItem) => {
    setFeed((f) => [...f, item]);
  }, []);

  // Cmd/Ctrl+J focuses the send box (Doc 04 keyboard map), expanding first.
  useEffect(() => {
    if (!shortcutsEnabled) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && (e.key === 'j' || e.key === 'J')) {
        e.preventDefault();
        if (collapsed) onToggleCollapsed();
        window.setTimeout(() => inputRef.current?.focus(), 0);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [collapsed, onToggleCollapsed, shortcutsEnabled]);

  // Keep the feed scrolled to the latest entry.
  useEffect(() => {
    const el = feedRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [feed, pending]);

  const persistKey = (value: string) => {
    setApiKey(value);
    writeStorage(ANTHROPIC_KEY_STORAGE, value);
  };
  const persistModel = (value: string) => {
    setModel(value);
    writeStorage(ANTHROPIC_MODEL_STORAGE, value);
  };
  const persistApproval = (value: ApprovalMode) => {
    setApprovalMode(value);
    writeStorage(APPROVAL_STORAGE, value);
  };
  const persistDemo = (value: boolean) => {
    setDemoMode(value);
    writeStorage(DEMO_STORAGE, value ? '1' : '0');
  };

  const send = useCallback(
    async (raw: string) => {
      const text = raw.trim();
      if (text.length === 0 || working) return;

      let provider: AgentProvider;
      if (demoMode) {
        provider = new MockProvider();
      } else if (apiKey.trim().length > 0) {
        provider = new AnthropicProvider({ apiKey: apiKey.trim(), model });
      } else {
        append({
          kind: 'error',
          key: nextKey('err'),
          text: 'No API key set — add one in settings (gear), or turn on Demo mode.',
        });
        setShowSettings(true);
        return;
      }

      setInput('');
      append({ kind: 'user', key: nextKey('user'), text });
      setWorking(true);
      try {
        await run(provider, text, {
          tools,
          approvalMode,
          conversation: conversationRef.current,
          system: buildSystemPrompt(summary !== null ? JSON.stringify(summary) : null, approvalMode),
          callbacks: {
            onAssistantText: (text) => append({ kind: 'assistant', key: nextKey('a'), text }),
            onToolStart: (call, callSummary) => {
              const key = nextKey('tool');
              toolKeys.current.set(call.id, key);
              setFeed((f) => [
                ...f,
                { kind: 'tool', key, name: call.name, summary: callSummary, status: 'running' },
              ]);
            },
            onToolEnd: (call, result, mutating) => {
              const key = toolKeys.current.get(call.id);
              toolKeys.current.delete(call.id);
              const firstText = result.content.find(
                (b): b is { type: 'text'; text: string } => b.type === 'text',
              );
              setFeed((f) =>
                f.map((item) =>
                  item.kind === 'tool' && item.key === key
                    ? {
                        ...item,
                        status: result.isError ? ('error' as const) : ('ok' as const),
                        ...(result.isError && firstText ? { errorText: firstText.text } : {}),
                      }
                    : item,
                ),
              );
              // The timeline re-fetches after every Claude mutation, not just
              // at the end of the run.
              if (mutating && !result.isError) void refresh();
            },
            onToolSkipped: (call, callSummary) =>
              append({ kind: 'skipped', key: nextKey('skip'), name: call.name, summary: callSummary }),
            requestApproval: (p) =>
              new Promise<boolean>((resolve) => {
                setPending({
                  ...p,
                  resolve: (approved) => {
                    setPending(null);
                    resolve(approved);
                  },
                });
              }),
            onFrameCheck: (check) =>
              append({
                kind: 'frame-check',
                key: nextKey('frame'),
                dataUrl: check.dataUrl,
                caption: check.caption,
                atSeconds: check.atSeconds,
              }),
          },
        });
      } catch (err) {
        append({
          kind: 'error',
          key: nextKey('err'),
          text: err instanceof Error ? err.message : String(err),
        });
      } finally {
        setPending(null);
        setWorking(false);
        void refresh();
      }
    },
    [working, demoMode, apiKey, model, approvalMode, tools, summary, append, nextKey, refresh],
  );

  const suggestions = useMemo(() => {
    const out: string[] = [];
    const hasClips = summary?.tracks.some((t) => t.clipCount > 0) ?? false;
    const hasCaptions = (summary?.captionTracks.length ?? 0) > 0;
    if (hasClips) out.push('Tighten the intro');
    if (hasCaptions) out.push('Restyle captions');
    if (!hasCaptions && (summary?.mediaCount ?? 0) > 0) out.push('Add Hinglish captions');
    if (out.length === 0) out.push('Add captions to a demo clip');
    return out;
  }, [summary]);

  const onInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      void send(input);
    }
  };

  if (collapsed) {
    return (
      <div className="claude-rail">
        <span className="presence-dot" title="Claude" />
        <button className="ghost" aria-label={t('claude.expand')} onClick={onToggleCollapsed}>
          <ChevronLeft size={14} />
        </button>
      </div>
    );
  }

  return (
    <>
      <div className="panel-header">
        <span className="presence-dot" />
        Claude
        {working && <span className="muted claude-working-note">working…</span>}
        <div className="claude-header-actions">
          <button
            className="ghost"
            aria-label={t('claude.settings')}
            onClick={() => setShowSettings((s) => !s)}
          >
            <Settings size={13} />
          </button>
          <button className="ghost" aria-label={t('claude.collapse')} onClick={onToggleCollapsed}>
            <ChevronRight size={13} />
          </button>
        </div>
      </div>

      <div className="claude-body">
        {showSettings && (
          <div className="claude-settings">
            <label>
              Anthropic API key (stored locally)
              <input
                type="password"
                value={apiKey}
                placeholder="sk-ant-…"
                onChange={(e) => persistKey(e.target.value)}
              />
            </label>
            <label>
              Model
              <select value={model} onChange={(e) => persistModel(e.target.value)}>
                {ANTHROPIC_MODELS.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t('claude.approvalMode')}
              <select
                value={approvalMode}
                onChange={(e) => {
                  const v = e.target.value;
                  persistApproval(v === 'auto' || v === 'read-only' ? v : 'ask-first');
                }}
              >
                <option value="ask-first">{t('claude.approval.askFirst')}</option>
                <option value="auto">{t('claude.approval.auto')}</option>
                <option value="read-only">{t('claude.approval.readOnly')}</option>
              </select>
            </label>
            <label className="settings-check">
              <input
                type="checkbox"
                checked={demoMode}
                onChange={(e) => persistDemo(e.target.checked)}
              />
              Demo mode (no key needed — scripted captions pass)
            </label>
          </div>
        )}

        <div className="claude-feed" ref={feedRef}>
          {feed.length === 0 && (
            <div className="empty-state">
              <span>Ask Claude to edit, fix, or explain…</span>
              <div className="claude-suggestions">
                {suggestions.map((s) => (
                  <button key={s} onClick={() => void send(s)}>
                    <Sparkles size={13} />
                    {s}
                  </button>
                ))}
              </div>
            </div>
          )}
          {feed.map((item) => {
            switch (item.kind) {
              case 'user':
                return (
                  <div key={item.key} className="claude-msg-user">
                    {item.text}
                  </div>
                );
              case 'assistant':
                return (
                  <div key={item.key} className="claude-msg-assistant">
                    {item.text}
                  </div>
                );
              case 'tool': {
                const Icon = TOOL_ICONS[item.name] ?? Sparkles;
                return (
                  <div
                    key={item.key}
                    className={`claude-tool-row ${item.status === 'error' ? 'error' : ''}`}
                  >
                    <Icon size={13} />
                    <span>
                      <span className="tool-name">{item.name}</span> · {item.summary}
                      {item.status === 'error' && item.errorText !== undefined && (
                        <>
                          <br />
                          {item.errorText}
                        </>
                      )}
                    </span>
                    <span className="claude-tool-status">
                      {item.status === 'running' && <Loader2 size={12} className="claude-spin" />}
                      {item.status === 'ok' && <Check size={13} className="ok" />}
                      {item.status === 'error' && <CircleAlert size={13} />}
                    </span>
                  </div>
                );
              }
              case 'skipped':
                return (
                  <div key={item.key} className="claude-skip-row">
                    skipped: {item.name} · {item.summary}
                  </div>
                );
              case 'frame-check':
                return (
                  <figure
                    key={item.key}
                    className="claude-frame-check"
                    onClick={() => setLightbox({ src: item.dataUrl, caption: item.caption })}
                  >
                    <img src={item.dataUrl} alt={`Frame Claude checked: ${item.caption}`} />
                    <figcaption>
                      <Eye size={11} />
                      <span>{item.caption}</span>
                      {item.atSeconds !== null && (
                        <span className="timecode">{item.atSeconds.toFixed(2)}s</span>
                      )}
                    </figcaption>
                  </figure>
                );
              case 'error':
                return (
                  <div key={item.key} className="claude-error-row">
                    <CircleAlert size={14} />
                    <span>{item.text}</span>
                  </div>
                );
            }
          })}
        </div>

        {pending && (
          <div className="claude-approval">
            <span className="approval-title">
              <span className="presence-dot" />
              Claude wants to {pending.toolName}
            </span>
            <span className="approval-summary">{pending.summary}</span>
            {pending.planText !== null && <span className="approval-plan">{pending.planText}</span>}
            <div className="approval-actions">
              <button className="primary" onClick={() => pending.resolve(true)}>
                <Check size={13} />
                Approve
              </button>
              <button onClick={() => pending.resolve(false)}>Skip</button>
            </div>
          </div>
        )}

        <div className="claude-send">
          <input
            ref={inputRef}
            value={input}
            placeholder="Ask Claude to edit, fix, or explain…  (Cmd/Ctrl+J)"
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={onInputKeyDown}
            disabled={working}
          />
          <button
            className="primary"
            aria-label={t('claude.send')}
            onClick={() => void send(input)}
            disabled={working || input.trim().length === 0}
          >
            <Send size={13} />
          </button>
        </div>
      </div>

      {lightbox && (
        <div className="claude-lightbox" onClick={() => setLightbox(null)}>
          <img src={lightbox.src} alt="Frame check, enlarged" />
          <span className="lightbox-caption">{lightbox.caption}</span>
        </div>
      )}
    </>
  );
}
