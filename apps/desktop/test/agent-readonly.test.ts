// @vitest-environment node
/**
 * Read-only approval mode (Doc 04 §4.2): the third mode, for "look at my
 * edit and tell me what is wrong". Mutating tools must never reach the
 * engine, and the model must be told why so it adapts instead of retrying.
 */

import { describe, expect, it, vi } from 'vitest';
import { buildSystemPrompt, run } from '../src/ui/agent/loop.ts';
import type { AgentTool } from '../src/ui/agent/tools.ts';
import type { AgentProvider } from '../src/ui/agent/provider.ts';

function toolPair(): { tools: AgentTool[]; edits: string[]; reads: string[] } {
  const edits: string[] = [];
  const reads: string[] = [];
  const tools: AgentTool[] = [
    {
      name: 'apply_edits',
      description: 'edit',
      mutating: true,
      inputSchema: { type: 'object' },
      summarize: () => 'one op',
      run: async (input) => {
        edits.push(JSON.stringify(input));
        return { content: [{ type: 'text', text: 'applied' }], isError: false };
      },
    },
    {
      name: 'get_timeline',
      description: 'read',
      mutating: false,
      inputSchema: { type: 'object' },
      summarize: () => 'read timeline',
      run: async () => {
        reads.push('read');
        return { content: [{ type: 'text', text: 'a timeline' }], isError: false };
      },
    },
  ];
  return { tools, edits, reads };
}

/** Calls the named tool on turn 1, then answers with text on turn 2. */
function scriptedProvider(toolName: string): AgentProvider {
  let turn = 0;
  return {
    complete: async () => {
      turn += 1;
      if (turn === 1) {
        return {
          text: 'I will do that.',
          toolCalls: [{ id: 'c1', name: toolName, input: {} }],
        };
      }
      return { text: 'Done.', toolCalls: [] };
    },
  } as AgentProvider;
}

describe('read-only mode', () => {
  it('refuses a mutating tool without ever running it', async () => {
    const { tools, edits } = toolPair();
    const skipped = vi.fn();
    await run(scriptedProvider('apply_edits'), 'tighten the intro', {
      tools,
      approvalMode: 'read-only',
      callbacks: { onToolSkipped: skipped },
    });
    expect(edits).toEqual([]);
    expect(skipped).toHaveBeenCalled();
  });

  it('never asks for approval — that is the point of the mode', async () => {
    const { tools } = toolPair();
    const requestApproval = vi.fn(async () => true);
    await run(scriptedProvider('apply_edits'), 'cut it', {
      tools,
      approvalMode: 'read-only',
      callbacks: { requestApproval },
    });
    expect(requestApproval).not.toHaveBeenCalled();
  });

  it('still runs reads, so Claude can look and explain', async () => {
    const { tools, reads } = toolPair();
    await run(scriptedProvider('get_timeline'), 'what is on the timeline?', {
      tools,
      approvalMode: 'read-only',
      callbacks: {},
    });
    expect(reads).toEqual(['read']);
  });

  it('tells the model up front, so it does not waste a turn trying', () => {
    expect(buildSystemPrompt(null, 'read-only')).toContain('READ-ONLY MODE');
    expect(buildSystemPrompt(null, 'ask-first')).not.toContain('READ-ONLY MODE');
  });
});
