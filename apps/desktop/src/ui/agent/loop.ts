/**
 * The agent loop: provider.complete ↔ tool execution until a text-final turn
 * or MAX_TOOL_CALLS tool calls.
 *
 * Approval modes (Doc 04 §4.2):
 *  - 'ask-first' (default): every MUTATING tool call is surfaced as a
 *    pending-approval item via callbacks and awaits resolve(approve|reject).
 *  - 'auto': executes freely; still auto-snapshots before every mutation.
 *  - 'read-only': mutating tools are refused outright and never reach the
 *    engine. This is the mode for "look at my edit and tell me what is
 *    wrong" — Claude keeps every read and vision tool, and the user does not
 *    have to sit over an approval prompt saying no. The refusal is returned
 *    to the model as a tool result so it adapts instead of retrying.
 *
 * Every executed get_frame dispatches the window CustomEvent
 * 'sangam:claude-viewed-frame' (the red "Claude is viewing this frame" chip)
 * and records a frame-check card via callbacks.
 */

import type {
  AgentProvider,
  ConversationMessage,
  ToolCallRequest,
  ToolDefinition,
  ToolResultEntry,
} from './provider.ts';
import type { AgentTool, AgentToolResult } from './tools.ts';

export type ApprovalMode = 'ask-first' | 'auto' | 'read-only';

export const MAX_TOOL_CALLS = 20;

export const CLAUDE_VIEWED_FRAME_EVENT = 'sangam:claude-viewed-frame';

export interface PendingApproval {
  toolName: string;
  /** Human-readable summary of the call's args. */
  summary: string;
  /** The model's preceding text for this turn (its plan), if any. */
  planText: string | null;
}

export interface FrameCheck {
  dataUrl: string;
  /** What was checked — the model's stated reason, or the args summary. */
  caption: string;
  atSeconds: number | null;
}

export interface RunCallbacks {
  onAssistantText?: (text: string) => void;
  /** Fired when a tool actually starts executing (after any approval). */
  onToolStart?: (call: ToolCallRequest, summary: string) => void;
  onToolEnd?: (call: ToolCallRequest, result: AgentToolResult, mutating: boolean) => void;
  onToolSkipped?: (call: ToolCallRequest, summary: string) => void;
  /**
   * Ask-first gate: resolve true to approve, false to skip. Without this
   * callback, ask-first rejects every mutation (fail safe).
   */
  requestApproval?: (pending: PendingApproval) => Promise<boolean>;
  onFrameCheck?: (check: FrameCheck) => void;
  onSnapshot?: (label: string) => void;
}

export interface RunOptions {
  tools: AgentTool[];
  approvalMode: ApprovalMode;
  /** Continued conversation (mutated in place); omit to start fresh. */
  conversation?: ConversationMessage[];
  system?: string;
  callbacks?: RunCallbacks;
}

export interface RunOutcome {
  finalText: string;
  toolCallsUsed: number;
  hitToolCallLimit: boolean;
  conversation: ConversationMessage[];
}

/** Concise system prompt; the project summary is provided by the caller. */
export function buildSystemPrompt(summaryJson: string | null, mode: ApprovalMode = 'ask-first'): string {
  return [
    "You are Claude, Sangam's co-editor. You edit the active video project through tools —",
    'the same validated command API the human editor uses.',
    'Inspect before editing: read the summary and look at frames before you cut.',
    'Verify visually after edits: call get_frame (say briefly what you are checking) or',
    'get_contact_sheet, and confirm the result matches your intent.',
    'All times are seconds (numbers) or exact {num, den} rationals in seconds.',
    'Mutations auto-snapshot and are reversible; keep apply_edits batches small, with a description.',
    // Telling the model up front costs one line and saves a whole turn of
    // attempted edits that the loop would refuse anyway.
    ...(mode === 'read-only'
      ? [
          'READ-ONLY MODE: every tool that would change the project is disabled. Read the',
          'timeline, look at frames, and describe what you would change — do not attempt edits.',
        ]
      : []),
    summaryJson !== null ? `Current project summary:\n${summaryJson}` : 'No project is open yet.',
  ].join('\n');
}

function dispatchClaudeViewedFrame(detail: {
  input: Record<string, unknown>;
  atSeconds: number | null;
}): void {
  const target = (globalThis as { window?: unknown }).window;
  if (!(target instanceof EventTarget)) return;
  target.dispatchEvent(new CustomEvent(CLAUDE_VIEWED_FRAME_EVENT, { detail }));
}

function toolResultText(text: string, call: ToolCallRequest, isError: boolean): ToolResultEntry {
  return {
    toolCallId: call.id,
    toolName: call.name,
    isError,
    content: [{ type: 'text', text }],
  };
}

const truncate = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

export async function run(
  provider: AgentProvider,
  userMessage: string,
  options: RunOptions,
): Promise<RunOutcome> {
  const { tools, approvalMode } = options;
  const callbacks = options.callbacks ?? {};
  const system = options.system ?? buildSystemPrompt(null);
  const messages = options.conversation ?? [];
  const definitions: ToolDefinition[] = tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  }));
  const snapshotTool = tools.find((tool) => tool.name === 'snapshot_project');

  messages.push({ role: 'user', text: userMessage });

  let toolCallsUsed = 0;
  let hitToolCallLimit = false;
  let finalText = '';

  for (;;) {
    const turn = await provider.complete({ system, messages, tools: definitions });
    messages.push({ role: 'assistant', turn });
    const turnText = turn.text?.trim() ?? '';
    if (turnText.length > 0) callbacks.onAssistantText?.(turnText);

    if (turn.toolCalls.length === 0) {
      finalText = turnText;
      break;
    }

    const results: ToolResultEntry[] = [];
    for (const call of turn.toolCalls) {
      if (toolCallsUsed >= MAX_TOOL_CALLS) {
        hitToolCallLimit = true;
        results.push(
          toolResultText(
            `Tool-call limit reached (${MAX_TOOL_CALLS} calls this run) — the call was not executed. ` +
              'Summarize what you did and stop.',
            call,
            true,
          ),
        );
        continue;
      }

      const tool = tools.find((t) => t.name === call.name);
      if (!tool) {
        toolCallsUsed++;
        results.push(toolResultText(`unknown tool "${call.name}"`, call, true));
        continue;
      }
      const summary = tool.summarize(call.input);

      if (tool.mutating && approvalMode === 'read-only') {
        toolCallsUsed++;
        callbacks.onToolSkipped?.(call, summary);
        results.push(
          toolResultText(
            `Read-only mode: ${call.name} would change the project, so it was not run. ` +
              'You can still read the timeline and look at frames. Describe what you would ' +
              'change instead of trying again.',
            call,
            false,
          ),
        );
        continue;
      }

      if (tool.mutating) {
        let approved = approvalMode === 'auto';
        if (!approved) {
          const pending: PendingApproval = {
            toolName: call.name,
            summary,
            planText: turnText.length > 0 ? turnText : null,
          };
          approved = callbacks.requestApproval
            ? await callbacks.requestApproval(pending)
            : false;
        }
        if (!approved) {
          toolCallsUsed++;
          callbacks.onToolSkipped?.(call, summary);
          results.push(
            toolResultText(
              `The user skipped this ${call.name} action — do not retry it; adjust the plan or wrap up.`,
              call,
              false,
            ),
          );
          continue;
        }
        // Auto-snapshot before every approved mutation (both modes).
        if (snapshotTool && call.name !== 'snapshot_project') {
          const label = truncate(`before Claude: ${summary}`, 96);
          try {
            await snapshotTool.run({ label });
            callbacks.onSnapshot?.(label);
          } catch {
            // A failed snapshot never blocks the edit; the host snapshots
            // apply_edits batches itself as a second belt.
          }
        }
      }

      toolCallsUsed++;
      callbacks.onToolStart?.(call, summary);
      let result: AgentToolResult;
      try {
        result = await tool.run(call.input);
      } catch (err) {
        result = {
          isError: true,
          content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
        };
      }
      callbacks.onToolEnd?.(call, result, tool.mutating);

      if (call.name === 'get_frame') {
        dispatchClaudeViewedFrame({
          input: call.input,
          atSeconds: result.frame?.atSeconds ?? null,
        });
        if (result.frame) {
          callbacks.onFrameCheck?.({
            dataUrl: result.frame.dataUrl,
            caption: turnText.length > 0 ? turnText : summary,
            atSeconds: result.frame.atSeconds,
          });
        }
      }

      results.push({
        toolCallId: call.id,
        toolName: call.name,
        isError: result.isError,
        content: result.content,
      });
    }

    messages.push({ role: 'tool_results', results });

    if (hitToolCallLimit) {
      finalText = turnText;
      break;
    }
  }

  return { finalText, toolCallsUsed, hitToolCallLimit, conversation: messages };
}
