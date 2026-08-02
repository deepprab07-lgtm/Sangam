/**
 * Live-connect mode: instead of owning its own project session, the MCP
 * server forwards every tool call to a RUNNING Sangam app's command API
 * (the HTTP host on 127.0.0.1:5175 by default). Claude Desktop and the
 * app then share one live document — Claude's edits appear on the user's
 * timeline within a poll tick, and the app shows the red "Claude is
 * viewing this frame" chip when Claude renders frames.
 *
 * Enable by setting SANGAM_CONNECT_URL (e.g. http://127.0.0.1:5175) in the
 * MCP server's environment. Without it, the standalone server (server.ts)
 * owns its own session as before.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { formatOtioResult, type OtioCommandResult } from './otio-report.js';
import { registerRecipePrompts } from './prompts.js';
import { HOST_SCRIPT_COMMANDS } from './run-script.js';
import { timeInput } from './time-input.js';

type Envelope = { error: { code: string; message: string; issues?: unknown } };

function isEnvelope(v: unknown): v is Envelope {
  return typeof v === 'object' && v !== null && 'error' in v;
}

function text(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] };
}

function errorText(value: unknown): CallToolResult {
  return { ...text(value), isError: true };
}

const captionWord = z.object({
  text: z.string(),
  start: timeInput,
  dur: timeInput,
  line: z.number().int().min(0).optional(),
});

/** AI job words are plain seconds (this is what transcribe/get_job_status hand back). */
const aiWord = z.object({
  text: z.string(),
  start: z.number().describe('Seconds.'),
  dur: z.number().describe('Seconds.'),
  line: z.number().int().min(0).optional(),
});

/**
 * The app's base URL, from whatever the user actually typed.
 *
 * SANGAM_CONNECT_URL is meant to be the BASE (`http://127.0.0.1:5175`) and
 * this proxy appends `/api/command`. But the endpoint is what everything else
 * names — the host prints it at boot, the packaged manifest describes it, and
 * the 404 the host returns when you get it wrong literally says
 * "POST /api/command … are the only routes". So pasting the full endpoint is
 * not a careless mistake, it is the obvious reading, and it used to produce
 * `/api/command/api/command` and a `not_found` on EVERY tool call — an error
 * that looks like the app is broken rather than like a URL with one segment
 * too many.
 *
 * Accepting both is the fix. There is exactly one endpoint, so there is
 * nothing ambiguous to preserve.
 */
export function normalizeConnectUrl(connectUrl: string): string {
  return connectUrl.trim().replace(/\/+$/, '').replace(/\/api\/command$/, '');
}

export function createLiveProxyServer(connectUrl: string): McpServer {
  const base = normalizeConnectUrl(connectUrl);

  async function call(cmd: string, args: unknown): Promise<CallToolResult> {
    let payload: unknown;
    try {
      const res = await fetch(`${base}/api/command`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cmd, args }),
      });
      payload = await res.json();
    } catch {
      return errorText(
        `Sangam app is not reachable at ${base}. Start it first ` +
          `(pnpm -C apps/desktop dev:host -- --project <dir>, plus pnpm -C apps/desktop dev for the UI), ` +
          `or remove SANGAM_CONNECT_URL from the MCP config to run the standalone editor engine instead.`,
      );
    }
    if (isEnvelope(payload)) return errorText(payload);
    return text(payload);
  }

  /**
   * Frame-shaped results become MCP image content so Claude can SEE them.
   * `detail` gets the parsed payload so a tool can keep the numbers that came
   * with the picture (a filmstrip is useless if the tile times are dropped).
   */
  async function callImage(
    cmd: string,
    args: unknown,
    caption: string,
    detail?: (payload: Record<string, unknown>) => string,
  ): Promise<CallToolResult> {
    const result = await call(cmd, args);
    if (result.isError) return result;
    const first = result.content[0];
    if (first?.type !== 'text') return result;
    const parsed = JSON.parse(first.text) as Record<string, unknown> & {
      pngBase64?: string;
      widthPx?: number;
      heightPx?: number;
    };
    if (!parsed.pngBase64) return result;
    const extra = detail ? ` — ${detail(parsed)}` : '';
    return {
      content: [
        { type: 'image', data: parsed.pngBase64, mimeType: 'image/png' },
        { type: 'text', text: `${caption} — ${parsed.widthPx}x${parsed.heightPx}px${extra}` },
      ],
    };
  }

  const server = new McpServer(
    { name: 'sangam', version: '0.0.1' },
    {
      instructions:
        'LIVE MODE: you are connected to the running Sangam app — you and the user share one ' +
        'timeline, and your edits appear in their UI within ~2 seconds. The user can see which ' +
        'frames you look at. Typical loop: get_project_summary → apply_edits → LOOK ' +
        '(get_frame/get_contact_sheet) → render_preview/start_export. Times are seconds or exact ' +
        '{num,den} rationals. Prefer contact sheets for surveys, draft-quality frames while iterating.',
    },
  );

  server.registerTool(
    'get_project_summary',
    {
      description:
        'Compact summary of the OPEN sequence: settings, duration, tracks with clips, caption tracks — ' +
        'plus `sequences`, a one-line index of every timeline in the project (a 9:16 Short and a 16:9 ' +
        'master are two peers here). Read this before editing. To work in another one, open it with ' +
        'apply_edits [{op:"set_active_sequence", sequence:"…"}] — in live mode the app follows you ' +
        'there, which is the point: you and the user stay on the same timeline. To READ another one ' +
        'without moving the user, pass `sequence` here instead.',
      inputSchema: {
        sequence: z
          .string()
          .optional()
          .describe(
            'Another timeline (sequence id or exact name) — describe it WITHOUT opening it. ' +
              'get_project_summary lists every sequence. Omit for the one the user has open.',
          ),
      },
    },
    (args) => call('get_summary', args),
  );

  server.registerTool(
    'list_media',
    {
      description:
        'List imported media with ids, kinds, durations — and ONLINE, whether the file is still ' +
        'where the project thinks it is. Pass searchDir to also get relinkCandidates for anything ' +
        'missing; fix with apply_edits { op: "relink_media", media, path }.',
      inputSchema: {
        searchDir: z.string().optional().describe('Folder to search for replacements.'),
      },
    },
    (args: { searchDir?: string | undefined }) =>
      call('list_media', args.searchDir !== undefined ? { searchDir: args.searchDir } : {}),
  );

  server.registerTool(
    'get_selection',
    {
      description:
        'What the USER has selected in the app right now, and where their playhead is — the tool ' +
        'that resolves "make THIS clip brighter" / "add a title HERE". Returns the selected ' +
        'clip(s) with their track, times and effects, the playhead in seconds, the workspace they ' +
        'are looking at, and how many seconds ago the app reported it. hasSelection:false means ' +
        'nothing is selected (or the app has not reported yet) — ask which clip they mean rather ' +
        'than guessing.',
      inputSchema: {},
    },
    () => call('get_selection', {}),
  );

  server.registerTool(
    'import_media',
    {
      description: 'Probe a media file and add it to the project (copies into media/ by default).',
      inputSchema: {
        path: z.string().describe('Path to the media file on the machine running the Sangam app.'),
        copy: z.boolean().optional().describe('Copy into the project media/ dir (default true).'),
      },
    },
    (args) => call('import_media', args),
  );

  server.registerTool(
    'import_media_from_url',
    {
      description:
        'Download an https URL into the shared project and add it to the media bin — how GENERATED and ' +
        'STOCK assets get in (Doc 01 §6). The user sees it appear in their bin. Use it to land an ' +
        'image, SVG, b-roll still, music bed or voiceover you produced with your own image/audio ' +
        'tools. Worked loop: get_frame at the moment you want → your image tool makes/upscales a still ' +
        'from it → import_media_from_url on the result → apply_edits add_clip → get_frame to LOOK. ' +
        'REFUSALS ARE DELIBERATE, do not work around them: https only, no loopback/private/LAN ' +
        'addresses at any redirect hop, no credentials in the URL, a streaming byte cap and a wall ' +
        'clock. Content-Type is a hint only — ffprobe decides, and non-media downloads are discarded. ' +
        'The file name is derived and sanitized by the app, never taken from the server, and nothing ' +
        'in media/ is ever overwritten.',
      inputSchema: {
        url: z.string().describe('Absolute https:// URL of the file to import.'),
        fileName: z.string().optional().describe('Preferred name for the bin (sanitized; extension chosen by content).'),
        maxBytes: z.number().int().positive().optional().describe('Streaming byte cap. Default 512 MB, ceiling 5 GB.'),
        timeoutMs: z.number().int().positive().optional().describe('Whole-download wall clock. Default 120000.'),
      },
    },
    (args) => call('import_media_from_url', args),
  );

  server.registerTool(
    'apply_edits',
    {
      description:
        'Apply a transactional batch of edit ops (add_track, add_clip, move_clip, trim_clip, ' +
        'split_clip, delete_clip, set_clip_props, add_effect, caption ops). Motion graphics: ' +
        'add_text_clip, add_shape_clip (rectangle|ellipse|polygon|star with fill/stroke/per-corner ' +
        'radius), add_text_animator (per-character range selector — selectorStart/End/Offset, units, ' +
        'shape square|ramp_up|ramp_down|triangle|smooth — scaling x/y/scale/rotation/opacity/tracking; ' +
        'keyframe its selector with set_animation for kinetic type), add_kinetic_captions ' +
        '(kinetic_word_pop|kinetic_typewriter|kinetic_rise → real per-word text layers), ' +
        'set_animation/remove_animation. Audio: duck_audio (dialogue-aware music ducking — pass the ' +
        'speech ranges in SEQUENCE time and it writes an audio.gain effect plus an EDITABLE keyframe ' +
        'curve on the music clip; nothing is baked). Design: instantiate_template (drop a .sgt in at a ' +
        'time — pass template as its NAME/file name/id and the app loads it from <project>/templates/, ' +
        'values as slot key → text/colour/number/media id, tracks to aim lanes at existing tracks; an ' +
        'unknown name lists what is available). Stable IDs only, never ' +
        'indexes; times as seconds or {num,den}. Auto-snapshots first; on failure returns ' +
        'machine-readable issues and applies NOTHING.',
      inputSchema: {
        ops: z.array(z.record(z.string(), z.unknown())).min(1).describe('Edit op objects with an "op" field.'),
        description: z.string().optional().describe('Human-readable description for history/undo.'),
        batchId: z.string().optional().describe('Idempotency key for safe retries.'),
      },
    },
    (args) => call('apply_edits', args),
  );

  server.registerTool(
    'transcribe',
    {
      description:
        'Transcribe a media item to word-timestamped Hinglish/English words (runs the local ' +
        'ai-worker). Feed the words to add_captions with remapFromMedia set to the same media id.',
      inputSchema: {
        mediaId: z.string(),
        backend: z.string().optional().describe('auto | mock | faster_whisper (default auto).'),
        langMode: z.string().optional().describe('hinglish | hi | en (default hinglish).'),
      },
    },
    (args) => call('transcribe', args),
  );

  server.registerTool(
    'add_captions',
    {
      description:
        'Create a styled caption track from word-timestamped words. IMPORTANT: transcribe output ' +
        'carries SOURCE-media times — pass remapFromMedia with that media id so words are remapped ' +
        'through the timeline cuts (words in removed material are dropped).',
      inputSchema: {
        words: z.array(captionWord).min(1),
        style: z.enum(['karaoke_fill', 'word_pop', 'bold_chunk', 'minimal', 'bounce', 'neon_glow', 'typewriter', 'lyric']).optional(),
        lang: z.string().optional().describe('Default hi-Latn.'),
        verticalPosition: z.number().min(0).max(1).optional(),
        remapFromMedia: z.string().optional(),
      },
    },
    (args) => call('add_captions', args),
  );

  server.registerTool(
    'import_captions',
    {
      description:
        'Import an existing subtitle file (.srt, .vtt, .ass/.ssa) as a caption track. Format is ' +
        'detected from the CONTENT, not the extension, and times are read as TIMELINE times (a ' +
        'subtitle file was authored against a finished cut), so there is nothing to remap. ' +
        'IMPORTANT: subtitle files store one time per LINE, so per-word times are ESTIMATED — ' +
        'minimal and bold_chunk render exactly, karaoke_fill/word_pop/typewriter are approximate. ' +
        'RELAY the returned warnings. Transcribe the audio to get real per-word timing.',
      inputSchema: {
        path: z.string().describe('Subtitle file path on the machine running the Sangam app.'),
        style: z
          .enum(['karaoke_fill', 'word_pop', 'bold_chunk', 'minimal', 'bounce', 'neon_glow', 'typewriter', 'lyric'])
          .optional(),
        lang: z.string().optional().describe('Default hi-Latn.'),
        verticalPosition: z.number().min(0).max(1).optional(),
      },
    },
    (args) => call('import_captions', args),
  );

  server.registerTool(
    'set_caption_style',
    {
      description: 'Restyle an existing caption track.',
      inputSchema: {
        captionTrackId: z.string(),
        style: z.enum(['karaoke_fill', 'word_pop', 'bold_chunk', 'minimal', 'bounce', 'neon_glow', 'typewriter', 'lyric']),
      },
    },
    (args) => call('set_caption_style', args),
  );

  server.registerTool(
    'get_frame',
    {
      description:
        'THE vision tool: render the OPEN sequence at a time and LOOK at it. The user sees a "Claude ' +
        'is viewing this frame" chip. Use draft quality + small width while iterating. A nested clip ' +
        'renders as the sequence it plays, composited down.',
      inputSchema: {
        at: timeInput.describe('Time in seconds or {num,den}.'),
        width: z.number().int().positive().optional().describe('Default 960.'),
        quality: z.enum(['draft', 'full']).optional(),
        includeCaptions: z.boolean().optional(),
        sequence: z
          .string()
          .optional()
          .describe(
            'Another timeline (sequence id or exact name) — render it WITHOUT opening it. ' +
              'get_project_summary lists every sequence. Omit for the one the user has open.',
          ),
      },
    },
    async (args) => callImage('get_frame', args, `frame at ${JSON.stringify(args.at)}`),
  );

  server.registerTool(
    'get_contact_sheet',
    {
      description: 'Tile frames sampled across the sequence into one image — review a whole edit cheaply.',
      inputSchema: {
        count: z.number().int().min(1).max(16).optional().describe('Default 9.'),
        columns: z.number().int().min(1).max(4).optional().describe('Default 3.'),
        tileWidth: z.number().int().positive().optional(),
        sequence: z
          .string()
          .optional()
          .describe(
            'Another timeline (sequence id or exact name) — sample it WITHOUT opening it. ' +
              'get_project_summary lists every sequence. Omit for the one the user has open.',
          ),
      },
    },
    async (args) => callImage('get_contact_sheet', args, 'contact sheet'),
  );

  server.registerTool(
    'get_clip_thumbnails',
    {
      description:
        "FILMSTRIP of one clip: several frames across it in ONE png, read from the clip's own " +
        'SOURCE footage through its in-point and speed — so it shows what is IN the clip, which ' +
        'the composited get_frame cannot ("did I trim the right shot?", "where does the action ' +
        'start?"). Cheap by design: 5 tiles at 240px by default. Pass mediaId instead of clipId to ' +
        'strip footage that is not on the timeline yet.',
      inputSchema: {
        clipId: z.string().optional().describe('Clip to strip (preferred).'),
        mediaId: z.string().optional().describe('Media item instead of a clip.'),
        count: z.number().int().min(1).max(8).optional().describe('Tiles (default 5).'),
        tileWidth: z.number().int().min(64).max(480).optional().describe('Per-tile width px (default 240).'),
        fromSeconds: z.number().min(0).optional().describe('With mediaId: source range start.'),
        toSeconds: z.number().min(0).optional().describe('With mediaId: source range end.'),
      },
    },
    async (args) =>
      callImage(
        'get_clip_thumbnails',
        args,
        `filmstrip of ${String(args.clipId ?? args.mediaId ?? '?')}`,
        (p) =>
          `${Array.isArray(p['tiles']) ? p['tiles'].length : 0} tiles left to right, source ` +
          `${String(p['fromSeconds'])}s → ${String(p['toSeconds'])}s. Tile times: ${JSON.stringify(p['tiles'])}`,
      ),
  );

  server.registerTool(
    'get_waveform_image',
    {
      description:
        "The SHAPE of a clip's audio as a png: where the speech is, where the silences are, " +
        'whether a take clips or is barely there. Drawn from the source over the clip\'s own range. ' +
        'Use it before a silence/filler pass or when a cut sounds wrong — it costs a fraction of a ' +
        'frame.',
      inputSchema: {
        clipId: z.string().optional().describe('Clip whose audio to draw.'),
        mediaId: z.string().optional().describe('Media item instead of a clip.'),
        width: z.number().int().min(64).max(4096).optional().describe('Width px (default 640).'),
        height: z.number().int().min(16).max(512).optional().describe('Height px (default 96).'),
        fromSeconds: z.number().min(0).optional().describe('With mediaId: source range start.'),
        toSeconds: z.number().min(0).optional().describe('With mediaId: source range end.'),
      },
    },
    async (args) =>
      callImage(
        'get_waveform_image',
        args,
        `waveform of ${String(args.clipId ?? args.mediaId ?? '?')}`,
        (p) =>
          `source ${String(p['fromSeconds'])}s → ${String(p['toSeconds'])}s, time left to right, ` +
          'height = amplitude',
      ),
  );

  server.registerTool(
    'get_scope',
    {
      description:
        'Lumetri-class scope of the composed frame: waveform (exposure/levels), vectorscope ' +
        '(color cast/saturation), or histogram. Verify grades after color.basic / key.ultra edits.',
      inputSchema: {
        at: timeInput.describe('Time in seconds or {num,den}.'),
        kind: z.enum(['waveform', 'vectorscope', 'histogram']),
        width: z.number().int().min(160).max(1280).optional(),
        sequence: z
          .string()
          .optional()
          .describe(
            'Another timeline (sequence id or exact name) — analyze it WITHOUT opening it. ' +
              'get_project_summary lists every sequence. Omit for the one the user has open.',
          ),
      },
    },
    async (args) => callImage('get_scope', args, `${args.kind} scope`),
  );

  server.registerTool(
    'match_color',
    {
      description:
        'Lumetri colour match: measure a reference picture and a target clip and return the Basic ' +
        'Correction that moves the target towards the reference — {params, explain[]}. It does NOT ' +
        'change the timeline: apply the params with apply_edits add_effect type "color.basic" so the ' +
        'grade stays a normal, editable effect the user can nudge afterwards.',
      inputSchema: {
        clipId: z.string().describe('Clip to correct.'),
        referenceClipId: z.string().optional().describe('Reference clip on the timeline.'),
        referencePath: z.string().optional().describe('Reference image/video file (instead of a clip).'),
        atSeconds: z.number().optional(),
        referenceAtSeconds: z.number().optional(),
      },
    },
    (args) => call('match_color', args),
  );

  server.registerTool(
    'render_preview',
    {
      description: 'Render a small mp4 preview of a time range into exports/.',
      inputSchema: {
        start: timeInput,
        end: timeInput,
        width: z.number().int().positive().optional(),
        sequence: z
          .string()
          .optional()
          .describe(
            'Another timeline (sequence id or exact name) — preview it WITHOUT opening it. ' +
              'get_project_summary lists every sequence. Omit for the one the user has open.',
          ),
      },
    },
    (args) => call('render_preview', args),
  );

  server.registerTool(
    'start_export',
    {
      description:
        'Queue a full-quality export (with optional SRT sidecar). Returns a job id — poll ' +
        'get_job_status. Options mirror the app Export tab: crf or videoBitrateKbps, encoder ' +
        '(x264/h264_nvenc/hevc_nvenc/vp9), format (mp4/mov/mkv/webm), fps (+ fpsMode ' +
        '"interpolate" for optical-flow retiming), audio bitrate/rate/channels, and ' +
        'loudnessTargetLufs (-14 YouTube, -16 Apple Podcasts, -23 broadcast).',
      inputSchema: {
        fileName: z.string().optional(),
        crf: z.number().int().min(1).max(51).optional(),
        videoBitrateKbps: z.number().int().positive().optional(),
        encoder: z.enum(['x264', 'h264_nvenc', 'hevc_nvenc', 'vp9', 'prores', 'dnxhr', 'qtrle']).optional(),
        proresProfile: z.enum(['proxy', 'lt', 'standard', 'hq', '4444', '4444xq']).optional(),
        dnxhrProfile: z.enum(['lb', 'sq', 'hq', 'hqx', '444']).optional(),
        alpha: z.boolean().optional(),
        startTimecode: z.string().optional(),
        format: z.enum(['mp4', 'mov', 'mkv', 'webm']).optional(),
        fps: z.number().positive().optional(),
        fpsMode: z.enum(['duplicate', 'interpolate']).optional(),
        audioBitrateKbps: z.number().int().positive().optional(),
        audioSampleRate: z.number().int().positive().optional(),
        audioChannels: z.union([z.literal(1), z.literal(2)]).optional(),
        loudnessTargetLufs: z
          .number()
          .min(-40)
          .max(-5)
          .optional()
          .describe('Normalize the finished mix: -14 YouTube/Spotify, -16 Apple Podcasts, -23 EBU R128 broadcast.'),
        loudnessTruePeakDb: z.number().min(-9).max(0).optional().describe('True-peak ceiling in dBTP (default -1.0).'),
        writeSrt: z.boolean().optional(),
        burnCaptions: z.boolean().optional(),
        overwrite: z.boolean().optional(),
        sequence: z
          .string()
          .optional()
          .describe(
            'Another timeline (sequence id or exact name) — export it WITHOUT opening it. ' +
              'get_project_summary lists every sequence. Omit for the one the user has open.',
          ),
      },
    },
    (args) => call('start_export', args),
  );

  server.registerTool(
    'export_otio',
    {
      description:
        'Export the shared timeline as OpenTimelineIO (.otio) for a DaVinci Resolve / Premiere ' +
        'handoff. Synchronous — the path comes back immediately, no job to poll. ' +
        'EXPORT ONLY, NOT A ROUND TRIP. The result carries `dropped[]`: every class of thing OTIO ' +
        'cannot hold (all effects and grades, keyframe animations, captions, crop/mask/blend/volume, ' +
        'non-dissolve transitions, virtual text/shape layers). RELAY THAT LIST to whoever receives ' +
        'the file — it is as much the deliverable as the .otio. Send an SRT alongside (start_export ' +
        'writeSrt) when the words matter. The file is uniquified, never overwritten.',
      inputSchema: {
        fileName: z.string().optional().describe('Plain file name inside exports/ (default timeline.otio).'),
        rate: z
          .number()
          .positive()
          .optional()
          .describe('Timebase (default: sequence fps). 1000 keeps millisecond cuts exact but is not a frame rate.'),
        sequence: z
          .string()
          .optional()
          .describe(
            'Another timeline (sequence id or exact name) — hand off it WITHOUT opening it. ' +
              'get_project_summary lists every sequence. Omit for the one the user has open.',
          ),
      },
    },
    async (args) => {
      const result = await call('export_otio', args);
      if (result.isError) return result;
      const first = result.content[0];
      if (first?.type !== 'text') return result;
      return text(formatOtioResult(JSON.parse(first.text) as OtioCommandResult));
    },
  );

  server.registerTool(
    'get_job_status',
    { description: 'Progress of an export/transcription job.', inputSchema: { jobId: z.string() } },
    (args) => call('get_job_status', args),
  );

  server.registerTool(
    'snapshot_project',
    { description: 'Take a named snapshot of the project state.', inputSchema: { label: z.string() } },
    (args) => call('snapshot_project', args),
  );

  server.registerTool(
    'restore_snapshot',
    { description: 'Restore a snapshot by id (itself undoable).', inputSchema: { snapshotId: z.string() } },
    (args) => call('restore_snapshot', args),
  );

  server.registerTool(
    'undo',
    { description: 'Undo the last change to the shared timeline.', inputSchema: {} },
    () => call('undo', {}),
  );

  server.registerTool(
    'get_history',
    { description: 'Recent edit history entries.', inputSchema: {} },
    () => call('get_history', {}),
  );

  server.registerTool(
    'analyze_sync',
    {
      description:
        'MULTICAM SYNC BY EAR: line up several recordings of the same moment and return where each ' +
        'one goes. No timecode needed — it correlates energy envelopes, so different microphones ' +
        'and levels still agree. The FIRST media id is the reference and sits at 0; a NEGATIVE ' +
        'offset means that camera was already rolling. Low-confidence angles are named in ' +
        '`warnings`. Changes nothing: feed the offsets to apply_edits { op: "create_multicam" }.',
      inputSchema: {
        mediaIds: z.array(z.string()).min(2).describe('Two or more media ids; the first is the reference.'),
        maxSeconds: z.number().min(1).optional().describe('Seconds of each file to listen to (default 600).'),
        maxOffsetSeconds: z.number().min(0).optional().describe('Rule out offsets bigger than this.'),
      },
    },
    (args) => call('analyze_sync', args),
  );

  server.registerTool(
    'describe_capabilities',
    {
      description:
        'WHAT THE CONNECTED APP CAN DO — call this before using an effect you have not used here ' +
        'before. Effects are not tools (a 60-entry tool list is unusable); they are ' +
        'apply_edits { op: "add_effect", type } plus set_effect_params, so this is the only way to ' +
        'learn which types exist and what params they take, with ranges, defaults and units. Also ' +
        'reports what is real ON THAT MACHINE: installed models, whether ffmpeg is the bundled ' +
        'build, which encoders exist, whether the Python worker is importable, whether a ' +
        'Devanagari face is available. Each param carries an exportLane: "sendcmd"/"expression" ' +
        'animate exactly per frame on export, "baked" takes the clip-midpoint value and the export ' +
        'warns by name.',
      inputSchema: {
        section: z
          .enum(['effects', 'transitions', 'trackMatteModes', 'blendModes', 'captionStyles', 'shapes', 'color', 'machine'])
          .optional()
          .describe('Omit for everything. Ask for one section to keep the reply small.'),
        category: z
          .string()
          .optional()
          .describe('Effects only: color | key | transform | text | shape | generate | audio.'),
        detail: z.enum(['summary', 'full']).optional(),
      },
    },
    // Straight through to the app's own command — the live proxy must never
    // compose an answer of its own, or the two modes would disagree about what
    // the SAME machine can do.
    (args) => call('describe_capabilities', args),
  );

  server.registerTool(
    'check_health',
    {
      description: 'Health of the connected Sangam app: ffmpeg/node versions, open project, ai-worker.',
      inputSchema: {},
    },
    () => call('check_health', {}),
  );

  server.registerTool(
    'estimate_ai_job',
    {
      description:
        'Time estimate for an AI job before running it — "enhance", "background" and "tts" support ' +
        'estimates. Returns {etaSeconds, backend, mode} (tts also speech/audioSeconds/words) without ' +
        'doing any work. mediaId is required except for "tts", which has no input media.',
      inputSchema: {
        kind: z.enum(['enhance', 'background', 'tts']),
        mediaId: z.string().optional(),
        params: z.record(z.string(), z.unknown()).optional(),
      },
    },
    (args) => call('estimate_ai_job', args),
  );

  server.registerTool(
    'enhance_media',
    {
      description:
        'Queue Enhance & Smooth (fps smoothing 60/90, denoise, or 2x upscale) on a media item. Job id — ' +
        'poll get_job_status; success auto-imports the enhanced clip as new media (result.newMediaId).',
      inputSchema: {
        mediaId: z.string(),
        mode: z.enum(['smooth60', 'smooth90', 'denoise', 'upscale2x']).optional().describe('Default smooth60.'),
      },
    },
    (args) =>
      call('run_ai_job', { kind: 'enhance', mediaId: args.mediaId, params: { mode: args.mode ?? 'smooth60' } }),
  );

  server.registerTool(
    'enhance_voice',
    {
      description:
        'Queue voice cleanup (denoise + loudness normalize) on a media item. Job id — poll get_job_status; ' +
        'success auto-imports the cleaned clip as new media (result.newMediaId).',
      inputSchema: {
        mediaId: z.string(),
        profile: z.enum(['clean', 'podcast']).optional().describe('Default clean.'),
        targetLufs: z.number().optional().describe('Default -14.'),
      },
    },
    (args) =>
      call('run_ai_job', {
        kind: 'voice',
        mediaId: args.mediaId,
        params: {
          profile: args.profile ?? 'clean',
          ...(args.targetLufs !== undefined ? { targetLufs: args.targetLufs } : {}),
        },
      }),
  );

  server.registerTool(
    'auto_reframe',
    {
      description:
        'Queue an aspect-ratio reframe (9x16 / 1x1 / 4x5) on a media item. Job id — poll get_job_status; ' +
        'success auto-imports the reframed clip as new media (result.newMediaId).',
      inputSchema: {
        mediaId: z.string(),
        target: z.enum(['9x16', '1x1', '4x5']).optional().describe('Default 9x16.'),
        strategy: z.enum(['auto', 'center']).optional().describe('Default auto (face-tracked when available).'),
      },
    },
    (args) =>
      call('run_ai_job', {
        kind: 'reframe',
        mediaId: args.mediaId,
        params: { target: args.target ?? '9x16', strategy: args.strategy ?? 'auto' },
      }),
  );

  server.registerTool(
    'remove_background',
    {
      description:
        'Queue AI background removal/blur/replace on a media item (no green screen). Modes: blur / color / ' +
        'remove (transparent WebM). result.backend says whether the real model or the mock matte ran. ' +
        'Job id — poll get_job_status; success auto-imports the output as new media.',
      inputSchema: {
        mediaId: z.string(),
        mode: z.enum(['remove', 'blur', 'color']).optional().describe('Default blur.'),
        bgColor: z.string().optional().describe('0xRRGGBB for mode "color".'),
        blur: z.number().positive().optional().describe('Blur sigma for mode "blur" (default 25).'),
        model: z.enum(['best', 'fast']).optional().describe('best = BiRefNet quality; fast = u2netp, faster.'),
        stride: z.number().int().min(1).max(10).optional().describe('Matte every Nth frame, reuse between.'),
        autoBudget: z.number().positive().optional().describe('Seconds: auto-pick model+stride to fit this budget.'),
      },
    },
    (args) =>
      call('run_ai_job', {
        kind: 'background',
        mediaId: args.mediaId,
        params: {
          mode: args.mode ?? 'blur',
          ...(args.bgColor !== undefined ? { bgColor: args.bgColor } : {}),
          ...(args.blur !== undefined ? { blur: args.blur } : {}),
          ...(args.model !== undefined ? { model: args.model } : {}),
          ...(args.stride !== undefined ? { stride: args.stride } : {}),
          ...(args.autoBudget !== undefined ? { autoBudget: args.autoBudget } : {}),
        },
      }),
  );

  server.registerTool(
    'detect_beats',
    {
      description:
        'Queue beat detection (BPM + beat markers) on a media item. Job id — poll get_job_status; the ' +
        'result is JSON (bpm, beat times), not new media.',
      inputSchema: {
        mediaId: z.string(),
        minBpm: z.number().positive().optional(),
        maxBpm: z.number().positive().optional(),
      },
    },
    (args) =>
      call('run_ai_job', {
        kind: 'beats',
        mediaId: args.mediaId,
        params: {
          ...(args.minBpm !== undefined ? { minBpm: args.minBpm } : {}),
          ...(args.maxBpm !== undefined ? { maxBpm: args.maxBpm } : {}),
        },
      }),
  );

  server.registerTool(
    'find_viral_clips',
    {
      description:
        'Queue viral-moment scoring on a media item — transcript → heuristic scoring → ranked clip ' +
        'candidates [{start, dur, score, reason, title}] in SOURCE-media seconds. Omit words to ' +
        'auto-transcribe first. Job id — poll get_job_status; the result is JSON, not new media.',
      inputSchema: {
        mediaId: z.string(),
        words: z.array(aiWord).optional().describe('Pre-transcribed words; omit to auto-transcribe.'),
        count: z.number().int().positive().optional(),
        minDur: z.number().positive().optional(),
        maxDur: z.number().positive().optional(),
      },
    },
    (args) =>
      call('run_ai_job', {
        kind: 'clips',
        mediaId: args.mediaId,
        params: {
          ...(args.words !== undefined ? { words: args.words } : {}),
          ...(args.count !== undefined ? { count: args.count } : {}),
          ...(args.minDur !== undefined ? { minDur: args.minDur } : {}),
          ...(args.maxDur !== undefined ? { maxDur: args.maxDur } : {}),
        },
      }),
  );

  server.registerTool(
    'tts_voiceover',
    {
      description:
        'Synthesize a local voiceover from a script (Kokoro, Apache-2.0 — Hindi and English voices: ' +
        'hi_female default, hi_male, en_female, en_male). Check estimate_ai_job kind "tts" first: when ' +
        'the model is not installed the fallback emits word-shaped TONE BURSTS, not speech (result ' +
        'speech:false + note). Job id — poll get_job_status; success auto-imports the WAV as new media ' +
        '(result.newMediaId, result.durationSeconds). It is NOT on the timeline: place it with ' +
        'apply_edits add_clip on an audio track (add_track kind "audio" first if there is none).',
      inputSchema: {
        text: z.string().optional().describe('The script to speak (or textFile).'),
        textFile: z.string().optional().describe('Read the script from this UTF-8 file on the app machine.'),
        voice: z.enum(['hi_female', 'hi_male', 'en_female', 'en_male']).optional().describe('Default hi_female.'),
        speed: z.number().min(0.5).max(2).optional().describe('Speaking rate, default 1.'),
        backend: z.enum(['auto', 'kokoro', 'mock']).optional().describe('Default auto.'),
      },
    },
    (args) =>
      call('run_ai_job', {
        kind: 'tts',
        params: {
          ...(args.text !== undefined ? { text: args.text } : {}),
          ...(args.textFile !== undefined ? { textFile: args.textFile } : {}),
          ...(args.voice !== undefined ? { voice: args.voice } : {}),
          ...(args.speed !== undefined ? { speed: args.speed } : {}),
          ...(args.backend !== undefined ? { backend: args.backend } : {}),
        },
      }),
  );

  server.registerTool(
    'find_filler_words',
    {
      description:
        "Queue Hinglish-aware filler and stutter detection over a media item's TRANSCRIPT (matlab, " +
        'yaar, umm, basically…, plus repeated words). Omit words to auto-transcribe first. Job id — poll ' +
        'get_job_status; the result is JSON: `fillers` [{index, text, reason "filler"|"stutter", start, ' +
        'dur}] in SOURCE-media seconds and merged `ranges`. NOTHING IS CUT — show the user what would go, ' +
        'then apply the cuts with apply_edits once they agree. Ambiguous markers (to, so, na, right…) ' +
        'need a pause around them unless aggressive=true.',
      inputSchema: {
        mediaId: z.string(),
        words: z.array(aiWord).optional().describe('Pre-transcribed words; omit to auto-transcribe.'),
        aggressive: z.boolean().optional(),
        gap: z.number().positive().optional().describe('Pause (s) marking an ambiguous word as filler; default 0.18.'),
        includeStutters: z.boolean().optional().describe('Default true.'),
        extra: z.array(z.string()).optional(),
        keep: z.array(z.string()).optional(),
      },
    },
    (args) =>
      call('run_ai_job', {
        kind: 'fillers',
        mediaId: args.mediaId,
        params: {
          ...(args.words !== undefined ? { words: args.words } : {}),
          ...(args.aggressive !== undefined ? { aggressive: args.aggressive } : {}),
          ...(args.gap !== undefined ? { gap: args.gap } : {}),
          ...(args.includeStutters !== undefined ? { includeStutters: args.includeStutters } : {}),
          ...(args.extra !== undefined ? { extra: args.extra } : {}),
          ...(args.keep !== undefined ? { keep: args.keep } : {}),
        },
      }),
  );

  server.registerTool(
    'run_script',
    {
      description:
        'ESCAPE HATCH, OFF BY DEFAULT PER PROJECT (Doc 02 §6.1). Runs an ordered list of ' +
        'allow-listed COMMAND-API steps in one round trip — not shell, not JavaScript, nothing ' +
        'that reaches the filesystem or the network. Each step is {cmd, args, as?}; a later step ' +
        'may reference an earlier result with ${0.results.0.created.0} (or ${label.path} via ' +
        '"as"), which is how add_track-then-add_clip fits in ONE call despite ids being minted at ' +
        'apply time. For the long tail (dozens of imports, a per-clip pass over a long sequence), ' +
        'never for something a single tool already does. It grants no capability the ordinary ' +
        'tools lack — it only composes them — and no command it can run deletes or overwrites ' +
        'source media. Allow-list: ' +
        [...HOST_SCRIPT_COMMANDS].sort().join(', ') +
        '. If the project has not enabled it, the refusal says exactly what a human must write; do ' +
        'NOT try to write that file yourself. Stops at the first failing step and reports how far ' +
        'it got.',
      inputSchema: {
        steps: z
          .array(
            z.object({
              cmd: z.string().describe('Allow-listed command name.'),
              args: z.record(z.string(), z.unknown()).optional().describe('JSON args; may contain ${ref} references.'),
              as: z.string().optional().describe('Label this step for later ${label.path} references.'),
            }),
          )
          .min(1),
        description: z.string().optional().describe('Human-readable description for history.'),
      },
    },
    (args) => call('run_script', args),
  );

  registerRecipePrompts(server, 'live');

  return server;
}
