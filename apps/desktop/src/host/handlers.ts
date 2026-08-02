/**
 * The engine host: every command in src/shared/commands.ts implemented over
 * one active ProjectSession (Doc 02 §2 — the UI and Claude drive the engine
 * through the SAME validated command API).
 *
 * The HTTP dev server (dev-server.ts) and the Electron IPC bridge
 * (electron/main.cjs) both serve exactly this map. Handlers never throw
 * across the wire: every failure becomes an { error: { code, message,
 * issues? } } envelope.
 *
 * This file (and everything it imports from src/host) must stay runnable
 * under `node --experimental-strip-types`: types only — no enums, no
 * namespaces, no parameter properties.
 *
 * That constraint is also what makes SHIPPING cheap. `tsconfig.host.json`
 * compiles src/host + src/shared to dist/host/*.js with
 * `rewriteRelativeImportExtensions`, so the `./x.ts` specifiers strip-types
 * requires become `./x.js` on the way out and a packaged app needs no
 * TypeScript loader at all (docs/engineering/packaging.md, blocker 1). Keep
 * the constraint and shipping the host stays one `tsc` invocation; break it
 * and the emit stops matching the source.
 */

import { execFile } from 'node:child_process';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { basename, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  ColorMatchError,
  DocumentError,
  TemplateError,
  createTemplate,
  cuesToWords,
  ffmpegBin,
  findRelinkCandidates,
  mediaOnline,
  matchClipColor,
  parseSubtitles,
  remapWordsToTimeline,
  SubtitleError,
  SyncError,
  analyzeSync,
  declinedEffects,
  mediaAbsolutePath,
  summarizeTimeline,
  type ColorStats,
  type ContactSheetRequest,
  type EditOp,
  type FrameRequest,
  type SourceWord,
} from '@sangam/engine';
import { fromSeconds, rt, toSeconds, type ProjectSettings, type RationalTime } from '@sangam/formats';
import { AiJobError, runAiDoctor } from '@sangam/mcp/ai-jobs';
import { aiWorkerSrc, pythonBin } from '@sangam/mcp/transcribe';
import { catalogueSections, wantsMachine } from '@sangam/mcp/capabilities';
import { MediaVisionError, ProjectSession, UrlImportError } from '@sangam/mcp/session';
import { captionStyleInput, captionWordInput, editOpInput, type EditOpInput } from '@sangam/mcp/ops-schema';
import {
  HOST_SCRIPT_COMMANDS,
  ScriptError,
  disabledRefusal,
  readScriptPermission,
  runScriptSteps,
} from '@sangam/mcp/run-script';
import {
  TemplateStoreError,
  listTemplates,
  resolveOps,
  saveTemplate,
  summarizeTemplate,
} from '@sangam/mcp/templates';
import { timeInput, toRational } from '@sangam/mcp/time-input';
import { estimateAiJobCommand, isAiJobKind, runAiJobCommand } from './ai-jobs.ts';
import { resolveFfmpegRuntime } from './ffmpeg-runtime.ts';
import { ModelError, deleteModel, listModels } from './models.ts';
import {
  ClaudeDesktopError,
  MCP_SERVER_NAME,
  buildServerEntry,
  installClaudeDesktopConfig,
  locateMcpLauncher,
  readClaudeDesktopConfig,
  runtimeCommand,
  type McpServerEntry,
} from './claude-desktop.ts';
import { McpBridgeError, noBridgeStatus, type McpBridge } from './mcp-bridge.ts';
import { probeProjectDir, suggestProjectDir, unknownShell, type ShellInfo } from './shell.ts';
import type { CommandError, CommandMap, CommandName, CommandResponse } from '../shared/commands.ts';

/**
 * What the user has selected in the app, reported by the UI (set_selection)
 * and read by agents (get_selection).
 *
 * WHY IT LIVES HERE. Selection is view state: putting it in the .sangam
 * document would make clicking a clip a saved, undoable change, and the
 * document rules (Doc 02 §4) reserve the file for the edit itself. But
 * leaving it in the React store makes it unreadable to every client that is
 * not the React app — including the MCP server, which is the whole point of
 * get_selection. The host process is the one place BOTH sides already meet:
 * it is per-app-instance, ephemeral, never saved, and already holds exactly
 * this class of state (seq, visionSeq). So the UI reports here, and agents
 * read from here.
 */
export interface HostSelection {
  clipIds: string[];
  playheadSeconds: number;
  workspace: string | null;
  sourceMediaId: string | null;
  /** Date.now() when the app last reported — lets get_selection admit staleness. */
  reportedAt: number;
}

/** Mutable host state: one active project session at a time. */
export interface HostState {
  session: ProjectSession | null;
  /** Bumped on every successful document mutation, by any client. */
  seq?: number;
  /** Bumped on every frame/contact-sheet render, by any client. */
  visionSeq?: number;
  /** Last selection reported by the UI; undefined until it reports. */
  selection?: HostSelection;
  /**
   * The loopback command API's on/off switch, installed by whoever owns the
   * server: electron/main.cjs declares uiTransport 'ipc' (the window uses IPC,
   * so the port is purely for MCP and is safe to close), dev-server.ts's CLI
   * declares 'http' (the browser UI reaches the engine through it, so it is
   * not). Undefined in a process that runs no server at all — vitest driving
   * the handler map, for instance — and get_mcp_status says so rather than
   * inventing a state. See src/host/mcp-bridge.ts.
   */
  mcp?: McpBridge;
  /**
   * What kind of shell owns this process, declared by whoever owns it:
   * electron/main.cjs says 'electron' (native dialogs, IPC to the window),
   * dev-server.ts's CLI says 'browser'. Undefined in a process that declared
   * nothing, and `get_shell_info` then answers 'unknown' rather than guessing.
   *
   * Same shape of declaration as `mcp`'s `uiTransport`, and for the same
   * reason — in fact the two are derived from ONE field so they cannot drift
   * (src/host/shell.ts).
   */
  shell?: ShellInfo;
}

/** Commands whose success means the document (or active project) changed. */
const MUTATING_COMMANDS: ReadonlySet<CommandName> = new Set<CommandName>([
  'create_project',
  'open_project',
  'import_media',
  'import_media_from_url',
  'apply_edits',
  'add_captions',
  'set_caption_style',
  'set_effect_params',
  'undo',
  'restore_snapshot',
]);

/**
 * Renders that count as somebody LOOKING at the project — they raise the
 * "Claude is viewing this frame" chip unless tagged source:'ui'. The bin's
 * poster frames (get_media_thumbnail) and the timeline's audio strips
 * (get_waveform) are deliberately absent: the UI fires those constantly, and a
 * transparency signal that is always on means nothing. The agent-facing
 * filmstrip/waveform commands are separate names for exactly that reason.
 */
const VISION_COMMANDS: ReadonlySet<CommandName> = new Set<CommandName>([
  'get_frame',
  'get_contact_sheet',
  'get_scope',
  'get_clip_thumbnails',
  'get_waveform_image',
]);

export type CommandHandlers = {
  [C in CommandName]: (args: CommandMap[C]['args']) => Promise<CommandResponse<C>>;
};

type Args<C extends CommandName> = CommandMap[C]['args'];

const execFileAsync = promisify(execFile);
const round3 = (n: number): number => Math.round(n * 1000) / 1000;

// Where the Python worker and interpreter are: ONE resolver, shared with the
// MCP server (mcp/src/transcribe.ts), read at CALL time. These were duplicated
// here as module-scope constants and the copy walked up four directories from
// import.meta.url — right in a checkout, and inside the asar once packed.

/**
 * The port the loopback command API uses when nobody has started it — read at
 * CALL time, matching dev-server.ts, so a process with no bridge still reports
 * the address it WOULD use rather than a hard-coded guess.
 */
function defaultLoopbackPort(): number {
  const raw = Number(process.env['PORT'] ?? 5175);
  return Number.isInteger(raw) && raw > 0 ? raw : 5175;
}

/** Thrown inside handlers to reach the wire with a specific error code. */
class HostError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function commandError(code: string, message: string, issues?: unknown): CommandError {
  return { error: { code, message, ...(issues !== undefined ? { issues } : {}) } };
}

/** Never throw across the wire: every failure becomes an error envelope. */
function guarded<A, R>(fn: (args: A) => Promise<R>): (args: A) => Promise<R | CommandError> {
  return async (args: A) => {
    try {
      return await fn(args);
    } catch (err) {
      if (err instanceof HostError) return commandError(err.code, err.message);
      if (err instanceof McpBridgeError) return commandError(err.code, err.message);
      if (err instanceof ClaudeDesktopError) return commandError(err.code, err.message);
      if (err instanceof MediaVisionError) return commandError(err.code, err.message);
      if (err instanceof UrlImportError) return commandError(err.code, err.message);
      if (err instanceof ScriptError) return commandError(err.code, err.message, err.detail);
      if (err instanceof TemplateStoreError) {
        return commandError(err.code, err.message, err.issues.length > 0 ? err.issues : undefined);
      }
      if (err instanceof TemplateError) return commandError('template.invalid', err.message, err.issues);
      if (err instanceof DocumentError) return commandError('invalid_document', err.message, err.issues);
      return commandError('engine_error', err instanceof Error ? err.message : String(err));
    }
  };
}

function requireSession(state: HostState): ProjectSession {
  if (!state.session) {
    throw new HostError('no_project', 'no active project — call create_project or open_project first');
  }
  return state.session;
}

function parseTime(value: unknown, field: string): RationalTime {
  const check = timeInput.safeParse(value);
  if (!check.success) {
    throw new HostError('bad_time', `${field} must be plain seconds or a {num, den} rational`);
  }
  return toRational(check.data);
}

function requirePositiveInt(value: number | undefined, field: string): void {
  if (value !== undefined && (!Number.isInteger(value) || value <= 0)) {
    throw new HostError('bad_args', `${field} must be a positive integer`);
  }
}

/** Naive mime by extension — enough for bin thumbnails and preview mp4s. */
const MIME_BY_EXT: Record<string, string> = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  srt: 'text/plain',
  txt: 'text/plain',
  json: 'application/json',
};

function mimeForPath(path: string): string {
  const ext = extname(path).replace(/^\./, '').toLowerCase();
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

/** First stdout/stderr line of a command, or null when it cannot run. */
async function commandFirstLine(command: string, args: string[]): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, { maxBuffer: 4 * 1024 * 1024 });
    const text = stdout.trim() || stderr.trim();
    return text.split('\n')[0] ?? null;
  } catch {
    return null;
  }
}

function roundStats(stats: ColorStats): Record<string, number> {
  return Object.fromEntries(Object.entries(stats).map(([k, v]) => [k, round3(v)]));
}

/** True when `import sangam_ai.transcribe` succeeds under the ai-worker PYTHONPATH. */
async function aiWorkerAvailable(): Promise<boolean> {
  try {
    await execFileAsync(pythonBin(), ['-c', 'import sangam_ai.transcribe'], {
      env: { ...process.env, PYTHONPATH: aiWorkerSrc() },
      maxBuffer: 1024 * 1024,
    });
    return true;
  } catch {
    return false;
  }
}

export function createHandlers(state: HostState): CommandHandlers {
  state.seq ??= 0;
  state.visionSeq ??= 0;
  // Probed once per host lifetime; ffmpeg's encoder list cannot change underneath us.
  let encoderCapabilities: Promise<CommandMap['get_export_capabilities']['result']> | null = null;
  const base: CommandHandlers = {
    poll_state: guarded(async (_args: Args<'poll_state'>) =>
      Promise.resolve({
        seq: state.seq ?? 0,
        visionSeq: state.visionSeq ?? 0,
        project: state.session?.directory ?? null,
      }),
    ),
    create_project: guarded(async (args: Args<'create_project'>) => {
      requirePositiveInt(args.width, 'width');
      requirePositiveInt(args.height, 'height');
      const fps = args.fps ?? 30;
      if (!Number.isFinite(fps) || fps <= 0) {
        throw new HostError('bad_args', 'fps must be a positive number');
      }
      const settings: ProjectSettings = {
        width: args.width ?? 1080,
        height: args.height ?? 1920,
        fps: Number.isInteger(fps) ? rt(fps, 1) : fromSeconds(fps),
        sampleRate: 48000,
      };
      // Passing a frame size NAMES the format, so the first imported clip must
      // not replace it (Sequence.autoConform). Taking the default keeps the
      // NLE behaviour of adopting the footage.
      const named = args.width !== undefined || args.height !== undefined;
      state.session = await ProjectSession.create(args.directory, args.name, settings, {
        ...(named ? { autoConform: false } : {}),
      });
      return { projectId: state.session.store.doc.id, directory: state.session.directory };
    }),

    open_project: guarded(async (args: Args<'open_project'>) => {
      state.session = await ProjectSession.open(args.directory);
      return { projectId: state.session.store.doc.id, directory: state.session.directory };
    }),

    /**
     * `sequence` DESCRIBES another timeline without switching to it. Opening
     * one is a visible act in live mode (the app follows `set_active_sequence`
     * and the user's workspace changes under them); reading one must not be.
     */
    get_summary: guarded(async (args: Args<'get_summary'>) => {
      return summarizeTimeline(
        requireSession(state).store.doc,
        args.sequence !== undefined ? { sequence: args.sequence } : undefined,
      );
    }),

    list_media: guarded(async (args: Args<'list_media'>) => {
      const s = requireSession(state);
      const doc = s.store.doc;
      return {
        media: Object.values(doc.media).map((item) => ({
          id: item.id,
          path: item.path,
          kind: item.kind,
          durationSeconds: round3(toSeconds(item.dur)),
          hasAudio: item.hasAudio,
          hasProxy: item.proxy !== undefined,
          ...(item.width !== undefined ? { width: item.width } : {}),
          ...(item.height !== undefined ? { height: item.height } : {}),
          // Checked, not stored: "offline" is a fact about the filesystem
          // right now, and writing it into the document would go stale the
          // moment somebody plugs the drive back in.
          online: mediaOnline(item),
          ...(item.sizeBytes !== undefined ? { sizeBytes: item.sizeBytes } : {}),
        })),
        // Only when asked. Walking a folder is not free, and the answer is
        // useless unless something is actually missing.
        ...(typeof args.searchDir === 'string' && args.searchDir !== ''
          ? { relinkCandidates: findRelinkCandidates(doc, args.searchDir) }
          : {}),
      };
    }),

    import_media: guarded(async (args: Args<'import_media'>) => {
      const s = requireSession(state);
      const { id, item } = await s.importMedia(args.path, args.copy ?? true);
      return { mediaId: id, kind: item.kind, durationSeconds: round3(toSeconds(item.dur)) };
    }),

    import_media_from_url: guarded(async (args: Args<'import_media_from_url'>) => {
      const s = requireSession(state);
      if (typeof args.url !== 'string') {
        throw new HostError('bad_args', 'import_media_from_url needs a "url" string');
      }
      const options: {
        fileName?: string;
        maxBytes?: number;
        timeoutMs?: number;
      } = {};
      if (args.fileName !== undefined) options.fileName = args.fileName;
      if (args.maxBytes !== undefined) {
        if (!Number.isFinite(args.maxBytes) || args.maxBytes <= 0) {
          throw new HostError('bad_args', 'maxBytes must be a positive number of bytes');
        }
        options.maxBytes = args.maxBytes;
      }
      if (args.timeoutMs !== undefined) {
        if (!Number.isFinite(args.timeoutMs) || args.timeoutMs <= 0) {
          throw new HostError('bad_args', 'timeoutMs must be a positive number of milliseconds');
        }
        options.timeoutMs = args.timeoutMs;
      }
      const res = await s.importMediaFromUrl(args.url, options);
      return {
        mediaId: res.id,
        kind: res.item.kind,
        durationSeconds: round3(toSeconds(res.item.dur)),
        fileName: res.fileName,
        path: res.item.path,
        bytes: res.bytes,
        contentType: res.contentType,
        finalUrl: res.finalUrl,
        redirects: res.redirects,
      };
    }),

    apply_edits: guarded(async (args: Args<'apply_edits'>) => {
      const s = requireSession(state);
      if (!Array.isArray(args.ops) || args.ops.length === 0) {
        return commandError('bad_op', 'ops must be a non-empty array of edit operations');
      }
      const parsed: EditOpInput[] = [];
      for (let i = 0; i < args.ops.length; i++) {
        const check = editOpInput.safeParse(args.ops[i]);
        if (!check.success) {
          return commandError('bad_op', `invalid edit op at index ${i}`, check.error.issues);
        }
        parsed.push(check.data);
      }
      const options: { description?: string; batchId?: string } = {};
      if (args.description !== undefined) options.description = args.description;
      if (args.batchId !== undefined) options.batchId = args.batchId;
      // resolveOps turns wire ops into engine ops, loading a template named by
      // instantiate_template out of <project>/templates/ on the way — that is
      // why an agent passes "podcast-lower-third", not 10 kB of design JSON.
      const ops = await resolveOps(parsed, s.directory);
      // ProjectSession.applyEdits auto-snapshots BEFORE the batch (same as the MCP server).
      const { snapshotId, outcome } = await s.applyEdits(ops, options);
      if (!outcome.ok) {
        return { ok: false, issues: outcome.issues, autoSnapshotId: snapshotId };
      }
      return {
        ok: true,
        results: outcome.results.map((r) => ({ op: r.op, created: r.created, warnings: r.warnings })),
        autoSnapshotId: snapshotId,
      };
    }),

    get_frame: guarded(async (args: Args<'get_frame'>) => {
      const s = requireSession(state);
      const req: FrameRequest = { at: parseTime(args.at, 'at'), width: args.width ?? 960 };
      if (args.quality !== undefined) req.quality = args.quality;
      if (args.includeCaptions !== undefined) req.includeCaptions = args.includeCaptions;
      if (args.sequence !== undefined) req.sequence = args.sequence;
      const frame = await s.renderer.renderFrame(s.store.doc, req);
      return {
        pngBase64: frame.png.toString('base64'),
        widthPx: frame.widthPx,
        heightPx: frame.heightPx,
        atSeconds: frame.atSeconds,
      };
    }),

    get_scope: guarded(async (args: Args<'get_scope'>) => {
      const s = requireSession(state);
      const scope = await s.renderer.renderScope(s.store.doc, {
        at: parseTime(args.at, 'at'),
        kind: args.kind,
        ...(args.width !== undefined ? { width: args.width } : {}),
        ...(args.sequence !== undefined ? { sequence: args.sequence } : {}),
      });
      return {
        pngBase64: scope.png.toString('base64'),
        widthPx: scope.widthPx,
        heightPx: scope.heightPx,
        atSeconds: scope.atSeconds,
      };
    }),

    make_proxy: guarded(async (args: Args<'make_proxy'>) => {
      const s = requireSession(state);
      const job = s.makeProxy(args.mediaId, () => {
        state.seq = (state.seq ?? 0) + 1;
      });
      return { jobId: job.id };
    }),

    // The TIMELINE's audio strips: a whole media item, drawn by the same
    // session helper the agent-facing get_waveform_image uses. It keeps its
    // own name (and stays out of VISION_COMMANDS) because the UI calls it on
    // every render and must not raise the "Claude is viewing" chip.
    get_waveform: guarded(async (args: Args<'get_waveform'>) => {
      const s = requireSession(state);
      const wave = await s.waveformImage({
        mediaId: args.mediaId,
        ...(args.width !== undefined ? { width: args.width } : { width: 1024 }),
        ...(args.height !== undefined ? { height: args.height } : { height: 64 }),
      });
      return { pngBase64: wave.png.toString('base64'), widthPx: wave.widthPx, heightPx: wave.heightPx };
    }),

    /**
     * Waveform sync for multicam. Reads the files, returns offsets, changes
     * nothing — the grouping is `apply_edits { op: 'create_multicam' }`.
     */
    analyze_sync: guarded(async (args: Args<'analyze_sync'>) => {
      const s = requireSession(state);
      const ids = Array.isArray(args.mediaIds) ? args.mediaIds : [];
      if (ids.length < 2) throw new HostError('bad_args', 'analyze_sync needs at least two media ids');
      const paths: string[] = [];
      for (const id of ids) {
        const media = s.store.doc.media[id];
        if (!media) throw new HostError('not_found', `no media ${id}`);
        if (!media.hasAudio) {
          throw new HostError('no_audio', `media ${id} has no audio, so there is nothing to sync on`);
        }
        paths.push(mediaAbsolutePath(media, s.directory));
      }
      try {
        const results = await analyzeSync(paths, {
          ...(args.maxSeconds !== undefined ? { maxSeconds: args.maxSeconds } : {}),
          ...(args.maxOffsetSeconds !== undefined ? { maxOffsetSeconds: args.maxOffsetSeconds } : {}),
        });
        const warnings: string[] = [];
        const angles = results.map((r, i) => {
          // A weak match is NOT a failure — a second camera that only caught
          // the tail of the room noise can still be right — but shipping the
          // number without saying it is weak is how a silently wrong sync
          // reaches a timeline.
          if (i > 0 && r.confidence < 4) {
            warnings.push(
              `${ids[i]}: low confidence (${r.confidence.toFixed(1)}) — check this angle by eye, ` +
                'or give it a longer window with maxSeconds',
            );
          }
          return {
            mediaId: ids[i]!,
            offsetSeconds: r.offsetSeconds,
            confidence: r.confidence === Infinity ? 999 : Number(r.confidence.toFixed(2)),
            analyzedSeconds: r.analyzedSeconds,
          };
        });
        return { angles, warnings };
      } catch (err) {
        if (err instanceof SyncError) throw new HostError(err.code, err.message);
        throw err;
      }
    }),

    get_media_thumbnail: guarded(async (args: Args<'get_media_thumbnail'>) => {
      const s = requireSession(state);
      const media = s.store.doc.media[args.mediaId];
      if (!media) throw new HostError('not_found', `no media ${args.mediaId}`);
      if (media.kind === 'audio') throw new HostError('no_video', `media ${args.mediaId} has no video stream`);
      if (media.kind === 'adjustment' || media.kind === 'text') {
        throw new HostError('virtual_media', `media ${args.mediaId} is a virtual layer with no source file`);
      }
      const width = Math.min(1920, Math.max(32, Math.round(args.width ?? 320)));
      const dur = toSeconds(media.dur);
      // Default to 1/6 in: far enough past a fade-from-black or slate to be
      // representative, but still cheap to seek to.
      const requested = args.atSeconds ?? (media.kind === 'image' ? 0 : dur / 6);
      const at = round3(Math.min(Math.max(0, requested), Math.max(0, dur - 0.05)));
      const cacheDir = resolve(s.directory, 'cache', 'thumbs');
      const cachePath = resolve(cacheDir, `${args.mediaId}_${width}_${at.toFixed(3)}.png`);
      let bytes: Buffer;
      try {
        bytes = await readFile(cachePath);
      } catch {
        await mkdir(cacheDir, { recursive: true });
        // -ss before -i is the fast (keyframe) seek; a poster frame does not
        // need frame-exactness, and this keeps a 60-item bin responsive.
        await execFileAsync(ffmpegBin(), [
          '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
          ...(media.kind === 'image' ? [] : ['-ss', String(at)]),
          '-i', media.path,
          '-frames:v', '1',
          '-vf', `scale=${width}:-2:flags=bicubic`,
          cachePath,
        ]).catch((err: Error) => {
          throw new HostError('thumbnail_failed', `could not render thumbnail: ${err.message}`);
        });
        bytes = await readFile(cachePath);
      }
      // The height follows the source aspect (scale=-2), so report what the
      // PNG actually says rather than guessing from the media's stored size.
      const heightPx = bytes.readUInt32BE(20);
      return { pngBase64: bytes.toString('base64'), widthPx: bytes.readUInt32BE(16), heightPx, atSeconds: at };
    }),

    get_clip_thumbnails: guarded(async (args: Args<'get_clip_thumbnails'>) => {
      const s = requireSession(state);
      const strip = await s.filmstrip(args);
      return {
        pngBase64: strip.png.toString('base64'),
        widthPx: strip.widthPx,
        heightPx: strip.heightPx,
        mediaId: strip.mediaId,
        fromSeconds: strip.fromSeconds,
        toSeconds: strip.toSeconds,
        tiles: strip.tiles,
        ...(strip.clipId !== undefined ? { clipId: strip.clipId } : {}),
      };
    }),

    get_waveform_image: guarded(async (args: Args<'get_waveform_image'>) => {
      const s = requireSession(state);
      const wave = await s.waveformImage(args);
      return {
        pngBase64: wave.png.toString('base64'),
        widthPx: wave.widthPx,
        heightPx: wave.heightPx,
        mediaId: wave.mediaId,
        fromSeconds: wave.fromSeconds,
        toSeconds: wave.toSeconds,
        ...(wave.clipId !== undefined ? { clipId: wave.clipId } : {}),
      };
    }),

    set_selection: guarded(async (args: Args<'set_selection'>) => {
      // View state only: no document write, no seq bump, nothing saved.
      const ids = Array.isArray(args.selectedClipIds)
        ? args.selectedClipIds.filter((id): id is string => typeof id === 'string')
        : [];
      const previous = state.selection;
      state.selection = {
        clipIds: ids,
        playheadSeconds:
          typeof args.playheadSeconds === 'number' && Number.isFinite(args.playheadSeconds)
            ? args.playheadSeconds
            : (previous?.playheadSeconds ?? 0),
        workspace: typeof args.workspace === 'string' ? args.workspace : (previous?.workspace ?? null),
        sourceMediaId:
          args.sourceMediaId !== undefined ? args.sourceMediaId : (previous?.sourceMediaId ?? null),
        reportedAt: Date.now(),
      };
      return { ok: true };
    }),

    get_selection: guarded(async (_args: Args<'get_selection'>) => {
      const s = requireSession(state);
      const selection = state.selection;
      if (!selection) {
        return {
          hasSelection: false,
          selectedClipIds: [],
          clips: [],
          staleClipIds: [],
          playheadSeconds: null,
          workspace: null,
          sourceMediaId: null,
          reportedSecondsAgo: null,
          note:
            'the app has not reported a selection yet (no UI attached, or nothing clicked since it ' +
            'started) — ask the user which clip they mean, or pick one from get_summary. Nothing ' +
            'here is guessed.',
        };
      }
      const doc = s.store.doc;
      const clips = [];
      const staleClipIds: string[] = [];
      for (const id of selection.clipIds) {
        const clip = doc.clips[id];
        if (!clip) {
          // Deleted since the app reported it: say so instead of silently dropping.
          staleClipIds.push(id);
          continue;
        }
        const media = doc.media[clip.media];
        const label =
          media === undefined
            ? undefined
            : media.kind === 'text'
              ? 'Text layer'
              : media.kind === 'shape'
                ? 'Shape layer'
                : media.kind === 'adjustment'
                  ? 'Adjustment layer'
                  : basename(media.path);
        clips.push({
          id: clip.id,
          track: clip.track,
          media: clip.media,
          startSeconds: round3(toSeconds(clip.start)),
          durationSeconds: round3(toSeconds(clip.dur)),
          endSeconds: round3(toSeconds(clip.start) + toSeconds(clip.dur)),
          inSeconds: round3(toSeconds(clip.in)),
          speed: `${clip.speed.num}/${clip.speed.den}`,
          volume: clip.volume,
          fx: clip.fx,
          ...(label !== undefined ? { label } : {}),
        });
      }
      return {
        hasSelection: clips.length > 0,
        selectedClipIds: selection.clipIds,
        clips,
        staleClipIds,
        playheadSeconds: round3(selection.playheadSeconds),
        workspace: selection.workspace,
        sourceMediaId: selection.sourceMediaId,
        reportedSecondsAgo: round3((Date.now() - selection.reportedAt) / 1000),
        ...(clips.length === 0
          ? {
              note:
                staleClipIds.length > 0
                  ? 'the clips the app reported no longer exist (deleted since) — the playhead is still good'
                  : 'nothing is selected in the app; the playhead position is still good',
            }
          : {}),
      };
    }),

    get_contact_sheet: guarded(async (args: Args<'get_contact_sheet'>) => {
      const s = requireSession(state);
      const req: ContactSheetRequest = { count: args.count ?? 9 };
      if (args.columns !== undefined) req.columns = args.columns;
      if (args.tileWidth !== undefined) req.tileWidth = args.tileWidth;
      if (args.sequence !== undefined) req.sequence = args.sequence;
      const sheet = await s.renderer.renderContactSheet(s.store.doc, req);
      return { pngBase64: sheet.png.toString('base64'), widthPx: sheet.widthPx, heightPx: sheet.heightPx };
    }),

    transcribe: guarded(async (args: Args<'transcribe'>) => {
      const s = requireSession(state);
      const outcome = await s.transcribe(args.mediaId, args.backend ?? 'auto', args.langMode ?? 'hinglish');
      if (!outcome.ok) {
        return { ok: false, code: outcome.code, message: outcome.message };
      }
      return {
        ok: true,
        words: outcome.words.map((w) => ({ text: w.text, start: w.start, dur: w.dur, line: w.line })),
        stats: {
          wordCount: outcome.stats.wordCount,
          backend: outcome.stats.backend,
          lang: outcome.stats.lang,
        },
      };
    }),

    add_captions: guarded(async (args: Args<'add_captions'>) => {
      const s = requireSession(state);
      if (!Array.isArray(args.words) || args.words.length === 0) {
        return commandError('bad_op', 'words must be a non-empty array of {text, start, dur, line?}');
      }
      const styleCheck = captionStyleInput.safeParse(args.style ?? 'karaoke_fill');
      if (!styleCheck.success) {
        return commandError('bad_op', `unknown caption style "${String(args.style)}"`, styleCheck.error.issues);
      }
      let items: SourceWord[] = [];
      for (let i = 0; i < args.words.length; i++) {
        const check = captionWordInput.safeParse(args.words[i]);
        if (!check.success) {
          return commandError('bad_op', `invalid caption word at index ${i}`, check.error.issues);
        }
        items.push({
          text: check.data.text,
          start: toRational(check.data.start),
          dur: toRational(check.data.dur),
          line: check.data.line ?? 0,
        });
      }
      // Transcribe output carries SOURCE-media times; remap through the placed
      // clips of that media so words land where their footage actually plays
      // (mirrors mcp/src/server.ts).
      let dropped = 0;
      if (args.remapFromMedia !== undefined) {
        const before = items.length;
        items = remapWordsToTimeline(s.store.doc, args.remapFromMedia, items);
        dropped = before - items.length;
        if (items.length === 0) {
          return commandError(
            'captions.no_words_on_timeline',
            'no words remained after remapping — none of the transcript words fall inside ' +
              'the placed clips of that media',
          );
        }
      }
      const op: EditOp = {
        op: 'add_caption_track',
        style: styleCheck.data,
        lang: args.lang ?? 'hi-Latn',
        items,
        ...(args.verticalPosition !== undefined ? { verticalPosition: args.verticalPosition } : {}),
      };
      const { snapshotId, outcome } = await s.applyEdits([op], {
        description:
          `add captions (${items.length} words` +
          (dropped > 0 ? `, ${dropped} dropped by timeline remap` : '') +
          ')',
      });
      if (!outcome.ok) {
        return commandError('captions.failed', `add_caption_track failed (snapshot ${snapshotId})`, outcome.issues);
      }
      const captionTrackId = outcome.results[0]?.created[0];
      return {
        ok: true,
        wordCount: items.length,
        droppedByRemap: dropped,
        ...(captionTrackId !== undefined ? { captionTrackId } : {}),
      };
    }),

    /**
     * Subtitle import (Doc 01 §6). The FILE is read here, in the host, for the
     * same reason `import_media_from_url` downloads here: the browser cannot
     * read the user's disk, and the parse belongs next to the thing that owns
     * the document.
     *
     * The warnings are returned rather than logged. Per-word times in a
     * subtitle file are estimated, inline styling is dropped, and overlapping
     * cues are shortened — a caller that shows a success tick and hides those
     * has misled the user about what is now on their timeline.
     */
    import_captions: guarded(async (args: Args<'import_captions'>) => {
      const s = requireSession(state);
      const hasPath = typeof args.path === 'string' && args.path.trim() !== '';
      const hasText = typeof args.text === 'string' && args.text.trim() !== '';
      if (hasPath === hasText) {
        return commandError(
          'bad_args',
          'import_captions needs exactly one of "path" (a file on this machine) or "text" ' +
            '(the file content, for a browser-picked file)',
        );
      }
      const styleCheck = captionStyleInput.safeParse(args.style ?? 'karaoke_fill');
      if (!styleCheck.success) {
        return commandError('bad_op', `unknown caption style "${String(args.style)}"`, styleCheck.error.issues);
      }
      const label = hasPath ? basename(args.path!) : (args.fileName ?? 'subtitles');
      let raw: string;
      if (hasPath) {
        try {
          raw = await readFile(args.path!, 'utf8');
        } catch (err) {
          return commandError('captions.unreadable', `could not read ${args.path}: ${(err as Error).message}`);
        }
      } else {
        raw = args.text!;
      }
      let parsed;
      try {
        parsed = parseSubtitles(raw, { fileName: label });
      } catch (err) {
        if (err instanceof SubtitleError) return commandError(err.code, err.message);
        throw err;
      }
      const { words, warnings: wordWarnings } = cuesToWords(parsed.cues);
      const items: SourceWord[] = words.map((w) => ({
        text: w.text,
        start: w.start,
        dur: w.dur,
        line: w.line,
      }));
      // No remapFromMedia: a subtitle file is already in TIMELINE time (it was
      // authored against a finished cut), unlike a transcript, which is in
      // source-media time. Remapping it would move every word.
      const op: EditOp = {
        op: 'add_caption_track',
        style: styleCheck.data,
        lang: args.lang ?? 'hi-Latn',
        items,
        ...(args.verticalPosition !== undefined ? { verticalPosition: args.verticalPosition } : {}),
      };
      const { snapshotId, outcome } = await s.applyEdits([op], {
        description: `import captions from ${label} (${parsed.cues.length} cues)`,
      });
      if (!outcome.ok) {
        return commandError('captions.failed', `add_caption_track failed (snapshot ${snapshotId})`, outcome.issues);
      }
      const captionTrackId = outcome.results[0]?.created[0];
      return {
        ok: true,
        format: parsed.format,
        cueCount: parsed.cues.length,
        wordCount: items.length,
        warnings: [...parsed.warnings, ...wordWarnings],
        ...(captionTrackId !== undefined ? { captionTrackId } : {}),
      };
    }),

    /**
     * Save a caption track as .srt or .ass without encoding the video — the
     * outbound half of Doc 01 §6's subtitle interchange. Synchronous, like
     * export_otio and for the same reason: it is a document walk.
     *
     * ONE implementation, shared with the standalone MCP server
     * (ProjectSession.exportCaptions) — the one-command-API rule.
     */
    export_captions: guarded(async (args: Args<'export_captions'>) => {
      const s = requireSession(state);
      if (args.format !== undefined && args.format !== 'srt' && args.format !== 'ass') {
        return commandError('bad_args', `format must be "srt" or "ass", got ${JSON.stringify(args.format)}`);
      }
      try {
        return await s.exportCaptions({
          ...(args.captionTrackId !== undefined ? { captionTrackId: args.captionTrackId } : {}),
          ...(args.format !== undefined ? { format: args.format } : {}),
          ...(args.fileName !== undefined ? { fileName: args.fileName } : {}),
          ...(args.sequence !== undefined ? { sequence: args.sequence } : {}),
        });
      } catch (err) {
        return commandError('captions.export_failed', (err as Error).message);
      }
    }),

    set_caption_style: guarded(async (args: Args<'set_caption_style'>) => {
      const s = requireSession(state);
      const styleCheck = captionStyleInput.safeParse(args.style);
      if (!styleCheck.success) {
        return commandError('bad_op', `unknown caption style "${String(args.style)}"`, styleCheck.error.issues);
      }
      const { snapshotId, outcome } = await s.applyEdits(
        [{ op: 'set_caption_style', captionTrack: args.captionTrackId, style: styleCheck.data }],
        { description: `set caption style ${styleCheck.data}` },
      );
      if (!outcome.ok) {
        return commandError('captions.failed', `set_caption_style failed (snapshot ${snapshotId})`, outcome.issues);
      }
      return { ok: true };
    }),

    render_preview: guarded(async (args: Args<'render_preview'>) => {
      const s = requireSession(state);
      const preview = await s.renderPreview(
        parseTime(args.start, 'start'),
        parseTime(args.end, 'end'),
        args.width,
        args.sequence,
      );
      return { path: preview.path, durationSeconds: preview.durationSeconds };
    }),

    start_export: guarded(async (args: Args<'start_export'>) => {
      const s = requireSession(state);
      if (args.fps !== undefined && (!Number.isFinite(args.fps) || args.fps <= 0)) {
        throw new HostError('bad_args', 'fps must be a positive number');
      }
      if (args.videoBitrateKbps !== undefined) {
        requirePositiveInt(args.videoBitrateKbps, 'videoBitrateKbps');
      }
      // Everything beyond fileName/overwrite passes straight through to the
      // renderer's ExportRequest (encoder/format validation lives there).
      const options: Parameters<typeof s.startExport>[0] = { fileName: args.fileName ?? 'export.mp4' };
      for (const key of [
        'crf',
        'videoBitrateKbps',
        'encoder',
        'proresProfile',
        'dnxhrProfile',
        'alpha',
        'format',
        'fps',
        'fpsMode',
        'audioBitrateKbps',
        'audioSampleRate',
        'audioChannels',
        'loudnessTargetLufs',
        'loudnessTruePeakDb',
        'startTimecode',
        'writeSrt',
        'burnCaptions',
        'overwrite',
        'sequence',
      ] as const) {
        if (args[key] !== undefined) (options as Record<string, unknown>)[key] = args[key];
      }
      const { job } = await s.startExport(options);
      return { jobId: job.id };
    }),

    /**
     * OpenTimelineIO handoff (Doc 01 §6). Synchronous on purpose: `toOtio` is
     * a pure walk over the document — milliseconds — and putting it behind the
     * job queue would make the caller poll for something already finished.
     *
     * The file is UNIQUIFIED rather than overwritten (the LUT-import
     * discipline): a one-click handoff must never fail on the second click and
     * must never destroy the .otio somebody already sent out.
     */
    export_otio: guarded(async (args: Args<'export_otio'>) => {
      // ONE implementation, shared with the standalone MCP server
      // (ProjectSession.exportOtio) — the one-command-API rule.
      return requireSession(state).exportOtio({
        ...(args.fileName !== undefined ? { fileName: args.fileName } : {}),
        ...(args.rate !== undefined ? { rate: args.rate } : {}),
        ...(args.sequence !== undefined ? { sequence: args.sequence } : {}),
      });
    }),

    /**
     * Save a selection as a `.sgt` (Doc 01 §6). UI-only by design — see the
     * note on the command in src/shared/commands.ts. Every refusal comes back
     * as the format's own machine-readable issues.
     */
    create_template: guarded(async (args: Args<'create_template'>) => {
      const s = requireSession(state);
      if (!Array.isArray(args.clips) || args.clips.length === 0) {
        return commandError('bad_args', 'clips must be a non-empty array of clip ids');
      }
      if (typeof args.name !== 'string' || args.name.trim().length === 0) {
        return commandError('bad_args', 'name must be a non-empty string');
      }
      const { template, warnings } = createTemplate(s.store.doc, {
        clips: args.clips,
        name: args.name.trim(),
        ...(args.description !== undefined ? { description: args.description } : {}),
        ...(args.textSlots !== undefined ? { textSlots: args.textSlots } : {}),
        ...(args.colorSlots !== undefined ? { colorSlots: args.colorSlots } : {}),
      });
      const { fileName, path } = await saveTemplate(s.directory, template);
      const summary = summarizeTemplate(template, fileName, path);
      return {
        id: summary.id,
        name: summary.name,
        fileName: summary.fileName,
        path: summary.path,
        slots: summary.slots,
        warnings,
      };
    }),

    list_templates: guarded(async (_args: Args<'list_templates'>) => {
      return listTemplates(requireSession(state).directory);
    }),

    get_export_capabilities: guarded(async (_args: Args<'get_export_capabilities'>) => {
      encoderCapabilities ??= (async () => {
        // Ask the SAME binary the renderer will spawn, not whatever `ffmpeg`
        // means on PATH: in a packaged app that is the bundled LGPL build
        // (docs/engineering/packaging.md). A missing ffmpeg is reported, not
        // thrown — every encoder is simply false and the reason travels with
        // the answer.
        const runtime = await resolveFfmpegRuntime();
        const { stdout } = runtime.ffmpeg.path
          ? await execFileAsync(runtime.ffmpeg.path, ['-hide_banner', '-encoders'], {
              maxBuffer: 4 * 1024 * 1024,
            }).catch(() => ({ stdout: '' }))
          : { stdout: '' };
        const has = (name: string): boolean => new RegExp(`\\s${name}\\s`).test(stdout);
        return {
          ffmpeg: {
            present: runtime.present,
            source: runtime.ffmpeg.source,
            path: runtime.ffmpeg.path,
            version: runtime.build.version,
            license: runtime.build.license,
            summary: runtime.summary,
            ...(runtime.ffmpeg.reason !== undefined ? { reason: runtime.ffmpeg.reason } : {}),
          },
          encoders: {
            x264: has('libx264'),
            // ffmpeg lists NVENC when compiled in, but the encoder still fails
            // without an NVIDIA driver at runtime — the UI treats this as
            // "worth offering", and a failed export reports honestly.
            h264_nvenc: has('h264_nvenc'),
            hevc_nvenc: has('hevc_nvenc'),
            vp9: has('libvpx-vp9'),
            // Mastering. `prores_ks` specifically — ffmpeg ships three ProRes
            // encoders and it is the only one that implements 4444 and its
            // alpha plane, so probing for "prores" would answer yes on a build
            // that cannot do the thing this is mostly wanted for.
            prores: has('prores_ks'),
            dnxhr: has('dnxhd'),
            qtrle: has('qtrle'),
          },
          // Which of them can carry TRANSPARENCY, computed from the same probe
          // rather than hard-coded, so a build without prores_ks does not
          // offer an alpha export it cannot produce.
          alphaEncoders: [
            ...(has('prores_ks') ? ['prores'] : []),
            ...(has('qtrle') ? ['qtrle'] : []),
            ...(has('libvpx-vp9') ? ['vp9'] : []),
          ],
        };
      })();
      return encoderCapabilities;
    }),

    match_color: guarded(async (args: Args<'match_color'>) => {
      const s = requireSession(state);
      try {
        const match = await matchClipColor(s.store.doc, args);
        return {
          params: match.params,
          explain: match.explain,
          reference: roundStats(match.reference),
          target: roundStats(match.target),
          referenceAtSeconds: round3(match.referenceAtSeconds),
          atSeconds: round3(match.atSeconds),
        };
      } catch (err) {
        if (err instanceof ColorMatchError) return commandError(err.code, err.message);
        throw err;
      }
    }),

    import_lut: guarded(async (args: Args<'import_lut'>) => {
      const s = requireSession(state);
      if (typeof args.fileName !== 'string' || typeof args.base64 !== 'string' || args.base64.length === 0) {
        return commandError('bad_args', 'import_lut needs { fileName, base64 }');
      }
      if (args.base64.length > 24 * 1024 * 1024) {
        return commandError('too_large', 'LUT file exceeds 16 MB — that is not a .cube LUT');
      }
      return s.importLut(args.fileName, Buffer.from(args.base64, 'base64'));
    }),

    list_luts: guarded(async (_args: Args<'list_luts'>) => {
      return { luts: await requireSession(state).listLuts() };
    }),

    /**
     * The catalogue, plus what this machine can really do. NOT session-scoped:
     * it is asked before a project exists, to decide what to build.
     */
    describe_capabilities: guarded(async (args: Args<'describe_capabilities'>) => {
      // The catalogue half is composed in ONE place (mcp/src/capabilities.ts)
      // and the standalone MCP server calls the same function, so an agent
      // gets the same vocabulary whichever process it is talking to.
      const out: CommandMap['describe_capabilities']['result'] = catalogueSections(args);

      if (wantsMachine(args)) {
        const [runtime, aiWorker, models, exportCaps] = await Promise.all([
          resolveFfmpegRuntime(),
          aiWorkerAvailable(),
          listModels().catch(() => null),
          // The SAME cached probe get_export_capabilities serves, not a second
          // one that could answer differently. Null until somebody has asked
          // for it, which the empty encoder map below then reports honestly.
          encoderCapabilities ?? Promise.resolve(null),
        ]);
        const fontDir = process.env['SANGAM_FONT_DIR'] ?? null;
        out.machine = {
          ffmpeg: {
            present: runtime.present,
            source: runtime.ffmpeg.source,
            license: runtime.build.license,
            version: runtime.build.version,
          },
          python: { aiWorker, path: aiWorkerSrc() },
          models:
            models === null
              ? []
              : models.models.map((m: { id: string; installed: boolean; requires: string }) => ({
                  id: m.id,
                  installed: m.installed,
                  requires: m.requires,
                })),
          // Honest rather than assumed: the bundled Devanagari face is only
          // there when the font bundle resolved at boot.
          fonts: { dir: fontDir, devanagari: fontDir !== null },
          encoders: exportCaps === null ? {} : { ...exportCaps.encoders },
        };
      }
      return out;
    }),

    get_job_status: guarded(async (args: Args<'get_job_status'>) => {
      const job = requireSession(state).jobs.get(args.jobId);
      if (!job) return commandError('unknown_job', `unknown job ${args.jobId}`);
      return {
        state: job.state,
        progress: job.progress,
        kind: job.kind,
        ...(job.result !== undefined ? { result: job.result } : {}),
        ...(job.error !== undefined ? { error: job.error } : {}),
      };
    }),

    ai_doctor: guarded(async (_args: Args<'ai_doctor'>) => {
      try {
        return await runAiDoctor();
      } catch (err) {
        if (err instanceof AiJobError) return commandError(err.code, err.message);
        throw err;
      }
    }),

    // Model storage — deliberately NOT session-scoped: weights are a property
    // of the machine, so these answer with no project open (which is exactly
    // when a first-run setup screen asks).
    list_models: guarded(async (_args: Args<'list_models'>) => listModels()),

    delete_model: guarded(async (args: Args<'delete_model'>) => {
      if (typeof args.id !== 'string' || args.id === '') {
        throw new HostError('bad_args', 'id must be a model id (see list_models)');
      }
      try {
        return await deleteModel(args.id);
      } catch (err) {
        if (err instanceof ModelError) return commandError(err.code, err.message);
        throw err;
      }
    }),

    estimate_ai_job: guarded(async (args: Args<'estimate_ai_job'>) => {
      const s = requireSession(state);
      if (!isAiJobKind(args.kind)) {
        throw new HostError('bad_args', `unknown AI job kind "${String(args.kind)}"`);
      }
      try {
        return await estimateAiJobCommand(s, args.kind, args.mediaId, args.params ?? {});
      } catch (err) {
        if (err instanceof AiJobError) return commandError(err.code, err.message);
        throw err;
      }
    }),

    run_ai_job: guarded(async (args: Args<'run_ai_job'>) => {
      const s = requireSession(state);
      if (!isAiJobKind(args.kind)) {
        throw new HostError('bad_args', `unknown AI job kind "${String(args.kind)}"`);
      }
      try {
        const job = runAiJobCommand(s, args.kind, args.mediaId, args.params ?? {}, () => {
          state.seq = (state.seq ?? 0) + 1;
        });
        return { jobId: job.id };
      } catch (err) {
        if (err instanceof AiJobError) return commandError(err.code, err.message);
        throw err;
      }
    }),

    snapshot_project: guarded(async (args: Args<'snapshot_project'>) => {
      return { snapshotId: requireSession(state).store.snapshot(args.label) };
    }),

    restore_snapshot: guarded(async (args: Args<'restore_snapshot'>) => {
      const ok = await requireSession(state).restoreSnapshot(args.snapshotId);
      if (!ok) return commandError('unknown_snapshot', `unknown snapshot ${args.snapshotId}`);
      return { ok: true };
    }),

    undo: guarded(async (_args: Args<'undo'>) => {
      return { ok: await requireSession(state).undo() };
    }),

    get_history: guarded(async (_args: Args<'get_history'>) => {
      const entries = requireSession(state)
        .store.history()
        .slice(-100)
        .map((e) => ({ description: e.description, at: e.at }));
      return { entries };
    }),

    check_health: guarded(async (_args: Args<'check_health'>) => {
      const [ffmpeg, aiWorker] = await Promise.all([
        commandFirstLine(ffmpegBin(), ['-version']),
        aiWorkerAvailable(),
      ]);
      // Effects switched off because this ffmpeg lacks the filter they need —
      // `{ 'distort.corner_pin': 'perspective' }`. Reported so "that slider
      // does nothing" is answerable without a debugger; the alternative was a
      // graph that failed to parse and took the whole render with it.
      const declined = declinedEffects();
      return {
        ffmpeg: ffmpeg ?? 'not found',
        node: process.version,
        project: state.session ? state.session.directory : null,
        aiWorker,
        aiWorkerPath: aiWorkerSrc(),
        ...(Object.keys(declined).length > 0 ? { effectsUnavailable: declined } : {}),
      };
    }),

    /**
     * The shell's own declaration (src/host/shell.ts), plus the two things
     * derived from it that a first-run panel needs: where to suggest putting a
     * new project, and whether a directory was forced on us by the
     * environment.
     *
     * NOT session-scoped, like check_health and list_models — it is asked
     * precisely when no project is open.
     */
    get_shell_info: guarded(async (_args: Args<'get_shell_info'>) => {
      const shell = state.shell ?? unknownShell();
      // Suggested only when we know where projects go, and computed at call
      // time so the number moves on as folders get used.
      const suggested =
        shell.projectsDir !== null ? await suggestProjectDir(shell.projectsDir) : null;
      return {
        kind: shell.kind,
        canPickDirectory: shell.canPickDirectory,
        projectsDir: shell.projectsDir,
        suggestedProjectDir: suggested,
        envProjectDir: shell.envProjectDir,
        envProjectError: shell.envProjectError,
        project: state.session ? state.session.directory : null,
      };
    }),

    /**
     * Read-only look at directories the UI already knows about. Capped, so a
     * corrupt recents list cannot turn one command into thousands of stats.
     */
    probe_project_dirs: guarded(async (args: Args<'probe_project_dirs'>) => {
      const list = Array.isArray(args.directories) ? args.directories : [];
      if (list.some((d) => typeof d !== 'string')) {
        throw new HostError('bad_args', 'probe_project_dirs needs { directories: string[] }');
      }
      if (list.length > 50) {
        throw new HostError('bad_args', `probe_project_dirs takes at most 50 directories, got ${list.length}`);
      }
      return { projects: await Promise.all(list.map((d) => probeProjectDir(d))) };
    }),

    /**
     * The MCP switch (src/host/mcp-bridge.ts). Deliberately NOT session-scoped
     * — like list_models, this describes the machine, so it answers with no
     * project open, which is exactly when a setup panel asks.
     */
    get_mcp_status: guarded(async (_args: Args<'get_mcp_status'>) => {
      const bridge = state.mcp;
      return bridge ? bridge.status() : noBridgeStatus(defaultLoopbackPort());
    }),

    /**
     * NOT AN MCP TOOL, and not in HOST_SCRIPT_COMMANDS — an agent must never
     * be able to open its own door. Full reasoning in mcp-bridge.ts §3.
     */
    set_mcp_enabled: guarded(async (args: Args<'set_mcp_enabled'>) => {
      if (typeof args.enabled !== 'boolean') {
        throw new HostError('bad_args', 'set_mcp_enabled needs { enabled: true | false }');
      }
      const bridge = state.mcp;
      if (!bridge) {
        throw new HostError('mcp.unsupported', noBridgeStatus(defaultLoopbackPort()).reason ?? 'no MCP bridge here');
      }
      return bridge.setEnabled(args.enabled);
    }),

    get_mcp_client_config: guarded(async (_args: Args<'get_mcp_client_config'>) => {
      const status = state.mcp ? await state.mcp.status() : noBridgeStatus(defaultLoopbackPort());
      const connectUrl = `http://${status.host}:${status.port}`;
      const [{ launcher, note: launcherNote }, config] = await Promise.all([
        locateMcpLauncher(),
        readClaudeDesktopConfig(),
      ]);
      const entry: McpServerEntry | null = launcher ? buildServerEntry(launcher.path, connectUrl) : null;
      const existing = config.existingEntry;
      const upToDate =
        entry !== null && existing !== null && JSON.stringify(existing) === JSON.stringify(entry);

      // Everything true that the user has to know, in the order it bites.
      const notes: string[] = [];
      if (launcherNote !== undefined) notes.push(launcherNote);
      if (launcher !== null && !launcher.built) {
        notes.push(
          'the MCP server has not been built yet, so Claude Desktop would fail to start it: ' +
            'run `pnpm -C mcp build` first.',
        );
      }
      if (!status.listening) {
        notes.push(
          `the command API is not listening right now, so this entry would connect to a closed port. ` +
            `Switch it on first${status.canToggle ? '' : ` (${status.reason ?? 'not switchable here'})`}.`,
        );
      }
      if (runtimeCommand().env['ELECTRON_RUN_AS_NODE'] !== undefined) {
        notes.push(
          "the entry runs this app's own bundled Node runtime (ELECTRON_RUN_AS_NODE=1), so Claude " +
            'Desktop does not need Node installed separately. If you would rather use your own, ' +
            'replace "command" with the full path to your node executable and drop that variable.',
        );
      }
      if (config.unreadableReason !== undefined) notes.push(config.unreadableReason);
      if (config.configFileExists && config.otherServerCount > 0) {
        notes.push(
          `your ${config.otherServerCount} other MCP server${config.otherServerCount === 1 ? '' : 's'} ` +
            'in that file are kept; a timestamped backup is written before anything changes.',
        );
      }
      notes.push('Claude Desktop reads this file at startup — quit and reopen it after the entry changes.');

      const blocked =
        launcher === null
          ? (launcherNote ?? 'the MCP server files were not found next to this install')
          : config.configPath === null
            ? (config.note ?? 'no Claude Desktop configuration location is known for this operating system')
            : !config.configDirExists
              ? `Claude Desktop's configuration folder does not exist at ${config.configDir} — open Claude Desktop once so it creates it.`
              : config.unreadableReason !== undefined
                ? `${config.configPath}: ${config.unreadableReason}`
                : undefined;

      return {
        serverName: MCP_SERVER_NAME,
        connectUrl,
        port: status.port,
        listening: status.listening,
        platform: config.platform,
        configDir: config.configDir,
        configPath: config.configPath,
        configDirExists: config.configDirExists,
        configFileExists: config.configFileExists,
        otherServerCount: config.otherServerCount,
        alreadyConfigured: existing !== null,
        upToDate,
        entry,
        snippet: entry === null ? null : JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: entry } }, null, 2),
        launcher,
        canInstall: blocked === undefined,
        ...(blocked !== undefined ? { blockedReason: blocked } : {}),
        notes,
      };
    }),

    /**
     * Write the entry into Claude Desktop's config — merging, backing up, and
     * refusing on anything it cannot parse. See the register at the top of
     * src/host/claude-desktop.ts; the short version is that the caller supplies
     * no content at all, only the path it was shown.
     */
    install_mcp_client_config: guarded(async (args: Args<'install_mcp_client_config'>) => {
      if (typeof args.confirmPath !== 'string' || args.confirmPath.trim() === '') {
        throw new HostError(
          'bad_args',
          'install_mcp_client_config needs { confirmPath } — the exact path get_mcp_client_config reported',
        );
      }
      const status = state.mcp ? await state.mcp.status() : noBridgeStatus(defaultLoopbackPort());
      const { launcher, note } = await locateMcpLauncher();
      if (launcher === null) {
        throw new ClaudeDesktopError(
          'mcp.launcher_not_found',
          note ?? 'the MCP server files were not found next to this install',
        );
      }
      return installClaudeDesktopConfig({
        confirmPath: args.confirmPath,
        entry: buildServerEntry(launcher.path, `http://${status.host}:${status.port}`),
      });
    }),

    read_preview_file: guarded(async (args: Args<'read_preview_file'>) => {
      const s = requireSession(state);
      if (typeof args.path !== 'string' || args.path.length === 0) {
        return commandError('bad_args', 'path must be a non-empty string');
      }
      const root = resolve(s.directory);
      const target = resolve(root, args.path);
      const inside = (candidate: string, base: string): boolean =>
        candidate !== base && candidate.startsWith(base + sep);
      if (!inside(target, root)) {
        return commandError(
          'path_outside_project',
          `refusing to read outside the project directory: ${args.path}`,
        );
      }
      // Re-check after resolving symlinks so a link inside the project cannot
      // point the read outside it.
      let realTarget: string;
      let realRoot: string;
      try {
        [realTarget, realRoot] = await Promise.all([realpath(target), realpath(root)]);
      } catch {
        return commandError('not_found', `no such file in project: ${args.path}`);
      }
      if (!inside(realTarget, realRoot)) {
        return commandError(
          'path_outside_project',
          `refusing to read outside the project directory: ${args.path}`,
        );
      }
      const bytes = await readFile(realTarget);
      return { base64: bytes.toString('base64'), mimeType: mimeForPath(target) };
    }),

    /**
     * The escape hatch (Doc 02 §6.1), gated per project. See
     * mcp/src/run-script.ts for the design and its guarantees; the short
     * version is: allow-listed COMMANDS ONLY (never shell, never eval), off
     * unless a human wrote <project>/sangam.permissions.json, and no command
     * it can run deletes or overwrites source media.
     */
    run_script: guarded(async (args: Args<'run_script'>) => {
      const s = requireSession(state);
      const permission = await readScriptPermission(s.directory);
      if (!permission.enabled) {
        const refusal = disabledRefusal(s.directory, permission);
        return commandError('run_script.disabled', String(refusal['message']), refusal);
      }
      const allow: ReadonlySet<string> = new Set(HOST_SCRIPT_COMMANDS);
      // One snapshot for the whole script: individual apply_edits batches are
      // transactional, the SCRIPT is not, so a single rollback point matters.
      const mutates =
        Array.isArray(args.steps) &&
        args.steps.some(
          (step) =>
            typeof step === 'object' &&
            step !== null &&
            MUTATING_COMMANDS.has((step as { cmd?: CommandName }).cmd as CommandName),
        );
      const autoSnapshotId = mutates
        ? s.store.snapshot(`before script: ${args.description ?? `${args.steps?.length ?? 0} step(s)`}`)
        : undefined;
      const outcome = await runScriptSteps({
        steps: args.steps,
        allow,
        maxSteps: permission.maxSteps,
        // Steps run through the WRAPPED handlers, so a mutating step bumps seq
        // and the user's timeline refreshes exactly as it would for a tool.
        invoke: async (cmd, callArgs) => dispatchCommand(wrapped, cmd, callArgs),
        isFailure: (result) =>
          typeof result === 'object' &&
          result !== null &&
          ('error' in result || (result as { ok?: boolean }).ok === false),
      });
      return {
        ...outcome,
        ...(autoSnapshotId !== undefined ? { autoSnapshotId } : {}),
      };
    }),

    set_effect_params: guarded(async (args: Args<'set_effect_params'>) => {
      const s = requireSession(state);
      if (typeof args.effectId !== 'string' || args.effectId.length === 0) {
        return commandError('bad_args', 'effectId must be a non-empty string');
      }
      if (typeof args.params !== 'object' || args.params === null || Array.isArray(args.params)) {
        return commandError('bad_args', 'params must be an object of number | string | boolean');
      }
      if (!s.store.doc.effects[args.effectId]) {
        return commandError('not_found', `unknown effect ${args.effectId}`);
      }
      const draft = structuredClone(s.store.doc);
      const effect = draft.effects[args.effectId];
      if (!effect) return commandError('not_found', `unknown effect ${args.effectId}`);
      effect.params = args.params;
      // replaceDocument validates the whole document and throws DocumentError
      // on failure — guarded() turns that into an invalid_document envelope.
      s.store.replaceDocument(draft, `set ${effect.type} params`);
      await s.save();
      return { ok: true };
    }),
  };

  // Bump liveness counters around the base handlers so ANY client's activity
  // (UI, built-in Claude panel, or Claude Desktop over MCP) is observable via
  // poll_state. Errors (thrown or enveloped) do not bump seq.
  const wrapped = { ...base };
  for (const name of Object.keys(base) as CommandName[]) {
    if (!MUTATING_COMMANDS.has(name) && !VISION_COMMANDS.has(name)) continue;
    const inner = base[name] as (a: unknown) => Promise<unknown>;
    (wrapped as Record<string, (a: unknown) => Promise<unknown>>)[name] = async (a: unknown) => {
      const result = await inner(a);
      const failed =
        typeof result === 'object' &&
        result !== null &&
        ('error' in result || (result as { ok?: boolean }).ok === false);
      if (!failed) {
        if (MUTATING_COMMANDS.has(name)) {
          state.seq = (state.seq ?? 0) + 1;
        } else if ((a as { source?: string } | null)?.source !== 'ui') {
          // The app's own viewer identifies as source:'ui'; everything else
          // (MCP clients, the Claude panel) counts as agent vision.
          state.visionSeq = (state.visionSeq ?? 0) + 1;
        }
      }
      return result;
    };
  }
  return wrapped;
}

function isCommandName(handlers: CommandHandlers, cmd: string): cmd is CommandName {
  return Object.prototype.hasOwnProperty.call(handlers, cmd);
}

/**
 * Untyped boundary shared by the HTTP host and the Electron IPC bridge:
 * route a wire {cmd, args} onto the typed handler map. Never throws.
 */
export async function dispatchCommand(
  handlers: CommandHandlers,
  cmd: unknown,
  args: unknown,
): Promise<unknown> {
  if (typeof cmd !== 'string' || !isCommandName(handlers, cmd)) {
    return commandError('unknown_command', `unknown command "${String(cmd)}" — see src/shared/commands.ts`);
  }
  const value: unknown = args ?? {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    return commandError('bad_args', 'args must be a JSON object');
  }
  const handler = handlers[cmd] as unknown as (a: unknown) => Promise<unknown>;
  try {
    return await handler(value);
  } catch (err) {
    // guarded() already catches everything; this is belt and braces.
    return commandError('host_error', err instanceof Error ? err.message : String(err));
  }
}
