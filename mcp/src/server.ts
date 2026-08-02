/**
 * The Sangam MCP server (stdio). Claude drives the editor through these tools
 * and SEES its work via rendered frames — tools that change the picture can
 * return the picture (Doc 02 §6).
 *
 * One ProjectSession is active at a time; create_project / open_project switch
 * it. Set SANGAM_PROJECT_DIR to auto-open a project on launch (used by the
 * MCPB user_config).
 */

import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  ColorMatchError,
  DocumentError,
  TemplateError,
  applySgfxRuntime,
  findRelinkCandidates,
  mediaOnline,
  sourceTimecodeAt,
  ffmpegBin,
  ffprobeBin,
  cuesToWords,
  matchClipColor,
  otioDurationSeconds,
  parseSubtitles,
  SubtitleError,
  remapWordsToTimeline,
  sequenceDuration,
  summarizeTimeline,
  writeOtio,
  type ContactSheetRequest,
  type FrameRequest,
} from '@sangam/engine';
import {
  activeSequence,
  rt,
  sequenceOrActive,
  toSeconds,
  type Clip,
  type MediaItem,
  type ProjectSettings,
  type SangamDocument,
} from '@sangam/formats';
import {
  AiJobError,
  estimateAiJob,
  runAiJob,
  type AiJobParams,
} from './ai-jobs.js';
import { commandFirstLine } from './ffmpeg.js';
import { catalogueSections, wantsMachine } from './capabilities.js';
import type { Job } from './jobs.js';
import { formatOtioResult } from './otio-report.js';
import { captionStyleInput, captionWordInput, editOpInput, toEditOp, type EditOpInput } from './ops-schema.js';
import { registerRecipePrompts } from './prompts.js';
import { MediaVisionError, ProjectSession, UrlImportError } from './project-session.js';
import {
  ScriptError,
  disabledRefusal,
  readScriptPermission,
  runScriptSteps,
} from './run-script.js';
import { TemplateStoreError, resolveOps } from './templates.js';
import { timeInput, toRational, type TimeInput } from './time-input.js';
import { aiWorkerSrc, pythonBin, aiWorkerAvailable } from './transcribe.js';

let session: ProjectSession | null = null;

function requireSession(): ProjectSession {
  if (!session) {
    throw new Error('no active project — call create_project or open_project first');
  }
  return session;
}

function jsonResult(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

function errorResult(value: unknown): CallToolResult {
  return {
    content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
    isError: true,
  };
}

function imageResult(png: Buffer, caption: string): CallToolResult {
  return {
    content: [
      { type: 'image', data: png.toString('base64'), mimeType: 'image/png' },
      { type: 'text', text: caption },
    ],
  };
}

/** Uniform error envelope: thrown errors become isError results, never crashes. */
function guarded<Args>(fn: (args: Args) => Promise<CallToolResult>): (args: Args) => Promise<CallToolResult> {
  return async (args: Args) => {
    try {
      return await fn(args);
    } catch (err) {
      if (err instanceof DocumentError) {
        return errorResult({ message: err.message, issues: err.issues });
      }
      if (err instanceof AiJobError) {
        return errorResult({ code: err.code, message: err.message });
      }
      if (err instanceof TemplateStoreError) {
        return errorResult({
          code: err.code,
          message: err.message,
          ...(err.issues.length > 0 ? { issues: err.issues } : {}),
        });
      }
      if (err instanceof TemplateError) {
        return errorResult({ code: 'template.invalid', message: err.message, issues: err.issues });
      }
      if (err instanceof UrlImportError) {
        return errorResult({ code: err.code, message: err.message });
      }
      if (err instanceof MediaVisionError || err instanceof ScriptError) {
        return errorResult({ code: err.code, message: err.message, ...('detail' in err ? err.detail : {}) });
      }
      return errorResult(err instanceof Error ? err.message : String(err));
    }
  };
}

/** run_ai_job-style result: job id + note to poll, same shape start_export returns. */
function aiJobResult(job: Job): CallToolResult {
  return jsonResult({ ok: true, jobId: job.id, kind: job.kind, state: job.state, note: 'poll get_job_status' });
}

const aiWordSchema = z.object({
  text: z.string(),
  start: z.number().describe('Seconds.'),
  dur: z.number().describe('Seconds.'),
  line: z.number().int().min(0).optional(),
});

const round3 = (n: number): number => Math.round(n * 1000) / 1000;

function mediaSummary(item: MediaItem): Record<string, unknown> {
  return {
    id: item.id,
    path: item.path,
    kind: item.kind,
    durationSeconds: round3(toSeconds(item.dur)),
    width: item.width ?? null,
    height: item.height ?? null,
    fps: item.fps ? `${item.fps.num}/${item.fps.den}` : null,
    hasAudio: item.hasAudio,
  };
}

function clipDetail(clip: Clip, media?: MediaItem): Record<string, unknown> {
  return {
    id: clip.id,
    track: clip.track,
    media: clip.media,
    start: clip.start,
    startSeconds: round3(toSeconds(clip.start)),
    in: clip.in,
    inSeconds: round3(toSeconds(clip.in)),
    dur: clip.dur,
    durationSeconds: round3(toSeconds(clip.dur)),
    endSeconds: round3(toSeconds(clip.start) + toSeconds(clip.dur)),
    speed: `${clip.speed.num}/${clip.speed.den}`,
    volume: clip.volume,
    crop: clip.crop ?? null,
    // Null rather than omitted: an agent reading a clip whose picture is cut
    // by another layer must be TOLD, and an absent key reads as "not asked"
    // rather than "not cut".
    trackMatte: clip.trackMatte ?? null,
    // WHICH FRAME OF THE ORIGINAL this is — the question a client's note, a
    // chapter list and a colourist's conform are all asking. Absent when the
    // source carries no timecode, which is most consumer footage; inventing
    // 00:00:00:00 would be indistinguishable from a real one.
    ...(media !== undefined
      ? (() => {
          const tc = sourceTimecodeAt(media, clip.in);
          return tc !== undefined ? { sourceTimecodeIn: tc } : {};
        })()
      : {}),
    fx: clip.fx,
  };
}

function timelineDetail(doc: SangamDocument, sequence?: string): Record<string, unknown> {
  const seq = sequenceOrActive(doc, sequence);
  return {
    summary: summarizeTimeline(doc, sequence !== undefined ? { sequence } : undefined),
    // Track FLAGS are the summary's job — it already carries muted, locked,
    // solo and targeted. Re-listing them here was a second copy that went
    // stale the moment solo and targeting landed, so this level adds only
    // what the summary omits: the per-clip detail.
    tracks: seq.tracks.map((track) => ({
      id: track.id,
      kind: track.kind,
      name: track.name,
      clips: track.clips
        .map((cid) => doc.clips[cid])
        .filter((c): c is Clip => c !== undefined)
        .map((c) => clipDetail(c, doc.media[c.media])),
    })),
    captionTracks: seq.captionTracks.map((cap) => ({
      id: cap.id,
      style: cap.style,
      lang: cap.lang,
      verticalPosition: cap.verticalPosition,
      wordCount: cap.items.length,
      firstWords: cap.items.slice(0, 8).map((w) => w.text).join(' '),
    })),
  };
}

const TIME_DESC = 'Time as plain seconds (e.g. 1.5) or an exact rational {num, den} in seconds.';

export function createServer(): McpServer {
  const server = new McpServer(
    { name: 'sangam', version: '0.0.1' },
    {
      instructions:
        'Sangam is an AI-native video editor; you edit a .sangam timeline through these tools and ' +
        'verify visually. Typical loop: create_project/open_project → import_media → ' +
        'get_project_summary → apply_edits → LOOK at the result (get_frame / get_contact_sheet / ' +
        'diff_frames) → render_preview or start_export. Token budget: prefer get_contact_sheet for ' +
        'surveys, single get_frame for precision, draft quality + small widths while iterating. ' +
        'All times accept plain seconds or exact {num, den} rationals; outputs report seconds.',
    },
  );

  server.registerTool(
    'create_project',
    {
      description:
        'Create a new Sangam project: <directory>/{project.sangam, media/, cache/, exports/} with an ' +
        'empty timeline (defaults 1080x1920 @ 30 fps, 48 kHz) and make it the active project. Pass an ' +
        'absolute directory path. Refuses to overwrite an existing project.sangam. If you pass ' +
        'width/height the frame size is FIXED; if you omit them the first clip you place sets the ' +
        'format, the way an NLE does.',
      inputSchema: {
        directory: z.string().describe('Project directory (absolute path preferred); created if missing.'),
        name: z.string().describe('Human-readable project name.'),
        width: z.number().int().positive().optional().describe('Frame width in px (default 1080).'),
        height: z.number().int().positive().optional().describe('Frame height in px (default 1920).'),
        fps: timeInput.optional().describe('Frame rate, e.g. 30 or {num: 30000, den: 1001} (default 30).'),
      },
    },
    guarded(
      async (args: {
        directory: string;
        name: string;
        width?: number | undefined;
        height?: number | undefined;
        fps?: TimeInput | undefined;
      }) => {
        const settings: ProjectSettings = {
          width: args.width ?? 1080,
          height: args.height ?? 1920,
          fps: args.fps !== undefined ? toRational(args.fps) : rt(30, 1),
          sampleRate: 48000,
        };
        // Passing a frame size NAMES the format, so the first imported clip
        // must not replace it (Sequence.autoConform). Taking the default keeps
        // the NLE behaviour of adopting the footage.
        const named = args.width !== undefined || args.height !== undefined;
        session = await ProjectSession.create(args.directory, args.name, settings, {
          ...(named ? { autoConform: false } : {}),
        });
        return jsonResult({
          ok: true,
          projectPath: session.projectPath,
          name: args.name,
          settings: { ...settings, fps: `${settings.fps.num}/${settings.fps.den}` },
          note: 'project created and active',
        });
      },
    ),
  );

  server.registerTool(
    'open_project',
    {
      description:
        'Open an existing project directory (must contain project.sangam) and make it the active project.',
      inputSchema: { directory: z.string().describe('Project directory containing project.sangam.') },
    },
    guarded(async (args: { directory: string }) => {
      session = await ProjectSession.open(args.directory);
      return jsonResult({
        ok: true,
        projectPath: session.projectPath,
        summary: summarizeTimeline(session.store.doc),
      });
    }),
  );

  server.registerTool(
    'get_project_summary',
    {
      description:
        'Compact JSON summary of ONE timeline (settings, duration, per-track clip list, caption ' +
        'tracks) plus a one-line index of EVERY sequence in the project. Cheapest orientation call — ' +
        'read this before deciding what to inspect in detail. Defaults to the sequence currently ' +
        'open; pass `sequence` to describe another without switching to it.',
      inputSchema: { sequence: z.string().optional().describe('Which timeline (sequence id or exact name). Omit for the one currently open — get_project_summary lists every sequence.') },
    },
    guarded(async (args: { sequence?: string | undefined }) =>
      jsonResult(
        summarizeTimeline(
          requireSession().store.doc,
          args.sequence !== undefined ? { sequence: args.sequence } : undefined,
        ),
      ),
    ),
  );

  server.registerTool(
    'get_timeline',
    {
      description:
        'Timeline summary PLUS full per-clip detail (exact rational times with seconds equivalents, ' +
        'volume, crop, effects). Heavier than get_project_summary; use it when you need exact clip ' +
        'geometry to compute an edit. One sequence at a time — pass `sequence` for another.',
      inputSchema: { sequence: z.string().optional().describe('Which timeline (sequence id or exact name). Omit for the one currently open — get_project_summary lists every sequence.') },
    },
    guarded(async (args: { sequence?: string | undefined }) =>
      jsonResult(timelineDetail(requireSession().store.doc, args.sequence)),
    ),
  );

  server.registerTool(
    'get_clip',
    {
      description: 'Full JSON for one clip plus its media info.',
      inputSchema: { clipId: z.string().describe('Stable clip id, e.g. "c_abc123".') },
    },
    guarded(async (args: { clipId: string }) => {
      const s = requireSession();
      const clip = s.store.doc.clips[args.clipId];
      if (!clip) return errorResult(`unknown clip ${args.clipId} — call get_project_summary`);
      const media = s.store.doc.media[clip.media];
      return jsonResult({ clip: clipDetail(clip, media), media: media ? mediaSummary(media) : null });
    }),
  );

  server.registerTool(
    'list_media',
    {
      description:
        'All imported media: id, path, kind, duration, dimensions, fps, hasAudio — and ONLINE, ' +
        'which is whether the file is still where the project thinks it is. A renamed folder, a ' +
        'new drive letter or a hand-off without the footage leaves a project that opens fine and ' +
        'renders red MEDIA OFFLINE cards. Pass searchDir and the answer also carries ' +
        'relinkCandidates: files in that folder whose name matches a missing one, marked "exact" ' +
        '(same name AND size) or "name" (same name, different size — probably a re-encode, so say ' +
        'so before using it). Fix with apply_edits { op: "relink_media", media, path }.',
      inputSchema: {
        searchDir: z
          .string()
          .optional()
          .describe('Folder to search for replacements. Omit to skip the search entirely.'),
      },
    },
    guarded(async (args: { searchDir?: string | undefined } | undefined) => {
      // `args` really can be undefined: a client calling this tool with no
      // arguments at all sends none, and reading `.searchDir` off undefined
      // throws inside `guarded`, which then reports it as whatever error came
      // out — a confusing message for a call that was perfectly valid.
      const searchDir = args?.searchDir;
      const doc = requireSession().store.doc;
      const media = Object.values(doc.media).map((item) => ({
        ...mediaSummary(item),
        online: mediaOnline(item),
      }));
      const offline = media.filter((m) => !m.online);
      return jsonResult({
        media,
        offlineCount: offline.length,
        ...(searchDir !== undefined && searchDir !== ''
          ? { relinkCandidates: findRelinkCandidates(doc, searchDir) }
          : {}),
      });
    }),
  );

  server.registerTool(
    'get_selection',
    {
      description:
        'What the USER currently has selected and where their playhead is — so "make THIS clip ' +
        'brighter" can be resolved. IMPORTANT: this standalone server has no UI attached, so there ' +
        'is no selection and no playhead here; it answers hasSelection:false and says why rather ' +
        'than inventing one. Address clips by id from get_project_summary / get_timeline instead. ' +
        '(Run the MCP server with SANGAM_CONNECT_URL pointed at a running Sangam app to read the ' +
        "user's real selection.)",
    },
    guarded(async () => {
      const s = requireSession();
      return jsonResult({
        hasSelection: false,
        mode: 'standalone',
        selectedClipIds: [],
        playheadSeconds: null,
        project: s.directory,
        note:
          'no UI is attached to this server (standalone mode), so there is nothing selected and no ' +
          'playhead. Ask the user which clip they mean, or pick it from get_timeline.',
      });
    }),
  );

  server.registerTool(
    'import_media',
    {
      description:
        'Probe a video/audio/image file (ffprobe) and add it to the project media pool. copy=true first ' +
        'copies the file into the project media/ directory (source files are never modified or ' +
        'overwritten). Returns the new media id and probe info.',
      inputSchema: {
        path: z.string().describe('Path to the source file (absolute preferred).'),
        copy: z.boolean().optional().describe('Copy the file into media/ first (default false).'),
      },
    },
    guarded(async (args: { path: string; copy?: boolean | undefined }) => {
      const s = requireSession();
      const { id, item } = await s.importMedia(args.path, args.copy ?? false);
      return jsonResult({ ok: true, mediaId: id, media: mediaSummary(item) });
    }),
  );

  server.registerTool(
    'import_media_from_url',
    {
      description:
        'Download an https URL into the project and add it to the media pool — the way GENERATED and ' +
        'STOCK assets reach the bin (Doc 01 §6). Use it to land an image, SVG, b-roll still, music bed ' +
        'or voiceover you produced with your own image/audio tools: they hand you a URL, this turns it ' +
        'into ordinary project media you can then place with apply_edits. Worked loop: get_frame at the ' +
        'moment you want → your own image tool makes/upscales a still from it → import_media_from_url ' +
        'on the result → apply_edits add_clip → get_frame to LOOK at it. ' +
        'REFUSALS ARE DELIBERATE, do not work around them: https only (url.scheme), no ' +
        'loopback/private/LAN addresses at any redirect hop (url.blocked_host), no credentials in the ' +
        'URL (url.credentials), a byte cap enforced while streaming (url.too_large), a wall clock ' +
        '(url.timeout). The Content-Type is only a hint — ffprobe decides what the bytes are, and ' +
        'non-media downloads are discarded (url.not_media). The file name is derived and sanitized ' +
        'here, never taken from the server. Nothing is overwritten: the name is uniquified in media/.',
      inputSchema: {
        url: z.string().describe('Absolute https:// URL of the file to import.'),
        fileName: z
          .string()
          .optional()
          .describe('Preferred name for the bin (sanitized; the extension is chosen from the content).'),
        maxBytes: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Byte cap enforced during the download. Default 512 MB, ceiling 5 GB.'),
        timeoutMs: z.number().int().positive().optional().describe('Whole-download wall clock. Default 120000.'),
      },
    },
    guarded(
      async (args: {
        url: string;
        fileName?: string | undefined;
        maxBytes?: number | undefined;
        timeoutMs?: number | undefined;
      }) => {
        const s = requireSession();
        const options: { fileName?: string; maxBytes?: number; timeoutMs?: number } = {};
        if (args.fileName !== undefined) options.fileName = args.fileName;
        if (args.maxBytes !== undefined) options.maxBytes = args.maxBytes;
        if (args.timeoutMs !== undefined) options.timeoutMs = args.timeoutMs;
        const res = await s.importMediaFromUrl(args.url, options);
        return jsonResult({
          ok: true,
          mediaId: res.id,
          media: mediaSummary(res.item),
          fileName: res.fileName,
          bytes: res.bytes,
          contentType: res.contentType,
          finalUrl: res.finalUrl,
          ...(res.redirects.length > 0 ? { redirects: res.redirects } : {}),
        });
      },
    ),
  );

  server.registerTool(
    'apply_edits',
    {
      description:
        'Apply a transactional batch of edit ops. Ops address entities by stable ID (never index); all ' +
        `times accept seconds or {num,den}. The project auto-snapshots BEFORE the batch (restore_snapshot ` +
        'reverts it) and auto-saves after. On failure NOTHING is applied and machine-readable issues are ' +
        'returned so you can fix the batch. Pass verify=<time> to also receive a rendered frame of the ' +
        'result at that time (draft, 640 wide). Op kinds: add_track, add_clip, move_clip, trim_clip, ' +
        'split_clip, delete_clip, slip_clip (shift the source window without moving the clip), ' +
        'slide_clip (move the clip; touching neighbors\' edges follow, track duration unchanged), ' +
        'ramp_speed (piecewise speed ramp: segments [{speed, dur}] read the source continuously; ripple default true), ' +
        'add_adjustment_clip (adjustment layer on a video track: its add_effect fx apply to everything below), ' +
        'add_text_clip (title layer: text + fontSize/color/x/y; animate it with set_animation or a transform effect), ' +
        'add_shape_clip (shape layer: rectangle|ellipse|polygon|star; fill/stroke colour, per-corner ' +
        'radius, size, position, rotation, opacity, star inner radius), ' +
        'add_text_animator (After Effects per-character animation on a text layer: a RANGE SELECTOR — ' +
        'selectorStart/End/Offset, selectorUnits characters|percent, selectorShape square|ramp_up|' +
        'ramp_down|triangle|smooth, selectorEaseHigh/Low — scales the animator\'s property deltas ' +
        '(x, y, scale, rotation, opacity, tracking, fillColor) per character. Keyframe selectorOffset ' +
        'or selectorStart with set_animation and the text flies in character by character), ' +
        'add_kinetic_captions (word-timestamped words become REAL per-word text layers with animators, ' +
        'still editable afterwards; styles kinetic_word_pop|kinetic_typewriter|kinetic_rise — the eight ' +
        'ASS caption styles stay on add_caption_track), ' +
        'set_animation (keyframe an effect param: keyframes [{t (CLIP-relative seconds), value, ease}]; ' +
        'ease hold|linear|ease_in|ease_out|ease_in_out|bezier) and remove_animation, ' +
        'set_clip_props, add_effect, set_effect_params (REPLACES the params — pass merge:true to ' +
        'write only the ones you name), remove_effect, ' +
        'set_param_link (the RIG: drive one effect param from a control.* effect, ' +
        'driven = control * scale + offset. Add a control with add_effect { type: "control.number" ' +
        '| "control.color" | "control.checkbox" | "control.point" } — they draw nothing and exist ' +
        'to be linked from, so one knob moves many layers. Keyframe the CONTROL and everything ' +
        'wired to it animates together; from:null unlinks and the param\'s own stored value comes ' +
        'back. Every control in a design becomes a template slot when you save a .sgt), ' +
        'add_transition/set_transition/remove_transition (20 kinds on cuts, dur centered), ' +
        'set_track_props (the MIXER as well as mute/solo/lock/target: gainDb is the track FADER in ' +
        'decibels — note the unit, a clip’s own volume is a linear multiplier — pan -100..100, ' +
        'fx an array of audio.* effect ids applied to the WHOLE track before its fader, and ' +
        'output the id of a submix to route into (add_track { kind: "audio", bus: true }) or null ' +
        'for the master. Put one compressor on a dialogue bus instead of on three tracks. Audio ' +
        'effect types: "audio.gain" (dB, the only KEYFRAMABLE one), "audio.eq" (highPass + low/mid/' +
        'high shelves with midFreq/midQ), "audio.compressor" (threshold in dB, ratio, attack, ' +
        'release, makeup, knee), "audio.limiter" (ceiling in dB), "audio.pan" (-100..100, ' +
        'constant power). Everything but audio.gain is baked at the clip midpoint and says so), ' +
        'duck_audio (dialogue-aware music ducking: pass the speech ranges in SEQUENCE time — the ' +
        'transcript remapped through the cuts, or the complement of a silence pass — and it writes an ' +
        'audio.gain effect plus an ordinary EDITABLE keyframe curve on the music clip; nothing is baked), ' +
        'instantiate_template (drop a .sgt design in at a time: pass template as its NAME/file name/id ' +
        'and the host loads it from <project>/templates/, values as slot key → text/colour/number/media ' +
        'id, tracks to aim lanes at existing tracks; an unknown name lists what is available), ' +
        'add_caption_track, set_caption_style, ' +
        'remove_caption_track. Renderable effect types for add_effect: "color.basic" ' +
        '(temperature/tint -100..100, exposure -5..5 stops, contrast/saturation -100..100), ' +
        '"color.lut" (path), "color.creative" (fadedFilm/sharpen/vibrance), "color.curves" ' +
        '(blacks/shadows/mids/highlights/whites), "color.hue_curves" (Hue vs Sat/Hue/Luma as six ' +
        'wheel nodes each: sat|hue|luma + R/Y/G/C/B/M, -100..100), "color.wheels" ' +
        '({shadow,mid,high}{R,G,B}), "color.hsl_secondary" (key hue/hueRange/satMin/satMax/' +
        'lumaMin/lumaMax/softness, refine denoise/blur, then temperature/tint/contrast/sharpen/' +
        'saturation on the keyed region only; showMask:true renders the matte so you can LOOK at ' +
        'the key), "color.vignette" (amount), and "key.ultra" — v1 (keyColor "#RRGGBB", ' +
        'tolerance/softness/spill 0..100) or the full Ultra Key model (Matte Generation ' +
        'transparency/highlight/shadow/tolerance/pedestal, Matte Cleanup choke/soften/contrast/' +
        'midPoint, Spill Suppression desaturate/range/spill/luma, output "composite"|"alpha"). ' +
        'Use match_color to derive color.basic params from a reference shot. Verify grades with ' +
        'get_scope and keys with get_frame.',
      inputSchema: {
        ops: z.array(editOpInput).min(1).describe('Edit operations, applied in order as one transaction.'),
        description: z.string().optional().describe('Human-readable batch description for history.'),
        batchId: z.string().optional().describe('Client id for idempotent retries of the same batch.'),
        verify: timeInput.optional().describe(`Render a frame of the result at this time. ${TIME_DESC}`),
      },
    },
    guarded(
      async (args: {
        ops: EditOpInput[];
        description?: string | undefined;
        batchId?: string | undefined;
        verify?: TimeInput | undefined;
      }) => {
        const s = requireSession();
        const options: { description?: string; batchId?: string } = {};
        if (args.description !== undefined) options.description = args.description;
        if (args.batchId !== undefined) options.batchId = args.batchId;
        // resolveOps loads an instantiate_template reference out of
        // <project>/templates/ before the batch reaches the engine.
        const { snapshotId, outcome } = await s.applyEdits(await resolveOps(args.ops, s.directory), options);
        if (!outcome.ok) {
          return errorResult({
            ok: false,
            failedOpIndex: outcome.failedOpIndex,
            issues: outcome.issues,
            autoSnapshotId: snapshotId,
          });
        }
        const content: CallToolResult['content'] = [
          {
            type: 'text',
            text: JSON.stringify({
              ok: true,
              autoSnapshotId: snapshotId,
              results: outcome.results,
              sequenceDurationSeconds: round3(
                toSeconds(sequenceDuration(s.store.doc, activeSequence(s.store.doc))),
              ),
            }),
          },
        ];
        if (args.verify !== undefined) {
          const frame = await s.renderer.renderFrame(s.store.doc, {
            at: toRational(args.verify),
            width: 640,
            quality: 'draft',
          });
          content.push({ type: 'image', data: frame.png.toString('base64'), mimeType: 'image/png' });
          content.push({
            type: 'text',
            text: `verify frame at ${frame.atSeconds.toFixed(3)}s (${frame.widthPx}x${frame.heightPx}, draft)`,
          });
        }
        return { content };
      },
    ),
  );

  server.registerTool(
    'transcribe',
    {
      description:
        'Word-level transcription of a media item via the local Python ai-worker (Hinglish-first: Hindi ' +
        'speech romanized, English kept English). Runs as a tracked job but returns words + stats when ' +
        'finished; word times are seconds you can pass straight to add_captions. Returns a structured ' +
        'error with install instructions if the ai-worker is not set up yet.',
      inputSchema: {
        mediaId: z.string().describe('Media id from import_media / list_media.'),
        backend: z.string().optional().describe('ASR backend (default "auto").'),
        langMode: z.string().optional().describe('Language mode (default "hinglish").'),
      },
    },
    guarded(
      async (args: { mediaId: string; backend?: string | undefined; langMode?: string | undefined }) => {
        const s = requireSession();
        const outcome = await s.transcribe(args.mediaId, args.backend ?? 'auto', args.langMode ?? 'hinglish');
        if (!outcome.ok) return errorResult(outcome);
        return jsonResult(outcome);
      },
    ),
  );

  server.registerTool(
    'add_captions',
    {
      description:
        'Create a caption track from word-timestamped words (e.g. transcribe output). Each word: ' +
        '{text, start, dur, line?} — times as seconds or {num,den}; words sharing a line index render ' +
        'together. Default style karaoke_fill, lang hi-Latn. Auto-snapshots and auto-saves like apply_edits. ' +
        'IMPORTANT: transcribe output carries SOURCE-media times; when the timeline is an edit (cuts, ' +
        'trims, speed), pass remapFromMedia with that media id so words are remapped through the clips — ' +
        'words in removed material are dropped and survivors land where their footage actually plays.',
      inputSchema: {
        words: z.array(captionWordInput).min(1),
        style: captionStyleInput.optional().describe('Caption style (default karaoke_fill).'),
        lang: z.string().optional().describe('BCP-47 language, e.g. "hi-Latn", "en" (default hi-Latn).'),
        verticalPosition: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .describe('Vertical anchor, 0 top .. 1 bottom (default 0.82).'),
        remapFromMedia: z
          .string()
          .optional()
          .describe(
            'Media id whose SOURCE times the words carry (i.e. transcribe output). Remaps word times ' +
              'through the placed clips of that media before creating the track.',
          ),
      },
    },
    guarded(
      async (args: {
        words: Array<z.infer<typeof captionWordInput>>;
        style?: z.infer<typeof captionStyleInput> | undefined;
        lang?: string | undefined;
        verticalPosition?: number | undefined;
        remapFromMedia?: string | undefined;
      }) => {
        const s = requireSession();
        let items = args.words.map((w) => ({
          text: w.text,
          start: toRational(w.start),
          dur: toRational(w.dur),
          line: w.line ?? 0,
        }));
        let dropped = 0;
        if (args.remapFromMedia !== undefined) {
          const before = items.length;
          items = remapWordsToTimeline(s.store.doc, args.remapFromMedia, items);
          dropped = before - items.length;
        }
        if (items.length === 0) {
          return errorResult({
            ok: false,
            issues: [
              {
                code: 'captions.no_words_on_timeline',
                path: `/media/${args.remapFromMedia ?? ''}`,
                message:
                  'no words remained after remapping — none of the transcript words fall inside ' +
                  'the placed clips of that media',
              },
            ],
          });
        }
        const input: EditOpInput = {
          op: 'add_caption_track',
          style: args.style ?? 'karaoke_fill',
          lang: args.lang ?? 'hi-Latn',
          items,
          ...(args.verticalPosition !== undefined ? { verticalPosition: args.verticalPosition } : {}),
        };
        const { snapshotId, outcome } = await s.applyEdits([toEditOp(input)], {
          description:
            `add captions (${items.length} words` +
            (dropped > 0 ? `, ${dropped} dropped by timeline remap` : '') +
            ')',
        });
        if (!outcome.ok) {
          return errorResult({ ok: false, issues: outcome.issues, autoSnapshotId: snapshotId });
        }
        return jsonResult({
          ok: true,
          captionTrackId: outcome.results[0]?.created[0] ?? null,
          wordCount: items.length,
          droppedByRemap: dropped,
          autoSnapshotId: snapshotId,
        });
      },
    ),
  );

  /**
   * Subtitle import (Doc 01 §6). A tool rather than a UI-only command by
   * SYMMETRY with import_media: an agent that can put footage on the timeline
   * but not the subtitle file sitting beside it has an arbitrary hole in it.
   * The warnings are relayed verbatim for the same reason export_otio relays
   * its drop list — what the import could not carry is part of the result.
   */
  server.registerTool(
    'import_captions',
    {
      description:
        'Import an existing subtitle file (.srt, .vtt, .ass/.ssa) as a caption track. The format is ' +
        'detected from the CONTENT, not the extension. Times are read as TIMELINE times (a subtitle ' +
        'file was authored against a finished cut), so unlike transcribe output there is nothing to ' +
        'remap. IMPORTANT: subtitle files store one time per LINE, so per-word times are ESTIMATED — ' +
        'minimal and bold_chunk render exactly, karaoke_fill/word_pop/typewriter are approximate. ' +
        'RELAY the returned warnings to the user. To get real per-word timing, transcribe the audio.',
      inputSchema: {
        path: z.string().describe('Path to the subtitle file on the machine running Sangam.'),
        style: captionStyleInput.optional().describe('Caption style (default karaoke_fill).'),
        lang: z.string().optional().describe('BCP-47 language, e.g. "hi-Latn", "en" (default hi-Latn).'),
        verticalPosition: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .describe('Vertical anchor, 0 top .. 1 bottom (default 0.82).'),
      },
    },
    guarded(
      async (args: {
        path: string;
        style?: z.infer<typeof captionStyleInput> | undefined;
        lang?: string | undefined;
        verticalPosition?: number | undefined;
      }) => {
        const s = requireSession();
        let raw: string;
        try {
          raw = await readFile(args.path, 'utf8');
        } catch (err) {
          return errorResult({
            ok: false,
            issues: [
              {
                code: 'captions.unreadable',
                path: args.path,
                message: `could not read ${args.path}: ${(err as Error).message}`,
              },
            ],
          });
        }
        let parsed;
        try {
          parsed = parseSubtitles(raw, { fileName: basename(args.path) });
        } catch (err) {
          if (err instanceof SubtitleError) {
            return errorResult({
              ok: false,
              issues: [{ code: err.code, path: args.path, message: err.message }],
            });
          }
          throw err;
        }
        const { words, warnings: wordWarnings } = cuesToWords(parsed.cues);
        const input: EditOpInput = {
          op: 'add_caption_track',
          style: args.style ?? 'karaoke_fill',
          lang: args.lang ?? 'hi-Latn',
          items: words.map((w) => ({ text: w.text, start: w.start, dur: w.dur, line: w.line })),
          ...(args.verticalPosition !== undefined ? { verticalPosition: args.verticalPosition } : {}),
        };
        const { snapshotId, outcome } = await s.applyEdits([toEditOp(input)], {
          description: `import captions from ${basename(args.path)} (${parsed.cues.length} cues)`,
        });
        if (!outcome.ok) {
          return errorResult({ ok: false, issues: outcome.issues, autoSnapshotId: snapshotId });
        }
        return jsonResult({
          ok: true,
          captionTrackId: outcome.results[0]?.created[0] ?? null,
          format: parsed.format,
          cueCount: parsed.cues.length,
          wordCount: words.length,
          warnings: [...parsed.warnings, ...wordWarnings],
          autoSnapshotId: snapshotId,
        });
      },
    ),
  );

  server.registerTool(
    'set_caption_style',
    {
      description: 'Switch a caption track to another style (karaoke_fill | word_pop | bold_chunk | minimal).',
      inputSchema: {
        captionTrackId: z.string().describe('Caption track id, e.g. "cap_abc123".'),
        style: captionStyleInput,
      },
    },
    guarded(
      async (args: { captionTrackId: string; style: z.infer<typeof captionStyleInput> }) => {
        const s = requireSession();
        const { snapshotId, outcome } = await s.applyEdits(
          [{ op: 'set_caption_style', captionTrack: args.captionTrackId, style: args.style }],
          { description: `set caption style ${args.style}` },
        );
        if (!outcome.ok) {
          return errorResult({ ok: false, issues: outcome.issues, autoSnapshotId: snapshotId });
        }
        return jsonResult({ ok: true, captionTrackId: args.captionTrackId, style: args.style });
      },
    ),
  );

  server.registerTool(
    'get_frame',
    {
      description:
        'Render the timeline at one time as a PNG image — THE vision tool: after visual edits, look at ' +
        'your work. Token budget: a 1280-wide frame is roughly 1-1.6k tokens; while iterating prefer ' +
        'width 480-640 with quality "draft", and keep full-width "full" for final verification. To ' +
        'survey many moments use get_contact_sheet instead (one image, many tiles). Captions burn in by default.',
      inputSchema: {
        at: timeInput.describe(TIME_DESC),
        width: z.number().int().min(16).max(3840).optional().describe('Output width px (default 1280, capped at sequence width).'),
        quality: z.enum(['draft', 'full']).optional().describe('draft = fast scale for iteration; full = final quality.'),
        includeCaptions: z.boolean().optional().describe('Burn captions into the frame (default true).'),
        sequence: z.string().optional().describe('Which timeline (sequence id or exact name). Omit for the one currently open — get_project_summary lists every sequence.'),
      },
    },
    guarded(
      async (args: {
        at: TimeInput;
        width?: number | undefined;
        quality?: 'draft' | 'full' | undefined;
        includeCaptions?: boolean | undefined;
        sequence?: string | undefined;
      }) => {
        const s = requireSession();
        const req: FrameRequest = { at: toRational(args.at) };
        if (args.sequence !== undefined) req.sequence = args.sequence;
        if (args.width !== undefined) req.width = args.width;
        if (args.quality !== undefined) req.quality = args.quality;
        if (args.includeCaptions !== undefined) req.includeCaptions = args.includeCaptions;
        const frame = await s.renderer.renderFrame(s.store.doc, req);
        return imageResult(
          frame.png,
          `frame at ${frame.atSeconds.toFixed(3)}s — ${frame.widthPx}x${frame.heightPx}px, ` +
            `quality ${args.quality ?? 'full'}, captions ${args.includeCaptions === false ? 'off' : 'on'}`,
        );
      },
    ),
  );

  server.registerTool(
    'get_contact_sheet',
    {
      description:
        'Tile several frames into ONE PNG — the cheapest way to survey a whole edit (9 tiles cost about ' +
        'as much as one full frame). Give explicit times, or a count to sample evenly across the ' +
        'sequence. Prefer this over many get_frame calls; use single get_frame for precision checks.',
      inputSchema: {
        times: z.array(timeInput).optional().describe(`Explicit tile times. ${TIME_DESC}`),
        count: z.number().int().min(1).max(25).optional().describe('Evenly sampled tile count (default 9).'),
        columns: z.number().int().min(1).max(6).optional().describe('Grid columns (default 3).'),
        tileWidth: z.number().int().min(64).max(960).optional().describe('Per-tile width px (default 426).'),
        sequence: z.string().optional().describe('Which timeline (sequence id or exact name). Omit for the one currently open — get_project_summary lists every sequence.'),
      },
    },
    guarded(
      async (args: {
        times?: TimeInput[] | undefined;
        count?: number | undefined;
        columns?: number | undefined;
        tileWidth?: number | undefined;
        sequence?: string | undefined;
      }) => {
        const s = requireSession();
        const req: ContactSheetRequest = {};
        if (args.times !== undefined && args.times.length > 0) req.times = args.times.map(toRational);
        else req.count = args.count ?? 9;
        if (args.columns !== undefined) req.columns = args.columns;
        if (args.tileWidth !== undefined) req.tileWidth = args.tileWidth;
        if (args.sequence !== undefined) req.sequence = args.sequence;
        const tiles = req.times ? req.times.length : (req.count ?? 9);
        const sheet = await s.renderer.renderContactSheet(s.store.doc, req);
        return imageResult(
          sheet.png,
          `contact sheet: ${tiles} tiles, ${sheet.widthPx}x${sheet.heightPx}px, first tile at ` +
            `${sheet.atSeconds.toFixed(3)}s (row-major by time)`,
        );
      },
    ),
  );

  server.registerTool(
    'diff_frames',
    {
      description:
        'Render the same timeline time from a snapshot (LEFT) and the current document (RIGHT) side by ' +
        'side in one PNG. The go-to check that an edit did what you meant: apply_edits returns the ' +
        'auto-snapshot id to diff against.',
      inputSchema: {
        at: timeInput.describe(TIME_DESC),
        snapshotId: z.string().describe('Snapshot id from snapshot_project or apply_edits autoSnapshotId.'),
        width: z.number().int().min(64).max(1280).optional().describe('Per-side width px (default 480).'),
      },
    },
    guarded(async (args: { at: TimeInput; snapshotId: string; width?: number | undefined }) => {
      const s = requireSession();
      const diff = await s.diffFrames(toRational(args.at), args.snapshotId, args.width ?? 480);
      return imageResult(
        diff.png,
        `before (left, ${args.snapshotId}) vs current (right) at ${diff.atSeconds.toFixed(3)}s — ` +
          `${diff.widthPx}x${diff.heightPx}px`,
      );
    }),
  );

  server.registerTool(
    'get_scope',
    {
      description:
        'Lumetri-class scope of the composed frame at a time: waveform (luma levels — check exposure ' +
        'and crushed blacks/clipped whites), vectorscope (color cast and saturation), or histogram. ' +
        'Use after color.basic / key.ultra apply_edits to verify a grade like a colorist would.',
      inputSchema: {
        at: timeInput.describe(TIME_DESC),
        kind: z.enum(['waveform', 'vectorscope', 'histogram']),
        width: z.number().int().min(160).max(1280).optional().describe('Output width (default 640).'),
        sequence: z.string().optional().describe('Which timeline (sequence id or exact name). Omit for the one currently open — get_project_summary lists every sequence.'),
      },
    },
    guarded(
      async (args: {
        at: TimeInput;
        kind: 'waveform' | 'vectorscope' | 'histogram';
        width?: number | undefined;
        sequence?: string | undefined;
      }) => {
        const s = requireSession();
        const scope = await s.renderer.renderScope(s.store.doc, {
          at: toRational(args.at),
          kind: args.kind,
          ...(args.width !== undefined ? { width: args.width } : {}),
          ...(args.sequence !== undefined ? { sequence: args.sequence } : {}),
        });
        return imageResult(
          scope.png,
          `${args.kind} at ${scope.atSeconds.toFixed(3)}s — ${scope.widthPx}x${scope.heightPx}px`,
        );
      },
    ),
  );

  server.registerTool(
    'get_clip_thumbnails',
    {
      description:
        'FILMSTRIP of one clip: several frames sampled across it, tiled into ONE png. Unlike ' +
        'get_frame/get_contact_sheet (which composite the whole sequence) this reads the clip\'s ' +
        'own SOURCE footage through its in-point and speed — so it answers "what is actually in ' +
        'this clip", "did I trim the right shot", "where does the action start". Cheap by design: ' +
        'the default 5 tiles at 240px cost far less than one get_frame; keep it that way while ' +
        'surveying and only raise tileWidth for a detail you must read. Pass mediaId instead of ' +
        'clipId to strip un-placed footage from the bin.',
      inputSchema: {
        clipId: z.string().optional().describe('Clip to strip (preferred: uses its in-point, duration and speed).'),
        mediaId: z.string().optional().describe('Media item to strip instead of a clip (whole file unless fromSeconds/toSeconds).'),
        count: z.number().int().min(1).max(8).optional().describe('Tiles across the clip (default 5, max 8).'),
        tileWidth: z.number().int().min(64).max(480).optional().describe('Per-tile width px (default 240).'),
        fromSeconds: z.number().min(0).optional().describe('With mediaId: start of the source range.'),
        toSeconds: z.number().min(0).optional().describe('With mediaId: end of the source range.'),
      },
    },
    guarded(
      async (args: {
        clipId?: string | undefined;
        mediaId?: string | undefined;
        count?: number | undefined;
        tileWidth?: number | undefined;
        fromSeconds?: number | undefined;
        toSeconds?: number | undefined;
      }) => {
        const s = requireSession();
        const strip = await s.filmstrip(args);
        const where = strip.clipId ? `clip ${strip.clipId}` : `media ${strip.mediaId}`;
        return imageResult(
          strip.png,
          `filmstrip of ${where} — ${strip.tiles.length} tiles left to right, source ` +
            `${strip.fromSeconds.toFixed(3)}s → ${strip.toSeconds.toFixed(3)}s, ` +
            `${strip.widthPx}x${strip.heightPx}px. Tile times: ${JSON.stringify(strip.tiles)}`,
        );
      },
    ),
  );

  server.registerTool(
    'get_waveform_image',
    {
      description:
        'The SHAPE of a clip\'s audio as a png: where the speech is, where the silences are, ' +
        'whether a take is clipping or barely there. Rendered from the source over the clip\'s own ' +
        'range. Use it before a silence/filler pass, when levels are in question, or when a cut ' +
        'sounds wrong — a picture of the audio costs a fraction of a frame. For loudness numbers ' +
        'use enhance_voice; this is the eyeball check.',
      inputSchema: {
        clipId: z.string().optional().describe('Clip whose audio to draw (uses its source range).'),
        mediaId: z.string().optional().describe('Media item instead of a clip.'),
        width: z.number().int().min(64).max(4096).optional().describe('Output width px (default 640).'),
        height: z.number().int().min(16).max(512).optional().describe('Output height px (default 96).'),
        fromSeconds: z.number().min(0).optional().describe('With mediaId: start of the source range.'),
        toSeconds: z.number().min(0).optional().describe('With mediaId: end of the source range.'),
      },
    },
    guarded(
      async (args: {
        clipId?: string | undefined;
        mediaId?: string | undefined;
        width?: number | undefined;
        height?: number | undefined;
        fromSeconds?: number | undefined;
        toSeconds?: number | undefined;
      }) => {
        const s = requireSession();
        const wave = await s.waveformImage(args);
        const where = wave.clipId ? `clip ${wave.clipId}` : `media ${wave.mediaId}`;
        return imageResult(
          wave.png,
          `audio waveform of ${where} — source ${wave.fromSeconds.toFixed(3)}s → ` +
            `${wave.toSeconds.toFixed(3)}s, ${wave.widthPx}x${wave.heightPx}px (time left to right, ` +
            'height = amplitude)',
        );
      },
    ),
  );

  server.registerTool(
    'analyze_sync',
    {
      description:
        'MULTICAM SYNC BY EAR: line up several recordings of the same moment and return where each ' +
        'one goes. No timecode, no clapperboard — it correlates the energy envelopes, so two ' +
        'cameras with different microphones and different levels still agree. Returns per angle ' +
        '{mediaId, offsetSeconds, confidence, analyzedSeconds}: the FIRST media id is the reference ' +
        'and sits at 0, and a NEGATIVE offset means that camera was already rolling when the ' +
        'reference started. Confidence above ~4 is a clear match; near 0 means the peak is noise ' +
        'and the number is a guess — those are named in `warnings` rather than left for you to ' +
        'notice. It changes NOTHING: feed the offsets to apply_edits { op: "create_multicam" }, ' +
        'which builds the angle group, and switch cameras with set_multicam_angle.',
      inputSchema: {
        mediaIds: z
          .array(z.string())
          .min(2)
          .describe('Two or more media ids. The first is the reference every offset is measured from.'),
        maxSeconds: z
          .number()
          .min(1)
          .optional()
          .describe('Seconds of each file to listen to (default 600). Longer is slower and surer.'),
        maxOffsetSeconds: z
          .number()
          .min(0)
          .optional()
          .describe(
            'Rule out offsets bigger than this. Worth setting when you know the cameras started ' +
              'within a minute of each other — it stops a coincidence a quarter-hour away winning.',
          ),
      },
    },
    guarded(
      async (args: { mediaIds: string[]; maxSeconds?: number | undefined; maxOffsetSeconds?: number | undefined }) => {
        const s = requireSession();
        return jsonResult(await s.analyzeSync(args));
      },
    ),
  );

  server.registerTool(
    'match_color',
    {
      description:
        'Lumetri colour match: measure a reference picture and a target clip and return the Basic ' +
        'Correction that moves the target towards the reference — {params, explain[], reference, ' +
        'target}. It does NOT change the document: apply the params yourself with apply_edits ' +
        'add_effect type "color.basic" (or set_effect_params on an existing one) so the grade stays ' +
        'a normal, editable effect. Deterministic mean/std statistics of a 64px sample, and every ' +
        'slider comes with the sentence explaining it. Verify afterwards with get_frame/get_scope.',
      inputSchema: {
        clipId: z.string().describe('Clip to correct.'),
        referenceClipId: z.string().optional().describe('Reference clip on the timeline.'),
        referencePath: z.string().optional().describe('Reference image/video file (instead of a clip).'),
        atSeconds: z.number().optional().describe('Timeline seconds to sample the target (default its midpoint).'),
        referenceAtSeconds: z
          .number()
          .optional()
          .describe('Timeline seconds to sample the reference clip (default its midpoint).'),
      },
    },
    guarded(
      async (args: {
        clipId: string;
        referenceClipId?: string | undefined;
        referencePath?: string | undefined;
        atSeconds?: number | undefined;
        referenceAtSeconds?: number | undefined;
      }) => {
        const s = requireSession();
        try {
          const match = await matchClipColor(s.store.doc, args);
          return jsonResult({
            ok: true,
            params: match.params,
            explain: match.explain,
            reference: match.reference,
            target: match.target,
            atSeconds: round3(match.atSeconds),
            referenceAtSeconds: round3(match.referenceAtSeconds),
            apply:
              'apply_edits [{op:"add_effect", clip:"' +
              args.clipId +
              '", type:"color.basic", params:<params>}]',
          });
        } catch (err) {
          if (err instanceof ColorMatchError) return errorResult({ ok: false, code: err.code, message: err.message });
          throw err;
        }
      },
    ),
  );

  server.registerTool(
    'render_preview',
    {
      description:
        'Encode [start, end) of the sequence as a small MP4 into exports/preview_N.mp4 (default 480 ' +
        'wide). Renders the whole sequence at preview scale first, so cost grows with sequence length. ' +
        'Returns the file path and duration (text only — video bytes never cross MCP).',
      inputSchema: {
        start: timeInput.describe(TIME_DESC),
        end: timeInput.describe(`Exclusive end. ${TIME_DESC}`),
        width: z.number().int().min(64).max(1920).optional().describe('Preview width px (default 480).'),
        sequence: z.string().optional().describe('Which timeline (sequence id or exact name). Omit for the one currently open — get_project_summary lists every sequence.'),
      },
    },
    guarded(
      async (args: {
        start: TimeInput;
        end: TimeInput;
        width?: number | undefined;
        sequence?: string | undefined;
      }) => {
      const s = requireSession();
      const preview = await s.renderPreview(
        toRational(args.start),
        toRational(args.end),
        args.width,
        args.sequence,
      );
      return jsonResult({ ok: true, ...preview });
    }),
  );

  server.registerTool(
    'start_export',
    {
      description:
        'Queue a full-quality export of the sequence to exports/<fileName> (default export.mp4). ' +
        'Returns a job id immediately — poll get_job_status. Refuses to overwrite an existing file ' +
        'unless overwrite=true. Rate control: crf (quality, default 20) or videoBitrateKbps (VBR). ' +
        'Encoders: x264 (CPU, default) / h264_nvenc / hevc_nvenc (NVIDIA GPU) / vp9 (WebM). '
        + 'MASTERING, for a hand-off rather than a delivery: prores (proresProfile) / dnxhr '
        + '(dnxhrProfile) / qtrle — intra codecs, mov container, PCM audio, very large files. '
        + 'alpha=true keeps transparency (prores 4444/4444xq, qtrle, or vp9 in webm). ' +
        'fps + fpsMode ("interpolate" = optical-flow, slow) retime the output. ' +
        'loudnessTargetLufs normalizes the finished mix in one pass: -14 (YouTube/Spotify), ' +
        '-16 (Apple Podcasts), -23 (EBU R128 broadcast). writeSrt writes SRT ' +
        'sidecar(s); burnCaptions=false keeps captions out of the picture.',
      inputSchema: {
        fileName: z.string().optional().describe('Plain file name inside exports/ (default export.mp4).'),
        crf: z.number().int().min(0).max(51).optional().describe('Quality-mode CRF (default 20; lower = larger/better).'),
        videoBitrateKbps: z.number().int().positive().optional().describe('Bitrate-mode target in kbps (overrides crf).'),
        encoder: z.enum(['x264', 'h264_nvenc', 'hevc_nvenc', 'vp9', 'prores', 'dnxhr', 'qtrle']).optional().describe('Video encoder (default x264; *_nvenc need an NVIDIA GPU).'),
        format: z.enum(['mp4', 'mov', 'mkv', 'webm']).optional().describe('Container (default from fileName extension; webm implies vp9).'),
        proresProfile: z
          .enum(['proxy', 'lt', 'standard', 'hq', '4444', '4444xq'])
          .optional()
          .describe('ProRes flavour (default hq, or 4444 when alpha is asked for). Only 4444/4444xq carry alpha.'),
        dnxhrProfile: z
          .enum(['lb', 'sq', 'hq', 'hqx', '444'])
          .optional()
          .describe('DNxHR flavour (default hq). None of them carries alpha.'),
        alpha: z
          .boolean()
          .optional()
          .describe(
            'Keep TRANSPARENCY instead of compositing onto black — for a lower third, a logo ' +
              'sting or a keyed subject somebody else will composite. Needs prores (4444/4444xq), ' +
              'qtrle, or vp9 in webm; anything else is refused rather than written opaque.',
          ),
        fps: z.number().positive().optional().describe('Output frame rate, e.g. 24/30/60/90/120 (default: sequence fps).'),
        fpsMode: z.enum(['duplicate', 'interpolate']).optional().describe('How to reach a higher fps: duplicate frames (fast, default) or motion-interpolate (slow).'),
        audioBitrateKbps: z.number().int().positive().optional().describe('Audio bitrate in kbps (default 192).'),
        audioSampleRate: z.number().int().positive().optional().describe('Audio sample rate in Hz (default: sequence rate).'),
        audioChannels: z.union([z.literal(1), z.literal(2)]).optional().describe('1 = mono downmix, 2 = stereo (default).'),
        loudnessTargetLufs: z
          .number()
          .min(-40)
          .max(-5)
          .optional()
          .describe('Integrated loudness target: -14 YouTube/Spotify, -16 Apple Podcasts, -23 EBU R128 broadcast. Omit for none.'),
        loudnessTruePeakDb: z
          .number()
          .min(-9)
          .max(0)
          .optional()
          .describe('True-peak ceiling in dBTP for that normalization (default -1.0).'),
        startTimecode: z
          .string()
          .optional()
          .describe(
            'Timecode for the output’s first frame, e.g. 01:00:00:00 (;00 = drop frame). ' +
              'Defaults to the sequence’s own start timecode — what makes a master a hand-off ' +
              'rather than a video, because a client’s notes are written in it.',
          ),
        writeSrt: z.boolean().optional().describe('Also write SRT sidecar(s) (default false).'),
        burnCaptions: z.boolean().optional().describe('Burn captions into the picture (default true).'),
        overwrite: z.boolean().optional().describe('Allow replacing an existing output file (default false).'),
        sequence: z.string().optional().describe('Which timeline (sequence id or exact name). Omit for the one currently open — get_project_summary lists every sequence.'),
      },
    },
    guarded(
      async (args: {
        fileName?: string | undefined;
        crf?: number | undefined;
        videoBitrateKbps?: number | undefined;
        encoder?: 'x264' | 'h264_nvenc' | 'hevc_nvenc' | 'vp9' | 'prores' | 'dnxhr' | 'qtrle' | undefined;
        proresProfile?: 'proxy' | 'lt' | 'standard' | 'hq' | '4444' | '4444xq' | undefined;
        dnxhrProfile?: 'lb' | 'sq' | 'hq' | 'hqx' | '444' | undefined;
        alpha?: boolean | undefined;
        format?: 'mp4' | 'mov' | 'mkv' | 'webm' | undefined;
        fps?: number | undefined;
        fpsMode?: 'duplicate' | 'interpolate' | undefined;
        audioBitrateKbps?: number | undefined;
        audioSampleRate?: number | undefined;
        audioChannels?: 1 | 2 | undefined;
        loudnessTargetLufs?: number | undefined;
        loudnessTruePeakDb?: number | undefined;
        startTimecode?: string | undefined;
        writeSrt?: boolean | undefined;
        burnCaptions?: boolean | undefined;
        overwrite?: boolean | undefined;
        sequence?: string | undefined;
      }) => {
        const s = requireSession();
        const { fileName, ...rest } = args;
        const options: Parameters<typeof s.startExport>[0] = { fileName: fileName ?? 'export.mp4' };
        for (const [key, value] of Object.entries(rest)) {
          if (value !== undefined) (options as Record<string, unknown>)[key] = value;
        }
        const { job, outputPath } = await s.startExport(options);
        return jsonResult({ ok: true, jobId: job.id, state: job.state, outputPath, note: 'poll get_job_status' });
      },
    ),
  );

  server.registerTool(
    'export_otio',
    {
      description:
        'Export the timeline as OpenTimelineIO (.otio) so an editor can finish this cut in DaVinci ' +
        'Resolve or Premiere — the interchange a professional asks for before trusting a new tool. ' +
        'Synchronous: it returns the written path immediately, no job to poll. ' +
        'EXPORT ONLY, NOT A ROUND TRIP: re-importing the file would not rebuild this project. ' +
        'The result carries `dropped[]` — every class of thing OTIO cannot hold (all effects and ' +
        'grades, keyframe animations, captions, crop/mask/blend/volume, non-dissolve transitions, ' +
        'virtual text/shape layers). RELAY THAT LIST to whoever receives the file: it is as much the ' +
        'deliverable as the .otio itself. Export SRT alongside (start_export writeSrt) when the words ' +
        'matter. The file is uniquified, never overwritten.',
      inputSchema: {
        fileName: z.string().optional().describe('Plain file name inside exports/ (default timeline.otio).'),
        rate: z
          .number()
          .positive()
          .optional()
          .describe(
            'Timebase for every time value (default: the sequence fps, which is what an NLE expects). ' +
              'Pass 1000 to keep millisecond-authored cuts exact, at the cost of a rate no editor ' +
              'recognises as a frame rate.',
          ),
        sequence: z.string().optional().describe('Which timeline (sequence id or exact name). Omit for the one currently open — get_project_summary lists every sequence.'),
      },
    },
    guarded(
      async (args: {
        fileName?: string | undefined;
        rate?: number | undefined;
        sequence?: string | undefined;
      }) => {
      const s = requireSession();
      const result = await s.exportOtio(args);
      return { content: [{ type: 'text', text: formatOtioResult(result) }] };
    }),
  );

  server.registerTool(
    'get_job_status',
    {
      description:
        'State of a queued/running job (export or transcription): state queued|running|done|error, ' +
        'progress 0..1, and the result or error once settled.',
      inputSchema: { jobId: z.string().describe('Job id from start_export.') },
    },
    guarded(async (args: { jobId: string }) => {
      const job = requireSession().jobs.get(args.jobId);
      if (!job) return errorResult(`unknown job ${args.jobId}`);
      return jsonResult(job);
    }),
  );

  server.registerTool(
    'snapshot_project',
    {
      description:
        'Take a labeled snapshot of the current document (cheap full copy, held in memory for this ' +
        'session). Returns the snapshot id for restore_snapshot / diff_frames.',
      inputSchema: { label: z.string().describe('Human-readable label, e.g. "before caption pass".') },
    },
    guarded(async (args: { label: string }) => {
      const id = requireSession().store.snapshot(args.label);
      return jsonResult({ ok: true, snapshotId: id, label: args.label });
    }),
  );

  server.registerTool(
    'restore_snapshot',
    {
      description: 'Restore the document to a snapshot. The restore itself is undoable and auto-saves.',
      inputSchema: { snapshotId: z.string().describe('Snapshot id from snapshot_project / apply_edits.') },
    },
    guarded(async (args: { snapshotId: string }) => {
      const s = requireSession();
      const ok = await s.restoreSnapshot(args.snapshotId);
      if (!ok) return errorResult(`unknown snapshot ${args.snapshotId} — call list_snapshots`);
      return jsonResult({ ok: true, restored: args.snapshotId, summary: summarizeTimeline(s.store.doc) });
    }),
  );

  server.registerTool(
    'list_snapshots',
    {
      description: 'List snapshots taken this session (including apply_edits auto-snapshots).',
    },
    guarded(async () => jsonResult(requireSession().store.listSnapshots())),
  );

  server.registerTool(
    'undo',
    {
      description: 'Undo the last document change (edit batch, caption add, import, or snapshot restore).',
    },
    guarded(async () => {
      const s = requireSession();
      const undone = await s.undo();
      if (!undone) return jsonResult({ undone: false, note: 'nothing to undo' });
      return jsonResult({ undone: true, summary: summarizeTimeline(s.store.doc) });
    }),
  );

  server.registerTool(
    'get_history',
    {
      description: 'Recent document history entries, oldest first (last 100).',
    },
    guarded(async () => jsonResult(requireSession().store.history().slice(-100))),
  );

  server.registerTool(
    'describe_capabilities',
    {
      description:
        'WHAT THIS BUILD CAN DO — call this before using an effect you have not used here before. ' +
        'Effects are not tools (the tool list would be unusable at 60+ entries); they are ' +
        'apply_edits { op: "add_effect", type } plus set_effect_params, so this is the only way to ' +
        'learn which types exist and what params they take, with ranges, defaults and units. ' +
        'Also reports what is real ON THIS MACHINE: which models are installed, whether ffmpeg is ' +
        'the bundled build, which encoders exist, whether the Python worker is importable, whether ' +
        'a Devanagari face is available. Each param carries an exportLane: "sendcmd"/"expression" ' +
        'animate exactly per frame on export, "baked" takes the clip-midpoint value and the export ' +
        'warns by name — so check it before promising a user an animation.',
      inputSchema: {
        section: z
          .enum(['effects', 'transitions', 'trackMatteModes', 'blendModes', 'captionStyles', 'shapes', 'color', 'machine'])
          .optional()
          .describe('Omit for everything. Ask for one section to keep the reply small.'),
        category: z
          .string()
          .optional()
          .describe('Effects only: color | key | transform | text | shape | generate | audio.'),
        detail: z
          .enum(['summary', 'full'])
          .optional()
          .describe('"summary" drops per-param detail. Default is full.'),
      },
    },
    guarded(async (args) => {
      const out: Record<string, unknown> = { ...catalogueSections(args) };
      if (wantsMachine(args)) {
        const [ffmpeg, aiWorker] = await Promise.all([
          commandFirstLine(ffmpegBin(), ['-version']),
          aiWorkerAvailable(),
        ]);
        // The STANDALONE server's honest machine half. It has no model
        // registry, no resolved font bundle and no encoder probe — those live
        // in the desktop app — so it says which fields it cannot answer rather
        // than returning empty ones that read as "none installed".
        out['machine'] = {
          mode: 'standalone',
          ffmpeg: { present: ffmpeg !== null, version: ffmpeg },
          python: { aiWorker: aiWorker.available, path: aiWorkerSrc() },
          notAnswerableHere: [
            'models (the desktop app owns the registry)',
            'fonts (resolved by the app at boot)',
            'encoders (probed by the app)',
          ],
          hint: 'Connect to a running Sangam app (SANGAM_CONNECT_URL) for the full machine report.',
        };
      }
      return jsonResult(out);
    }),
  );

  server.registerTool(
    'check_health',
    {
      description:
        'Versions of ffmpeg/ffprobe/node/python, ai-worker availability, and the active project path.',
    },
    guarded(async () => {
      const [ffmpeg, ffprobe, python, aiWorker] = await Promise.all([
        commandFirstLine(ffmpegBin(), ['-version']),
        commandFirstLine(ffprobeBin(), ['-version']),
        commandFirstLine(pythonBin(), ['--version']),
        aiWorkerAvailable(),
      ]);
      return jsonResult({
        ffmpeg,
        ffprobe,
        node: process.version,
        python,
        aiWorker: { ...aiWorker, path: aiWorkerSrc() },
        activeProject: session
          ? { directory: session.directory, projectPath: session.projectPath, name: session.store.doc.name }
          : null,
      });
    }),
  );

  server.registerTool(
    'enhance_media',
    {
      description:
        'Queue Enhance & Smooth (motion-compensated fps smoothing to 60/90, denoise, or 2x upscale) on a ' +
        'media item — ffmpeg CPU backend always available, RIFE/Real-ESRGAN when a GPU backend is set up. ' +
        'estimateOnly=true returns {etaSeconds, backend, mode} without running anything (only "enhance" ' +
        'supports estimates). Otherwise returns a job id — poll get_job_status; success auto-imports the ' +
        'enhanced clip as new media (result.newMediaId), original untouched.',
      inputSchema: {
        mediaId: z.string().describe('Media id from import_media / list_media.'),
        mode: z.enum(['smooth60', 'smooth90', 'denoise', 'upscale2x']).optional().describe('Default smooth60.'),
        estimateOnly: z.boolean().optional().describe('Return a time estimate instead of running.'),
      },
    },
    guarded(async (args: { mediaId: string; mode?: string | undefined; estimateOnly?: boolean | undefined }) => {
      const s = requireSession();
      const params: AiJobParams = { mode: args.mode ?? 'smooth60' };
      if (args.estimateOnly) {
        const est = await estimateAiJob(s, 'enhance', args.mediaId, params);
        return jsonResult({ ok: true, ...est });
      }
      return aiJobResult(runAiJob(s, 'enhance', args.mediaId, params));
    }),
  );

  server.registerTool(
    'enhance_voice',
    {
      description:
        'Queue voice cleanup (denoise + high/low-pass + loudness normalize to targetLufs) on a media item. ' +
        'Job id — poll get_job_status; success auto-imports the cleaned clip as new media (result.newMediaId).',
      inputSchema: {
        mediaId: z.string(),
        profile: z.enum(['clean', 'podcast']).optional().describe('Default clean.'),
        targetLufs: z.number().optional().describe('Target loudness, default -14.'),
      },
    },
    guarded(async (args: { mediaId: string; profile?: string | undefined; targetLufs?: number | undefined }) => {
      const s = requireSession();
      const params: AiJobParams = { profile: args.profile ?? 'clean' };
      if (args.targetLufs !== undefined) params.targetLufs = args.targetLufs;
      return aiJobResult(runAiJob(s, 'voice', args.mediaId, params));
    }),
  );

  server.registerTool(
    'auto_reframe',
    {
      description:
        'Queue an aspect-ratio reframe (9x16 / 1x1 / 4x5) on a media item — centered crop by default, ' +
        'face-tracked crop when the MediaPipe backend is available (strategy "auto"). Job id — poll ' +
        'get_job_status; success auto-imports the reframed clip as new media (result.newMediaId).',
      inputSchema: {
        mediaId: z.string(),
        target: z.enum(['9x16', '1x1', '4x5']).optional().describe('Default 9x16.'),
        strategy: z.enum(['auto', 'center']).optional().describe('Default auto.'),
      },
    },
    guarded(async (args: { mediaId: string; target?: string | undefined; strategy?: string | undefined }) => {
      const s = requireSession();
      const params: AiJobParams = { target: args.target ?? '9x16', strategy: args.strategy ?? 'auto' };
      return aiJobResult(runAiJob(s, 'reframe', args.mediaId, params));
    }),
  );

  server.registerTool(
    'remove_background',
    {
      description:
        'Queue AI background removal/blur/replace on a media item (no green screen). Modes: "blur" ' +
        '(background blurred, subject sharp), "color" (subject over a solid color), "remove" (transparent ' +
        'WebM). Uses the rembg/BiRefNet model backend on GPU machines; falls back to a deterministic mock ' +
        'matte that only proves the pipeline (result.backend says which ran — mock output is NOT a real ' +
        'matte). Job id — poll get_job_status; success auto-imports the output as new media.',
      inputSchema: {
        mediaId: z.string(),
        mode: z.enum(['remove', 'blur', 'color']).optional().describe('Default blur.'),
        bgColor: z.string().optional().describe('0xRRGGBB for mode "color" (and "remove" to mp4).'),
        blur: z.number().positive().optional().describe('Blur sigma for mode "blur" (default 25).'),
        model: z.enum(['best', 'fast']).optional().describe('best = BiRefNet quality; fast = u2netp, several times faster.'),
        stride: z.number().int().min(1).max(10).optional().describe('Matte every Nth frame, reuse between (2-3 near-invisible on stable shots).'),
        autoBudget: z.number().positive().optional().describe('Seconds: auto-pick model+stride so the ETA fits this budget.'),
      },
    },
    guarded(async (args: { mediaId: string; mode?: string | undefined; bgColor?: string | undefined; blur?: number | undefined; model?: string | undefined; stride?: number | undefined; autoBudget?: number | undefined }) => {
      const s = requireSession();
      const params: AiJobParams = { mode: args.mode ?? 'blur' };
      if (args.bgColor !== undefined) params['bgColor'] = args.bgColor;
      if (args.blur !== undefined) params['blur'] = args.blur;
      if (args.model !== undefined) params['model'] = args.model;
      if (args.stride !== undefined) params['stride'] = args.stride;
      if (args.autoBudget !== undefined) params['autoBudget'] = args.autoBudget;
      return aiJobResult(runAiJob(s, 'background', args.mediaId, params));
    }),
  );

  server.registerTool(
    'detect_beats',
    {
      description:
        'Queue beat detection (BPM + beat markers) on a media item — deterministic PCM onset picker, ' +
        'librosa beat tracker when importable. Job id — poll get_job_status; the result is JSON (bpm, beat ' +
        'times), not new media.',
      inputSchema: {
        mediaId: z.string(),
        minBpm: z.number().positive().optional(),
        maxBpm: z.number().positive().optional(),
      },
    },
    guarded(async (args: { mediaId: string; minBpm?: number | undefined; maxBpm?: number | undefined }) => {
      const s = requireSession();
      const params: AiJobParams = {};
      if (args.minBpm !== undefined) params.minBpm = args.minBpm;
      if (args.maxBpm !== undefined) params.maxBpm = args.maxBpm;
      return aiJobResult(runAiJob(s, 'beats', args.mediaId, params));
    }),
  );

  server.registerTool(
    'find_viral_clips',
    {
      description:
        'Queue viral-moment scoring on a media item: transcript → heuristic scoring (hook words, gap ' +
        'analysis, line boundaries; PySceneDetect boundary snap when importable) → ranked clip candidates ' +
        '[{start, dur, score, reason, title}] in SOURCE-media seconds. Omit words to auto-transcribe first ' +
        '(backend auto). Job id — poll get_job_status; the result is JSON, not new media.',
      inputSchema: {
        mediaId: z.string(),
        words: z.array(aiWordSchema).optional().describe('Pre-transcribed words; omit to auto-transcribe.'),
        count: z.number().int().positive().optional().describe('Candidate count, default 6.'),
        minDur: z.number().positive().optional().describe('Seconds, default 15.'),
        maxDur: z.number().positive().optional().describe('Seconds, default 45.'),
      },
    },
    guarded(
      async (args: {
        mediaId: string;
        words?: Array<z.infer<typeof aiWordSchema>> | undefined;
        count?: number | undefined;
        minDur?: number | undefined;
        maxDur?: number | undefined;
      }) => {
        const s = requireSession();
        const params: AiJobParams = {};
        if (args.words !== undefined) {
          params.words = args.words.map((w) => ({
            text: w.text,
            start: w.start,
            dur: w.dur,
            ...(w.line !== undefined ? { line: w.line } : {}),
          }));
        }
        if (args.count !== undefined) params.count = args.count;
        if (args.minDur !== undefined) params.minDur = args.minDur;
        if (args.maxDur !== undefined) params.maxDur = args.maxDur;
        return aiJobResult(runAiJob(s, 'clips', args.mediaId, params));
      },
    ),
  );

  server.registerTool(
    'tts_voiceover',
    {
      description:
        'Synthesize a local voiceover from a script (Kokoro, Apache-2.0 — speaks Hindi and English). ' +
        'Voices: hi_female (default), hi_male, en_female, en_male. estimateOnly=true returns ' +
        '{etaSeconds, backend, speech, audioSeconds} WITHOUT synthesizing — check it first, because ' +
        'when the model is not installed the fallback emits word-shaped TONE BURSTS, not speech ' +
        '(speech:false, and `note` says why). Otherwise returns a job id — poll get_job_status; success ' +
        'auto-imports the WAV as new media (result.newMediaId, result.durationSeconds). It is NOT on the ' +
        'timeline yet: place it with apply_edits add_clip on an audio track (add_track kind "audio" first ' +
        'if there is none — that is a separate batch, ids are minted at apply time).',
      inputSchema: {
        text: z.string().optional().describe('The script to speak (or use textFile).'),
        textFile: z.string().optional().describe('Read the script from this UTF-8 file instead.'),
        voice: z.enum(['hi_female', 'hi_male', 'en_female', 'en_male']).optional().describe('Default hi_female.'),
        speed: z.number().min(0.5).max(2).optional().describe('Speaking rate multiplier, default 1.'),
        backend: z.enum(['auto', 'kokoro', 'mock']).optional().describe('Default auto (kokoro, else the mock).'),
        estimateOnly: z.boolean().optional().describe('Return a time estimate + which backend would run.'),
      },
    },
    guarded(
      async (args: {
        text?: string | undefined;
        textFile?: string | undefined;
        voice?: string | undefined;
        speed?: number | undefined;
        backend?: string | undefined;
        estimateOnly?: boolean | undefined;
      }) => {
        const s = requireSession();
        const params: AiJobParams = {};
        if (args.text !== undefined) params.text = args.text;
        if (args.textFile !== undefined) params.textFile = args.textFile;
        if (args.voice !== undefined) params.voice = args.voice;
        if (args.speed !== undefined) params.speed = args.speed;
        if (args.backend !== undefined) params.backend = args.backend;
        if (args.estimateOnly) {
          const est = await estimateAiJob(s, 'tts', undefined, params);
          return jsonResult({
            ok: true,
            ...est,
            ...(est.speech === false
              ? { warning: 'the mock backend would run: this produces tone bursts, NOT speech' }
              : {}),
          });
        }
        return aiJobResult(runAiJob(s, 'tts', undefined, params));
      },
    ),
  );

  server.registerTool(
    'find_filler_words',
    {
      description:
        'Queue Hinglish-aware filler and stutter detection over a media item\'s TRANSCRIPT (matlab, yaar, ' +
        'umm, basically…, plus repeated words). Omit words to auto-transcribe first. Job id — poll ' +
        'get_job_status; the result is JSON, not new media: `fillers` [{index, text, reason ' +
        '"filler"|"stutter", start, dur}] in SOURCE-media seconds and `ranges` (adjacent hits merged) ' +
        'plus removedSeconds. NOTHING IS CUT: show the list, then remove the ranges with apply_edits ' +
        '(split_clip/delete_clip, or trim + add_clip) once the user agrees. Ambiguous markers (to, so, ' +
        'na, right, chalo…) are only cut when the speaker pauses around them unless aggressive=true.',
      inputSchema: {
        mediaId: z.string(),
        words: z.array(aiWordSchema).optional().describe('Pre-transcribed words; omit to auto-transcribe.'),
        aggressive: z.boolean().optional().describe('Also cut ambiguous markers regardless of pauses.'),
        gap: z.number().positive().optional().describe('Pause (s) that marks an ambiguous word as filler; default 0.18.'),
        includeStutters: z.boolean().optional().describe('Default true; false leaves repeated words alone.'),
        extra: z.array(z.string()).optional().describe("Extra filler words for this speaker's tics."),
        keep: z.array(z.string()).optional().describe('Words never to cut (a catchphrase).'),
      },
    },
    guarded(
      async (args: {
        mediaId: string;
        words?: Array<z.infer<typeof aiWordSchema>> | undefined;
        aggressive?: boolean | undefined;
        gap?: number | undefined;
        includeStutters?: boolean | undefined;
        extra?: string[] | undefined;
        keep?: string[] | undefined;
      }) => {
        const s = requireSession();
        const params: AiJobParams = {};
        if (args.words !== undefined) {
          params.words = args.words.map((w) => ({
            text: w.text,
            start: w.start,
            dur: w.dur,
            ...(w.line !== undefined ? { line: w.line } : {}),
          }));
        }
        if (args.aggressive !== undefined) params.aggressive = args.aggressive;
        if (args.gap !== undefined) params.gap = args.gap;
        if (args.includeStutters !== undefined) params.includeStutters = args.includeStutters;
        if (args.extra !== undefined) params.extra = args.extra;
        if (args.keep !== undefined) params.keep = args.keep;
        return aiJobResult(runAiJob(s, 'fillers', args.mediaId, params));
      },
    ),
  );

  /**
   * The run_script allow-list, standalone mode. Deliberately the SMALLEST set
   * that covers the long tail — read the document, compose edits, import,
   * snapshot. Everything on it is already an ordinary tool, so a script grants
   * composition, never new reach. Excluded on purpose: create/open_project
   * (switching the project out from under the user), every vision tool (a
   * 30-step script returning 30 images is a token bomb — look afterwards with
   * get_frame), every AI/export job (they are asynchronous; poll them as
   * tools), undo/restore (a script that rewinds itself mid-run is unreadable),
   * and run_script itself (no recursion).
   */
  const scriptCommands: Record<string, (args: Record<string, unknown>) => Promise<unknown>> = {
    get_project_summary: async () => summarizeTimeline(requireSession().store.doc),
    get_timeline: async () => timelineDetail(requireSession().store.doc),
    get_clip: async (args) => {
      const s = requireSession();
      const clipId = String(args['clipId'] ?? '');
      const clip = s.store.doc.clips[clipId];
      if (!clip) throw new Error(`unknown clip ${clipId}`);
      const media = s.store.doc.media[clip.media];
      return { clip: clipDetail(clip, media), media: media ? mediaSummary(media) : null };
    },
    get_selection: async () => ({
      hasSelection: false,
      mode: 'standalone',
      note: 'no UI is attached to this server, so there is nothing selected',
    }),
    list_media: async () => Object.values(requireSession().store.doc.media).map(mediaSummary),
    import_media: async (args) => {
      const s = requireSession();
      const path = args['path'];
      if (typeof path !== 'string') throw new Error('import_media needs a "path" string');
      const { id, item } = await s.importMedia(path, args['copy'] === true);
      return { ok: true, mediaId: id, media: mediaSummary(item) };
    },
    apply_edits: async (args) => {
      const s = requireSession();
      const rawOps = args['ops'];
      if (!Array.isArray(rawOps) || rawOps.length === 0) {
        throw new Error('apply_edits needs a non-empty "ops" array');
      }
      const ops: EditOpInput[] = [];
      for (let i = 0; i < rawOps.length; i++) {
        const check = editOpInput.safeParse(rawOps[i]);
        if (!check.success) {
          throw new Error(`invalid edit op at index ${i}: ${JSON.stringify(check.error.issues)}`);
        }
        ops.push(check.data);
      }
      const options: { description?: string; batchId?: string } = {};
      if (typeof args['description'] === 'string') options.description = args['description'];
      if (typeof args['batchId'] === 'string') options.batchId = args['batchId'];
      const { snapshotId, outcome } = await s.applyEdits(await resolveOps(ops, s.directory), options);
      if (!outcome.ok) {
        return { ok: false, failedOpIndex: outcome.failedOpIndex, issues: outcome.issues, autoSnapshotId: snapshotId };
      }
      return { ok: true, results: outcome.results, autoSnapshotId: snapshotId };
    },
    snapshot_project: async (args) => ({
      ok: true,
      snapshotId: requireSession().store.snapshot(String(args['label'] ?? 'script snapshot')),
    }),
    get_history: async () => requireSession().store.history().slice(-100),
  };
  const SCRIPT_ALLOW: ReadonlySet<string> = new Set(Object.keys(scriptCommands));

  server.registerTool(
    'run_script',
    {
      description:
        'ESCAPE HATCH, OFF BY DEFAULT PER PROJECT (Doc 02 §6.1). Runs an ordered list of ' +
        'allow-listed COMMAND-API steps in one round trip — not shell, not JavaScript, nothing ' +
        'that can reach the filesystem or the network. Each step is {cmd, args, as?}; a later step ' +
        'may reference an earlier result with ${0.results.0.created.0} (or ${label.path} when you ' +
        'set "as"), which is how you do add_track-then-add_clip in ONE call despite ids being ' +
        'minted at apply time. Use it for the long tail — dozens of imports, a per-clip pass over ' +
        'a long sequence — not for things a single tool already does. It grants no capability the ' +
        'ordinary tools lack; it only composes them, and no command it can run deletes or ' +
        'overwrites source media. Allow-list: ' +
        [...SCRIPT_ALLOW].sort().join(', ') +
        '. If the project has not enabled it, the refusal tells you exactly what a human must ' +
        'write to turn it on — do NOT try to write that file yourself. Stops at the first failing ' +
        'step and reports how far it got; snapshot first if the script mutates.',
      inputSchema: {
        steps: z
          .array(
            z.object({
              cmd: z.string().describe('Allow-listed command name.'),
              args: z.record(z.string(), z.unknown()).optional().describe('JSON args; may contain ${ref} references.'),
              as: z.string().optional().describe('Label this step so later steps can say ${label.path}.'),
            }),
          )
          .min(1)
          .describe('Steps, run in order, stopping at the first failure.'),
        description: z.string().optional().describe('Human-readable description for history.'),
      },
    },
    guarded(
      async (args: {
        steps: Array<{ cmd: string; args?: Record<string, unknown> | undefined; as?: string | undefined }>;
        description?: string | undefined;
      }) => {
        const s = requireSession();
        const permission = await readScriptPermission(s.directory);
        if (!permission.enabled) {
          return errorResult(disabledRefusal(s.directory, permission));
        }
        const outcome = await runScriptSteps({
          steps: args.steps,
          allow: SCRIPT_ALLOW,
          maxSteps: permission.maxSteps,
          invoke: async (cmd, callArgs) => scriptCommands[cmd]!(callArgs),
          isFailure: (result) =>
            typeof result === 'object' && result !== null && (result as { ok?: boolean }).ok === false,
        });
        const body = { ...outcome, stepCount: args.steps.length, description: args.description ?? null };
        return outcome.ok ? jsonResult(body) : errorResult(body);
      },
    ),
  );

  registerRecipePrompts(server, 'standalone');

  return server;
}

async function openFromEnv(): Promise<void> {
  const dir = process.env['SANGAM_PROJECT_DIR'];
  if (!dir) return;
  try {
    session = await ProjectSession.open(dir);
    console.error(`sangam-mcp: opened project at ${dir}`);
  } catch (err) {
    console.error(
      `sangam-mcp: could not open SANGAM_PROJECT_DIR (${dir}): ${(err as Error).message} — ` +
        'starting without an active project',
    );
  }
}

/**
 * The live-mode URL, or null for standalone. Exported for the test that pins
 * the packaged-manifest cases.
 */
export function liveUrlFromEnv(raw: string | undefined): string | null {
  const value = (raw ?? '').trim();
  if (value === '') return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    console.error(
      `sangam-mcp: SANGAM_CONNECT_URL is not a URL (${JSON.stringify(value)}) — starting in ` +
        'standalone mode. Live mode wants the running app\'s command API, normally ' +
        'http://127.0.0.1:5175/api/command.',
    );
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    console.error(
      `sangam-mcp: SANGAM_CONNECT_URL must be http or https (got ${parsed.protocol}) — starting ` +
        'in standalone mode.',
    );
    return null;
  }
  return value;
}

export async function main(): Promise<void> {
  // Live-connect mode: forward every tool to a running Sangam app so Claude
  // Desktop and the user share one timeline. Standalone mode otherwise.
  //
  // The value is checked rather than merely tested for truthiness because in a
  // packaged `.mcpb` it comes from `${user_config.connect_url}` — a template
  // the host substitutes. An unset optional field can arrive as an empty
  // string or, if a host ever leaves the placeholder in, as literal text. Both
  // must land in standalone mode with a reason printed, not in live mode
  // pointed at nonsense.
  const connectUrl = liveUrlFromEnv(process.env['SANGAM_CONNECT_URL']);
  if (connectUrl) {
    const { createLiveProxyServer } = await import('./live-proxy.js');
    const proxy = createLiveProxyServer(connectUrl);
    await proxy.connect(new StdioServerTransport());
    console.error(`sangam-mcp: LIVE mode — forwarding to the Sangam app at ${connectUrl}`);
    return;
  }
  // A user's own .sgfx effects, so the standalone server has the same
  // vocabulary the app does. SANGAM_SGFX_DIR only — this process has no
  // Electron `userData` to fall back on, and inventing an OS-specific guess
  // here would be a second place that has to agree with the app's.
  const sgfx = applySgfxRuntime(undefined);
  if (sgfx.dir !== null) console.error(`sangam-mcp: ${sgfx.summary}`);

  await openFromEnv();
  const server = createServer();
  await server.connect(new StdioServerTransport());
  console.error('sangam-mcp: server ready on stdio (standalone mode)');
}

/** Start, and turn any failure into one line plus a non-zero exit. */
export function start(): void {
  void main().catch((err: unknown) => {
    console.error('sangam-mcp: fatal:', err);
    process.exit(1);
  });
}

// Self-start ONLY when this module is what node was pointed at. Importing a
// module must not open a stdio transport: `bin/sangam-mcp.js` calls start()
// explicitly, and every test that imports a helper from here used to spin up
// a real server as a side effect of the import.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  start();
}
