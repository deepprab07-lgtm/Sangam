/**
 * LLM provider abstraction for the built-in Claude panel.
 *
 * Two implementations:
 *  - AnthropicProvider: direct fetch() against the Anthropic Messages API
 *    (BYO key, no SDK dependency) with image tool-results supported so
 *    get_frame genuinely shows Claude the picture.
 *  - MockProvider: deterministic scripted turns for tests and the zero-key
 *    "Demo mode".
 *
 * The conversation shape here is provider-neutral; AnthropicProvider maps it
 * onto the Messages API wire format.
 */

export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON Schema for the tool input (object schema). */
  inputSchema: Record<string, unknown>;
}

export type ToolResultBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mediaType: string; base64: string };

export interface ToolCallRequest {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface AssistantTurn {
  text?: string;
  toolCalls: ToolCallRequest[];
}

export interface ToolResultEntry {
  toolCallId: string;
  toolName: string;
  content: ToolResultBlock[];
  isError: boolean;
}

export type ConversationMessage =
  | { role: 'user'; text: string }
  | { role: 'assistant'; turn: AssistantTurn }
  | { role: 'tool_results'; results: ToolResultEntry[] };

export interface CompletionRequest {
  system: string;
  messages: ConversationMessage[];
  tools: ToolDefinition[];
}

export interface AgentProvider {
  complete(req: CompletionRequest): Promise<AssistantTurn>;
}

/* ------------------------------------------------------------------ */
/* Anthropic                                                           */
/* ------------------------------------------------------------------ */

export const ANTHROPIC_KEY_STORAGE = 'sangam.anthropic_key';
export const ANTHROPIC_MODEL_STORAGE = 'sangam.anthropic_model';

/** Model choices surfaced in settings; any model id string is accepted. */
export const ANTHROPIC_MODELS = [
  'claude-sonnet-5',
  'claude-fable-5',
  'claude-haiku-4-5-20251001',
] as const;

export const DEFAULT_ANTHROPIC_MODEL: string = ANTHROPIC_MODELS[0];

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_VERSION = '2023-06-01';

export function readStoredAnthropicKey(): string {
  try {
    return globalThis.localStorage?.getItem(ANTHROPIC_KEY_STORAGE) ?? '';
  } catch {
    return '';
  }
}

type AnthropicRequestBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | {
      type: 'tool_result';
      tool_use_id: string;
      is_error?: boolean;
      content: Array<
        | { type: 'text'; text: string }
        | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } }
      >;
    };

interface AnthropicWireMessage {
  role: 'user' | 'assistant';
  content: AnthropicRequestBlock[];
}

interface AnthropicResponseBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
}

interface AnthropicResponse {
  content?: AnthropicResponseBlock[];
  stop_reason?: string;
  error?: { type?: string; message?: string };
}

function toWireMessage(message: ConversationMessage): AnthropicWireMessage {
  switch (message.role) {
    case 'user':
      return { role: 'user', content: [{ type: 'text', text: message.text }] };
    case 'assistant': {
      const content: AnthropicRequestBlock[] = [];
      const text = message.turn.text;
      if (text !== undefined && text.length > 0) content.push({ type: 'text', text });
      for (const call of message.turn.toolCalls) {
        content.push({ type: 'tool_use', id: call.id, name: call.name, input: call.input });
      }
      if (content.length === 0) content.push({ type: 'text', text: '(no response)' });
      return { role: 'assistant', content };
    }
    case 'tool_results':
      return {
        role: 'user',
        content: message.results.map((result) => ({
          type: 'tool_result',
          tool_use_id: result.toolCallId,
          ...(result.isError ? { is_error: true } : {}),
          content: result.content.map((block) =>
            block.type === 'text'
              ? { type: 'text' as const, text: block.text }
              : {
                  type: 'image' as const,
                  source: { type: 'base64' as const, media_type: block.mediaType, data: block.base64 },
                },
          ),
        })),
      };
  }
}

export class AnthropicProvider implements AgentProvider {
  private readonly apiKey: string;
  readonly model: string;

  constructor(options: { apiKey: string; model?: string }) {
    this.apiKey = options.apiKey;
    this.model = options.model ?? DEFAULT_ANTHROPIC_MODEL;
  }

  async complete(req: CompletionRequest): Promise<AssistantTurn> {
    const res = await fetch(ANTHROPIC_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': this.apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
        // Required for BYO-key calls straight from the renderer process.
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify({
        model: this.model,
        max_tokens: 4096,
        system: req.system,
        tools: req.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          input_schema: tool.inputSchema,
        })),
        messages: req.messages.map(toWireMessage),
      }),
    });
    const payload = (await res.json().catch(() => null)) as AnthropicResponse | null;
    if (!res.ok) {
      const detail = payload?.error?.message ?? res.statusText;
      throw new Error(`Anthropic API error ${res.status}: ${detail}`);
    }

    let text = '';
    const toolCalls: ToolCallRequest[] = [];
    for (const block of payload?.content ?? []) {
      if (block.type === 'text' && typeof block.text === 'string') {
        text += (text.length > 0 ? '\n' : '') + block.text;
      } else if (
        block.type === 'tool_use' &&
        typeof block.id === 'string' &&
        typeof block.name === 'string'
      ) {
        const input =
          typeof block.input === 'object' && block.input !== null
            ? (block.input as Record<string, unknown>)
            : {};
        toolCalls.push({ id: block.id, name: block.name, input });
      }
    }

    if (payload?.stop_reason === 'refusal' && text.length === 0 && toolCalls.length === 0) {
      return { text: 'Claude declined this request (safety refusal). Try rephrasing.', toolCalls: [] };
    }

    const turn: AssistantTurn = { toolCalls };
    if (text.length > 0) turn.text = text;
    return turn;
  }
}

/* ------------------------------------------------------------------ */
/* Mock (tests + zero-key demo mode)                                   */
/* ------------------------------------------------------------------ */

export interface MockRule {
  /** Return true to handle this user message. Rules are tried in order. */
  matches: (userMessage: string) => boolean;
  /** Turns played in order for successive complete() calls of one run. */
  turns: AssistantTurn[];
}

/**
 * The shipped demo script: a prompt mentioning captions walks the real
 * caption loop (transcribe → add_captions → get_frame → summary); anything
 * else gets a text-only reply.
 */
export function defaultMockRules(): MockRule[] {
  const demoWords = [
    { text: 'swagat', start: 0.2, dur: 0.3, line: 0 },
    { text: 'hai', start: 0.55, dur: 0.25, line: 0 },
    { text: 'aap', start: 0.85, dur: 0.3, line: 0 },
    { text: 'sabka', start: 1.2, dur: 0.35, line: 0 },
  ];
  return [
    {
      // The word in all three UI languages: the starter chips are sent in
      // whatever language the interface is in (ClaudePanel), so an English-only
      // matcher would silently drop a Hindi user into the generic reply and
      // make demo mode look broken in exactly the market this ships for.
      matches: (message) => /caption|कैप्शन/i.test(message),
      turns: [
        {
          text:
            'Demo pass: I will transcribe the clip, add Hinglish captions, then look at a frame to verify.',
          toolCalls: [{ id: 'mock_transcribe', name: 'transcribe', input: { mediaId: 'm_demo' } }],
        },
        {
          toolCalls: [
            {
              id: 'mock_add_captions',
              name: 'add_captions',
              input: { words: demoWords, style: 'karaoke_fill' },
            },
          ],
        },
        {
          text: 'Checking that the styled captions sit inside the safe area.',
          toolCalls: [
            { id: 'mock_get_frame', name: 'get_frame', input: { at: 0.7, width: 480, quality: 'draft' } },
          ],
        },
        {
          text:
            'Demo run complete — transcribed the clip, added Karaoke Fill captions, and visually checked a frame.',
          toolCalls: [],
        },
      ],
    },
  ];
}

export class MockProvider implements AgentProvider {
  private readonly rules: MockRule[];

  constructor(rules?: MockRule[]) {
    this.rules = rules ?? defaultMockRules();
  }

  complete(req: CompletionRequest): Promise<AssistantTurn> {
    // Deterministic and stateless: the turn index is the number of assistant
    // turns since the latest user message.
    let lastUserIndex = -1;
    for (let i = req.messages.length - 1; i >= 0; i--) {
      if (req.messages[i]?.role === 'user') {
        lastUserIndex = i;
        break;
      }
    }
    const lastUser = lastUserIndex >= 0 ? req.messages[lastUserIndex] : undefined;
    const userText = lastUser?.role === 'user' ? lastUser.text : '';
    const turnIndex = req.messages
      .slice(lastUserIndex + 1)
      .filter((m) => m.role === 'assistant').length;

    const rule = this.rules.find((r) => r.matches(userText));
    if (!rule) {
      return Promise.resolve({
        text:
          'Demo mode: I can walk a captions pass end to end — try asking me to ' +
          '"add captions". With an API key set I become a full co-editor.',
        toolCalls: [],
      });
    }
    const turn = rule.turns[turnIndex];
    if (!turn) {
      return Promise.resolve({ text: 'Demo run complete.', toolCalls: [] });
    }
    return Promise.resolve(structuredClone(turn));
  }
}
