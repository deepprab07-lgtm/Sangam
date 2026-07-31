// @vitest-environment node
/**
 * Agent-loop unit tests: MockProvider + a fake tool executor. No engine, no
 * network — the loop's approval gating, auto-snapshots, frame-check event,
 * and the 20-call cap are what's under test.
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  MockProvider,
  defaultMockRules,
  type AssistantTurn,
  type ConversationMessage,
  type MockRule,
} from '../src/ui/agent/provider.ts';
import {
  CLAUDE_VIEWED_FRAME_EVENT,
  MAX_TOOL_CALLS,
  buildSystemPrompt,
  run,
  type PendingApproval,
} from '../src/ui/agent/loop.ts';
import type { AgentTool, AgentToolResult } from '../src/ui/agent/tools.ts';

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function fakeTool(
  name: string,
  log: string[],
  options: {
    mutating?: boolean;
    result?: (input: Record<string, unknown>) => AgentToolResult;
  } = {},
): AgentTool {
  return {
    name,
    description: `fake ${name}`,
    inputSchema: { type: 'object', properties: {}, additionalProperties: true },
    mutating: options.mutating ?? false,
    summarize: (input) => `${name}(${JSON.stringify(input)})`,
    run: (input) => {
      log.push(name);
      return Promise.resolve(
        options.result?.(input) ?? {
          isError: false,
          content: [{ type: 'text', text: `${name} ok` }],
        },
      );
    },
  };
}

function scriptedProvider(turns: AssistantTurn[]): MockProvider {
  const rule: MockRule = { matches: () => true, turns };
  return new MockProvider([rule]);
}

async function until(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('timeout waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function toolResultTexts(conversation: ConversationMessage[]): string[] {
  const out: string[] = [];
  for (const message of conversation) {
    if (message.role !== 'tool_results') continue;
    for (const result of message.results) {
      for (const block of result.content) {
        if (block.type === 'text') out.push(block.text);
      }
    }
  }
  return out;
}

const globalWithWindow = globalThis as { window?: unknown };

afterEach(() => {
  delete globalWithWindow.window;
});

/* ------------------------------------------------------------------ */
/* Approval gating (ask-first)                                         */
/* ------------------------------------------------------------------ */

describe('ask-first approval mode', () => {
  const editTurns: AssistantTurn[] = [
    {
      text: 'Plan: trim the first clip.',
      toolCalls: [
        { id: 'call_edit', name: 'apply_edits', input: { ops: [{ op: 'trim_clip' }] } },
      ],
    },
    { text: 'Done.', toolCalls: [] },
  ];

  it('queues the mutation for approval and only executes after approve', async () => {
    const log: string[] = [];
    const tools = [fakeTool('apply_edits', log, { mutating: true }), fakeTool('snapshot_project', log)];
    const approvals: PendingApproval[] = [];
    let resolveApproval: ((approved: boolean) => void) | null = null;

    const outcomePromise = run(scriptedProvider(editTurns), 'trim the intro', {
      tools,
      approvalMode: 'ask-first',
      callbacks: {
        requestApproval: (pending) => {
          approvals.push(pending);
          return new Promise<boolean>((resolve) => {
            resolveApproval = resolve;
          });
        },
      },
    });

    await until(() => approvals.length === 1);
    // Surfaced, but NOT executed while the approval is pending.
    expect(log).toEqual([]);
    expect(approvals[0]?.toolName).toBe('apply_edits');
    expect(approvals[0]?.summary).toContain('apply_edits');
    expect(approvals[0]?.planText).toBe('Plan: trim the first clip.');

    resolveApproval!(true);
    const outcome = await outcomePromise;

    // Auto-snapshot BEFORE the approved mutation, then the mutation itself.
    expect(log).toEqual(['snapshot_project', 'apply_edits']);
    expect(outcome.finalText).toBe('Done.');
    expect(outcome.toolCallsUsed).toBe(1);
  });

  it('reject skips the tool and informs the model turn', async () => {
    const log: string[] = [];
    const tools = [fakeTool('apply_edits', log, { mutating: true }), fakeTool('snapshot_project', log)];
    const skipped: string[] = [];

    const outcome = await run(scriptedProvider(editTurns), 'trim the intro', {
      tools,
      approvalMode: 'ask-first',
      callbacks: {
        requestApproval: () => Promise.resolve(false),
        onToolSkipped: (call) => skipped.push(call.name),
      },
    });

    expect(log).toEqual([]); // never executed, never snapshotted
    expect(skipped).toEqual(['apply_edits']);
    const texts = toolResultTexts(outcome.conversation);
    expect(texts.some((t) => /skipped/i.test(t))).toBe(true);
  });

  it('rejects mutations when no approval callback is wired (fail safe)', async () => {
    const log: string[] = [];
    const tools = [fakeTool('apply_edits', log, { mutating: true })];
    const outcome = await run(scriptedProvider(editTurns), 'trim the intro', {
      tools,
      approvalMode: 'ask-first',
    });
    expect(log).toEqual([]);
    expect(toolResultTexts(outcome.conversation).some((t) => /skipped/i.test(t))).toBe(true);
  });

  it('runs non-mutating tools immediately, no approval asked', async () => {
    const log: string[] = [];
    const tools = [fakeTool('get_summary', log)];
    let approvalAsked = false;
    const turns: AssistantTurn[] = [
      { toolCalls: [{ id: 'call_ro', name: 'get_summary', input: {} }] },
      { text: 'Read it.', toolCalls: [] },
    ];
    await run(scriptedProvider(turns), 'what is in the project?', {
      tools,
      approvalMode: 'ask-first',
      callbacks: {
        requestApproval: () => {
          approvalAsked = true;
          return Promise.resolve(true);
        },
      },
    });
    expect(log).toEqual(['get_summary']);
    expect(approvalAsked).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* Auto mode                                                           */
/* ------------------------------------------------------------------ */

describe('auto approval mode', () => {
  it('executes without approval but snapshots before each mutation', async () => {
    const log: string[] = [];
    const snapshotLabels: string[] = [];
    const tools = [
      fakeTool('add_captions', log, { mutating: true }),
      fakeTool('set_caption_style', log, { mutating: true }),
      fakeTool('snapshot_project', log),
    ];
    let approvalAsked = false;
    const turns: AssistantTurn[] = [
      { toolCalls: [{ id: 'c1', name: 'add_captions', input: { words: [] } }] },
      { toolCalls: [{ id: 'c2', name: 'set_caption_style', input: { style: 'word_pop' } }] },
      { text: 'Captioned.', toolCalls: [] },
    ];

    const outcome = await run(scriptedProvider(turns), 'caption pass', {
      tools,
      approvalMode: 'auto',
      callbacks: {
        requestApproval: () => {
          approvalAsked = true;
          return Promise.resolve(false);
        },
        onSnapshot: (label) => snapshotLabels.push(label),
      },
    });

    expect(approvalAsked).toBe(false);
    expect(log).toEqual(['snapshot_project', 'add_captions', 'snapshot_project', 'set_caption_style']);
    expect(snapshotLabels).toHaveLength(2);
    expect(snapshotLabels[0]).toContain('before Claude:');
    expect(outcome.finalText).toBe('Captioned.');
  });
});

/* ------------------------------------------------------------------ */
/* get_frame: window event + frame-check card                          */
/* ------------------------------------------------------------------ */

describe('get_frame vision plumbing', () => {
  it('dispatches sangam:claude-viewed-frame and records a frame-check card', async () => {
    const target = new EventTarget();
    globalWithWindow.window = target;
    const events: Array<{ atSeconds: number | null }> = [];
    target.addEventListener(CLAUDE_VIEWED_FRAME_EVENT, (event) => {
      const detail = (event as CustomEvent<{ atSeconds: number | null }>).detail;
      events.push(detail);
    });

    const log: string[] = [];
    const tools = [
      fakeTool('get_frame', log, {
        result: () => ({
          isError: false,
          content: [
            { type: 'image', mediaType: 'image/png', base64: 'AAAA' },
            { type: 'text', text: 'frame at 1.000s' },
          ],
          frame: { dataUrl: 'data:image/png;base64,AAAA', atSeconds: 1 },
        }),
      }),
    ];
    const frameChecks: Array<{ dataUrl: string; caption: string }> = [];
    const turns: AssistantTurn[] = [
      {
        text: 'Checking the caption sits inside the safe area.',
        toolCalls: [{ id: 'cf', name: 'get_frame', input: { at: 1 } }],
      },
      { text: 'Looks right.', toolCalls: [] },
    ];

    await run(scriptedProvider(turns), 'verify', {
      tools,
      approvalMode: 'ask-first',
      callbacks: { onFrameCheck: (check) => frameChecks.push(check) },
    });

    expect(events).toHaveLength(1);
    expect(events[0]?.atSeconds).toBe(1);
    expect(frameChecks).toHaveLength(1);
    expect(frameChecks[0]?.dataUrl).toBe('data:image/png;base64,AAAA');
    // The card carries the model's stated reason for looking.
    expect(frameChecks[0]?.caption).toBe('Checking the caption sits inside the safe area.');
  });
});

/* ------------------------------------------------------------------ */
/* Tool-call cap                                                       */
/* ------------------------------------------------------------------ */

describe('tool-call limit', () => {
  it(`stops after ${MAX_TOOL_CALLS} tool calls`, async () => {
    const log: string[] = [];
    const tools = [fakeTool('get_summary', log)];
    // A provider that never finishes: every turn requests one more call.
    const turns: AssistantTurn[] = Array.from({ length: MAX_TOOL_CALLS + 10 }, (_, i) => ({
      toolCalls: [{ id: `loop_${i}`, name: 'get_summary', input: {} }],
    }));

    const outcome = await run(scriptedProvider(turns), 'go forever', {
      tools,
      approvalMode: 'auto',
    });

    expect(log).toHaveLength(MAX_TOOL_CALLS);
    expect(outcome.toolCallsUsed).toBe(MAX_TOOL_CALLS);
    expect(outcome.hitToolCallLimit).toBe(true);
    // The model turn was informed the limit was hit.
    expect(
      toolResultTexts(outcome.conversation).some((t) => /limit reached/i.test(t)),
    ).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* MockProvider default script                                         */
/* ------------------------------------------------------------------ */

describe('MockProvider demo script', () => {
  it('walks transcribe → add_captions → get_frame → summary for a captions prompt', async () => {
    const log: string[] = [];
    const tools = [
      fakeTool('transcribe', log),
      fakeTool('add_captions', log, { mutating: true }),
      fakeTool('get_frame', log),
      fakeTool('snapshot_project', log),
    ];

    const outcome = await run(new MockProvider(), 'Add captions to my clip', {
      tools,
      approvalMode: 'auto',
      system: buildSystemPrompt(null),
    });

    expect(log).toEqual(['transcribe', 'snapshot_project', 'add_captions', 'get_frame']);
    expect(outcome.finalText.length).toBeGreaterThan(0);
    expect(outcome.hitToolCallLimit).toBe(false);
  });

  it('answers text-only for anything else', async () => {
    const outcome = await run(new MockProvider(defaultMockRules()), 'hello there', {
      tools: [],
      approvalMode: 'ask-first',
    });
    expect(outcome.toolCallsUsed).toBe(0);
    expect(outcome.finalText.length).toBeGreaterThan(0);
  });
});
