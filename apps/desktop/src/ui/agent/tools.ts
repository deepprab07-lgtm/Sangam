/**
 * The tool surface the Claude panel exposes to the model, mapped 1:1 onto the
 * shared command API (src/shared/commands.ts). Same contract the MCP server
 * speaks — the panel is not a side door (Doc 02 §2).
 *
 * MUTATING tools are flagged so the agent loop can gate them behind approval
 * mode and auto-snapshot before executing.
 */

import { isCommandError, type CommandMap, type CommandName } from '../../shared/commands.ts';
import { ApiError, invoke } from '../api.ts';
import type { ToolResultBlock } from './provider.ts';

export interface AgentToolResult {
  content: ToolResultBlock[];
  isError: boolean;
  /** Present when the tool rendered a frame Claude looked at (get_frame). */
  frame?: { dataUrl: string; atSeconds: number | null };
}

export interface AgentTool {
  name: string;
  description: string;
  /** JSON Schema (object) mirroring the command args. */
  inputSchema: Record<string, unknown>;
  /** Mutating tools are gated by approval mode + auto-snapshotted. */
  mutating: boolean;
  /** Short human-readable summary of a call's args for the activity feed. */
  summarize: (input: Record<string, unknown>) => string;
  run: (input: Record<string, unknown>) => Promise<AgentToolResult>;
}

/* ------------------------------------------------------------------ */
/* JSON-schema helpers (mirroring shared/commands.ts arg shapes)       */
/* ------------------------------------------------------------------ */

const TIME_SCHEMA: Record<string, unknown> = {
  description: 'Time in seconds (number) or an exact rational {num, den} in seconds.',
  oneOf: [
    { type: 'number' },
    {
      type: 'object',
      properties: { num: { type: 'number' }, den: { type: 'number' } },
      required: ['num', 'den'],
      additionalProperties: false,
    },
  ],
};

const WORD_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    text: { type: 'string' },
    start: TIME_SCHEMA,
    dur: TIME_SCHEMA,
    line: { type: 'integer', minimum: 0, description: 'Words sharing a line index render together.' },
  },
  required: ['text', 'start', 'dur'],
  additionalProperties: false,
};

function objectSchema(
  properties: Record<string, unknown>,
  required: string[] = [],
): Record<string, unknown> {
  return { type: 'object', properties, required, additionalProperties: false };
}

/* ------------------------------------------------------------------ */
/* Result helpers                                                      */
/* ------------------------------------------------------------------ */

function textResult(value: unknown): AgentToolResult {
  return {
    isError: false,
    content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
  };
}

function errorResult(err: unknown): AgentToolResult {
  let text: string;
  if (err instanceof ApiError) {
    text = `${err.code}: ${err.message}${err.issues !== undefined ? ` — ${JSON.stringify(err.issues)}` : ''}`;
  } else {
    text = err instanceof Error ? err.message : String(err);
  }
  return { isError: true, content: [{ type: 'text', text }] };
}

function guardedRun(
  fn: (input: Record<string, unknown>) => Promise<AgentToolResult>,
): (input: Record<string, unknown>) => Promise<AgentToolResult> {
  return async (input) => {
    try {
      return await fn(input);
    } catch (err) {
      return errorResult(err);
    }
  };
}

function args<C extends CommandName>(input: Record<string, unknown>): CommandMap[C]['args'] {
  // The host validates every arg shape (zod) and returns machine-readable
  // envelopes; the model's input passes through untouched.
  return input as CommandMap[C]['args'];
}

function fmtTime(value: unknown): string {
  if (typeof value === 'number') return `${value}s`;
  if (typeof value === 'object' && value !== null && 'num' in value && 'den' in value) {
    const t = value as { num: number; den: number };
    return t.den !== 0 ? `${(t.num / t.den).toFixed(3)}s` : `${t.num}/${t.den}s`;
  }
  return String(value);
}

/**
 * Raw transport for get_job_status only: the frozen contract returns a
 * top-level `error: string` on failed jobs, which isCommandError() would
 * misclassify as a command-error envelope — so check for `state` first.
 */
async function invokeUnchecked(cmd: string, callArgs: unknown): Promise<unknown> {
  if (window.sangam) {
    return window.sangam.invoke(cmd, callArgs);
  }
  const res = await fetch('/api/command', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cmd, args: callArgs }),
  });
  return res.json();
}

/* ------------------------------------------------------------------ */
/* The tool set                                                        */
/* ------------------------------------------------------------------ */

export function createAgentTools(): AgentTool[] {
  return [
    {
      name: 'get_summary',
      description:
        'Compact JSON summary of the active project: settings, duration, per-track clip list, caption ' +
        'tracks. Cheapest orientation call — read this before deciding what to edit.',
      inputSchema: objectSchema({}),
      mutating: false,
      summarize: () => 'read the project summary',
      run: guardedRun(async () => textResult(await invoke('get_summary', {}))),
    },
    {
      name: 'get_selection',
      description:
        'What the user has selected right now and where their playhead is — use this the moment ' +
        'they say "this clip", "here", or "the one I have selected", instead of guessing from the ' +
        'summary. Returns the selected clip(s) with track, times, speed and effects, plus the ' +
        'playhead in seconds and which workspace they are in. hasSelection:false means nothing is ' +
        'selected (or the app has not reported yet) — ask, do not guess.',
      inputSchema: objectSchema({}),
      mutating: false,
      summarize: () => 'check what the user has selected',
      run: guardedRun(async () => textResult(await invoke('get_selection', {}))),
    },
    {
      name: 'get_clip_thumbnails',
      description:
        "FILMSTRIP of one clip: several frames across it in one image, from the clip's own SOURCE " +
        'footage — what is IN the clip, which the composited get_frame cannot show. Use it for ' +
        '"did I trim the right shot" and "where does the action start". Cheap: 5 tiles at 240px by ' +
        'default.',
      inputSchema: objectSchema({
        clipId: { type: 'string', description: 'Clip to strip (preferred).' },
        mediaId: { type: 'string', description: 'Media item instead of a clip.' },
        count: { type: 'integer', minimum: 1, maximum: 8, description: 'Tiles (default 5).' },
        tileWidth: { type: 'integer', minimum: 64, maximum: 480, description: 'Per-tile width px (default 240).' },
      }),
      mutating: false,
      summarize: (input) =>
        `look at a filmstrip of ${String(input['clipId'] ?? input['mediaId'] ?? 'a clip')}`,
      run: guardedRun(async (input) => {
        const strip = await invoke('get_clip_thumbnails', args<'get_clip_thumbnails'>(input));
        return {
          isError: false,
          content: [
            { type: 'image', mediaType: 'image/png', base64: strip.pngBase64 },
            {
              type: 'text',
              text:
                `filmstrip of ${strip.clipId ?? strip.mediaId} — source ${strip.fromSeconds}s → ` +
                `${strip.toSeconds}s, tiles ${JSON.stringify(strip.tiles)}`,
            },
          ],
        };
      }),
    },
    {
      name: 'apply_edits',
      description:
        'Apply a transactional batch of edit ops addressed by stable IDs (never index). Op kinds: ' +
        'add_track, add_clip, move_clip, trim_clip, split_clip, delete_clip, set_clip_props, ' +
        'add_effect, add_caption_track, set_caption_style, remove_caption_track. Motion graphics: ' +
        'add_text_clip, add_shape_clip (rectangle|ellipse|polygon|star, fill/stroke/per-corner radius/' +
        'rotation), add_text_animator (After Effects per-character animation: a range selector — ' +
        'selectorStart/End/Offset, selectorUnits characters|percent, selectorShape square|ramp_up|' +
        'ramp_down|triangle|smooth — scaling x/y/scale/rotation/opacity/tracking per character; ' +
        'keyframe the selector with set_animation for kinetic type), add_kinetic_captions ' +
        '(kinetic_word_pop|kinetic_typewriter|kinetic_rise → real per-word text layers), ' +
        'set_animation, remove_animation. Times are seconds or ' +
        '{num,den}. On failure nothing is applied and machine-readable issues are returned. Auto-' +
        'snapshots before the batch. After visual edits, LOOK at the result with get_frame.',
      inputSchema: objectSchema(
        {
          ops: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              properties: { op: { type: 'string' } },
              required: ['op'],
              additionalProperties: true,
            },
            description: 'Edit operations, applied in order as one transaction.',
          },
          description: { type: 'string', description: 'Human-readable batch description for history.' },
          batchId: { type: 'string', description: 'Client id for idempotent retries.' },
        },
        ['ops'],
      ),
      mutating: true,
      summarize: (input) => {
        const ops = Array.isArray(input['ops']) ? input['ops'] : [];
        const kinds = ops
          .map((op) => (typeof op === 'object' && op !== null ? String((op as { op?: unknown }).op ?? '?') : '?'))
          .join(', ');
        const description = typeof input['description'] === 'string' ? ` — ${input['description']}` : '';
        return `apply ${ops.length} edit op(s): ${kinds}${description}`;
      },
      run: guardedRun(async (input) => {
        const result = await invoke('apply_edits', args<'apply_edits'>(input));
        if (!result.ok) {
          return {
            isError: true,
            content: [{ type: 'text', text: JSON.stringify(result) }],
          };
        }
        return textResult(result);
      }),
    },
    {
      name: 'get_frame',
      description:
        'Render the timeline at one time as a PNG and SEE it — the vision tool. After visual edits, ' +
        'look at your work. Prefer width 480-640 and quality "draft" while iterating; full width/' +
        'quality for final verification. State briefly WHY you are checking before calling.',
      inputSchema: objectSchema(
        {
          at: TIME_SCHEMA,
          width: { type: 'integer', minimum: 16, maximum: 3840, description: 'Output width px (default 960).' },
          quality: { type: 'string', enum: ['draft', 'full'] },
          includeCaptions: { type: 'boolean', description: 'Burn captions into the frame (default true).' },
        },
        ['at'],
      ),
      mutating: false,
      summarize: (input) =>
        `look at frame ${fmtTime(input['at'])}` +
        ` (${typeof input['width'] === 'number' ? input['width'] : 960}px, ${
          typeof input['quality'] === 'string' ? input['quality'] : 'full'
        })`,
      run: guardedRun(async (input) => {
        const frame = await invoke('get_frame', args<'get_frame'>(input));
        return {
          isError: false,
          content: [
            { type: 'image', mediaType: 'image/png', base64: frame.pngBase64 },
            {
              type: 'text',
              text: `frame at ${frame.atSeconds.toFixed(3)}s — ${frame.widthPx}x${frame.heightPx}px`,
            },
          ],
          frame: {
            dataUrl: `data:image/png;base64,${frame.pngBase64}`,
            atSeconds: frame.atSeconds,
          },
        };
      }),
    },
    {
      name: 'get_contact_sheet',
      description:
        'Tile several evenly-sampled frames into ONE PNG — the cheapest way to survey a whole edit. ' +
        'Prefer this over many get_frame calls; use get_frame for precision checks.',
      inputSchema: objectSchema({
        count: { type: 'integer', minimum: 1, maximum: 25, description: 'Tile count (default 9).' },
        columns: { type: 'integer', minimum: 1, maximum: 6, description: 'Grid columns (default 3).' },
        tileWidth: { type: 'integer', minimum: 64, maximum: 960, description: 'Per-tile width px.' },
      }),
      mutating: false,
      summarize: (input) =>
        `survey a contact sheet of ${typeof input['count'] === 'number' ? input['count'] : 9} tiles`,
      run: guardedRun(async (input) => {
        const sheet = await invoke('get_contact_sheet', args<'get_contact_sheet'>(input));
        return {
          isError: false,
          content: [
            { type: 'image', mediaType: 'image/png', base64: sheet.pngBase64 },
            { type: 'text', text: `contact sheet — ${sheet.widthPx}x${sheet.heightPx}px, row-major by time` },
          ],
        };
      }),
    },
    {
      name: 'match_color',
      description:
        'Lumetri colour match: measure a reference shot and a target clip and get back the Basic ' +
        'Correction that closes the gap — {params, explain[]}. It does NOT change the timeline; apply ' +
        'the params with apply_edits add_effect type "color.basic" so the grade stays editable, then ' +
        'LOOK at the result with get_frame.',
      inputSchema: objectSchema(
        {
          clipId: { type: 'string', description: 'Clip to correct.' },
          referenceClipId: { type: 'string', description: 'Reference clip on the timeline.' },
          referencePath: { type: 'string', description: 'Reference image/video file (instead of a clip).' },
          atSeconds: { type: 'number', description: 'Timeline seconds to sample the target (default midpoint).' },
          referenceAtSeconds: { type: 'number', description: 'Timeline seconds to sample the reference.' },
        },
        ['clipId'],
      ),
      mutating: false,
      summarize: (input) =>
        `match ${String(input['clipId'])} to ${String(input['referenceClipId'] ?? input['referencePath'] ?? 'a reference')}`,
      run: guardedRun(async (input) => textResult(await invoke('match_color', args<'match_color'>(input)))),
    },
    {
      name: 'transcribe',
      description:
        'Word-level transcription of a media item (Hinglish-first: Hindi speech romanized, English ' +
        'kept English). Returns words with SOURCE-media times in seconds — pass them to add_captions, ' +
        'with remapFromMedia set when the timeline has cuts.',
      inputSchema: objectSchema(
        {
          mediaId: { type: 'string', description: 'Media id from the project summary.' },
          backend: { type: 'string', description: 'ASR backend (default "auto").' },
          langMode: { type: 'string', description: 'Language mode (default "hinglish").' },
        },
        ['mediaId'],
      ),
      mutating: false,
      summarize: (input) => `transcribe media ${String(input['mediaId'] ?? '?')}`,
      run: guardedRun(async (input) => {
        const outcome = await invoke('transcribe', args<'transcribe'>(input));
        if (!outcome.ok) {
          return {
            isError: true,
            content: [
              { type: 'text', text: `${outcome.code ?? 'transcribe_failed'}: ${outcome.message ?? 'transcription failed'}` },
            ],
          };
        }
        return textResult(outcome);
      }),
    },
    {
      name: 'add_captions',
      description:
        'Create a caption track from word-timestamped words: {text, start, dur, line?} with times in ' +
        'seconds or {num,den}. Styles: karaoke_fill | word_pop | bold_chunk | minimal (default ' +
        'karaoke_fill, lang hi-Latn). Transcribe output carries SOURCE-media times — pass ' +
        'remapFromMedia with that media id when the timeline is an edit so words land where their ' +
        'footage actually plays.',
      inputSchema: objectSchema(
        {
          words: { type: 'array', minItems: 1, items: WORD_SCHEMA },
          style: { type: 'string', enum: ['karaoke_fill', 'word_pop', 'bold_chunk', 'minimal', 'bounce', 'neon_glow', 'typewriter', 'lyric'] },
          lang: { type: 'string', description: 'BCP-47, e.g. "hi-Latn", "en" (default hi-Latn).' },
          verticalPosition: { type: 'number', minimum: 0, maximum: 1, description: '0 top .. 1 bottom (default 0.82).' },
          remapFromMedia: {
            type: 'string',
            description: 'Media id whose SOURCE times the words carry (i.e. transcribe output).',
          },
        },
        ['words'],
      ),
      mutating: true,
      summarize: (input) => {
        const words = Array.isArray(input['words']) ? input['words'].length : 0;
        const style = typeof input['style'] === 'string' ? input['style'] : 'karaoke_fill';
        return `add ${words} caption word(s) in ${style}`;
      },
      run: guardedRun(async (input) => textResult(await invoke('add_captions', args<'add_captions'>(input)))),
    },
    {
      name: 'set_caption_style',
      description: 'Switch a caption track to another style (karaoke_fill | word_pop | bold_chunk | minimal).',
      inputSchema: objectSchema(
        {
          captionTrackId: { type: 'string', description: 'Caption track id, e.g. "cap_abc123".' },
          style: { type: 'string', enum: ['karaoke_fill', 'word_pop', 'bold_chunk', 'minimal', 'bounce', 'neon_glow', 'typewriter', 'lyric'] },
        },
        ['captionTrackId', 'style'],
      ),
      mutating: true,
      summarize: (input) =>
        `set caption track ${String(input['captionTrackId'] ?? '?')} style to ${String(input['style'] ?? '?')}`,
      run: guardedRun(async (input) =>
        textResult(await invoke('set_caption_style', args<'set_caption_style'>(input))),
      ),
    },
    {
      name: 'render_preview',
      description:
        'Encode [start, end) of the sequence as a small MP4 into exports/. Returns the file path — ' +
        'cost grows with sequence length.',
      inputSchema: objectSchema(
        {
          start: TIME_SCHEMA,
          end: TIME_SCHEMA,
          width: { type: 'integer', minimum: 64, maximum: 1920, description: 'Preview width px (default 480).' },
        },
        ['start', 'end'],
      ),
      mutating: false,
      summarize: (input) => `render a preview ${fmtTime(input['start'])} → ${fmtTime(input['end'])}`,
      run: guardedRun(async (input) =>
        textResult(await invoke('render_preview', args<'render_preview'>(input))),
      ),
    },
    {
      name: 'start_export',
      description:
        'Queue a full-quality H.264+AAC export to exports/<fileName> (default export.mp4). Returns a ' +
        'job id immediately — poll get_job_status. Refuses to overwrite unless overwrite=true.',
      inputSchema: objectSchema({
        fileName: { type: 'string', description: 'Plain file name inside exports/ (default export.mp4).' },
        crf: { type: 'integer', minimum: 0, maximum: 51, description: 'H.264 CRF (default 20).' },
        writeSrt: { type: 'boolean', description: 'Also write SRT sidecar(s) (default false).' },
        burnCaptions: { type: 'boolean', description: 'Burn captions into the picture (default true).' },
        overwrite: { type: 'boolean', description: 'Allow replacing an existing output (default false).' },
      }),
      mutating: true,
      summarize: (input) =>
        `export to exports/${typeof input['fileName'] === 'string' ? input['fileName'] : 'export.mp4'}`,
      run: guardedRun(async (input) => textResult(await invoke('start_export', args<'start_export'>(input)))),
    },
    {
      name: 'get_job_status',
      description:
        'State of a queued/running job (export or transcription): state queued|running|done|error, ' +
        'progress 0..1, and the result or error once settled.',
      inputSchema: objectSchema({ jobId: { type: 'string' } }, ['jobId']),
      mutating: false,
      summarize: (input) => `check job ${String(input['jobId'] ?? '?')}`,
      run: guardedRun(async (input) => {
        // Contract wart: a failed job carries a top-level `error: string`,
        // which isCommandError() would misread — check `state` FIRST.
        const payload = await invokeUnchecked('get_job_status', { jobId: input['jobId'] });
        if (typeof payload === 'object' && payload !== null && 'state' in payload) {
          return textResult(payload);
        }
        if (isCommandError(payload)) {
          return {
            isError: true,
            content: [{ type: 'text', text: `${payload.error.code}: ${payload.error.message}` }],
          };
        }
        return textResult(payload);
      }),
    },
    {
      name: 'undo',
      description: 'Undo the last document change (edit batch, caption add, import, or snapshot restore).',
      inputSchema: objectSchema({}),
      mutating: true, // restore-ish: it rewrites the document
      summarize: () => 'undo the last change',
      run: guardedRun(async () => textResult(await invoke('undo', {}))),
    },
    {
      name: 'snapshot_project',
      description:
        'Take a labeled snapshot of the current document (cheap full copy). The loop also snapshots ' +
        'automatically before every mutation you make.',
      inputSchema: objectSchema({ label: { type: 'string' } }, ['label']),
      mutating: false, // safety tool: must run un-gated for auto-snapshots
      summarize: (input) => `snapshot "${String(input['label'] ?? '')}"`,
      run: guardedRun(async (input) =>
        textResult(await invoke('snapshot_project', args<'snapshot_project'>(input))),
      ),
    },
  ];
}
