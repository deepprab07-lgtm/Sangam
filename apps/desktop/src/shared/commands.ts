/**
 * The command contract between the UI and the engine host.
 *
 * One rule (Doc 02 §2): the UI and Claude drive the engine through the SAME
 * validated command API. These commands mirror the MCP tool surface; the HTTP
 * dev host, the Electron IPC bridge, and the built-in Claude panel all speak
 * exactly this.
 */

import type { TimelineSummary } from '@sangam/engine';

/** Times cross the wire as {num,den} rationals or plain seconds. */
export type WireTime = number | { num: number; den: number };

/**
 * AI jobs (docs/engineering/ai-jobs.md): every kind is a Python
 * `sangam_ai.<kind>` CLI run through the job queue. Media-producing kinds
 * (enhance, voice, reframe) auto-import their output as new media; data
 * kinds (beats, clips, silence) put their JSON straight in the job result.
 */
export type AiJobKind = 'enhance' | 'voice' | 'reframe' | 'beats' | 'clips' | 'silence';

export interface AiJobWord {
  text: string;
  /** Seconds. */
  start: number;
  /** Seconds. */
  dur: number;
  line?: number;
}

/** Union of every kind's params — each kind reads only the fields it needs. */
export interface AiJobParams {
  mode?: 'smooth60' | 'smooth90' | 'denoise' | 'upscale2x';
  profile?: 'clean' | 'podcast';
  targetLufs?: number;
  target?: '9x16' | '1x1' | '4x5';
  strategy?: 'auto' | 'center';
  minBpm?: number;
  maxBpm?: number;
  count?: number;
  minDur?: number;
  maxDur?: number;
  threshold?: number;
  minDuration?: number;
  /** clips only: pre-transcribed words; omit to auto-transcribe (backend auto). */
  words?: AiJobWord[];
  [key: string]: unknown;
}

export interface WireWord {
  text: string;
  start: WireTime;
  dur: WireTime;
  line?: number;
}

/** Edit ops accepted by apply_edits — validated host-side by the engine. */
export type WireEditOp = Record<string, unknown> & { op: string; opId?: string };

export interface CommandMap {
  create_project: {
    args: { directory: string; name: string; width?: number; height?: number; fps?: number };
    result: { projectId: string; directory: string };
  };
  open_project: {
    args: { directory: string };
    result: { projectId: string; directory: string };
  };
  get_summary: {
    args: Record<string, never>;
    result: TimelineSummary;
  };
  list_media: {
    args: Record<string, never>;
    result: {
      media: Array<{
        id: string;
        path: string;
        kind: string;
        durationSeconds: number;
        width?: number;
        height?: number;
        hasAudio: boolean;
        /** True when a 720p scrubbing proxy has been generated (make_proxy). */
        hasProxy: boolean;
      }>;
    };
  };
  import_media: {
    args: { path: string; copy?: boolean };
    result: { mediaId: string; kind: string; durationSeconds: number };
  };
  apply_edits: {
    args: { ops: WireEditOp[]; description?: string; batchId?: string };
    result: {
      ok: boolean;
      results?: Array<{ op: string; created: string[]; warnings: string[] }>;
      issues?: Array<{ code: string; path: string; message: string }>;
      autoSnapshotId?: string;
    };
  };
  get_frame: {
    args: {
      at: WireTime;
      width?: number;
      quality?: 'draft' | 'full';
      includeCaptions?: boolean;
      /** 'ui' = the app's own viewer (does not count as agent vision). */
      source?: 'ui' | 'agent';
    };
    result: { pngBase64: string; widthPx: number; heightPx: number; atSeconds: number };
  };
  get_contact_sheet: {
    args: { count?: number; columns?: number; tileWidth?: number; source?: 'ui' | 'agent' };
    result: { pngBase64: string; widthPx: number; heightPx: number };
  };
  /** Lumetri-class scopes: analyze the composed frame at a time. */
  get_scope: {
    args: {
      at: WireTime;
      kind: 'waveform' | 'vectorscope' | 'histogram';
      width?: number;
      source?: 'ui' | 'agent';
    };
    result: { pngBase64: string; widthPx: number; heightPx: number; atSeconds: number };
  };
  /** Generate a 720p all-intra scrubbing proxy for a video media item (job). */
  make_proxy: {
    args: { mediaId: string };
    result: { jobId: string };
  };
  /** Audio waveform strip for a media item (cached per media+size). */
  get_waveform: {
    args: { mediaId: string; width?: number; height?: number };
    result: { pngBase64: string; widthPx: number; heightPx: number };
  };
  transcribe: {
    args: { mediaId: string; backend?: string; langMode?: string };
    result: {
      ok: boolean;
      words?: WireWord[];
      stats?: { wordCount: number; backend: string; lang: string };
      code?: string;
      message?: string;
    };
  };
  add_captions: {
    args: {
      words: WireWord[];
      style?: string;
      lang?: string;
      verticalPosition?: number;
      remapFromMedia?: string;
    };
    result: { ok: boolean; captionTrackId?: string; wordCount?: number; droppedByRemap?: number };
  };
  set_caption_style: {
    args: { captionTrackId: string; style: string };
    result: { ok: boolean };
  };
  render_preview: {
    args: { start: WireTime; end: WireTime; width?: number };
    result: { path: string; durationSeconds: number };
  };
  start_export: {
    args: { fileName?: string; crf?: number; writeSrt?: boolean; burnCaptions?: boolean; overwrite?: boolean };
    result: { jobId: string };
  };
  get_job_status: {
    args: { jobId: string };
    result: {
      state: 'queued' | 'running' | 'done' | 'error';
      progress: number;
      /** Job kind, e.g. "export", "transcribe", or an AiJobKind. */
      kind?: string;
      result?: unknown;
      error?: string;
    };
  };
  /** Only "enhance" supports estimates (docs/engineering/ai-jobs.md). */
  estimate_ai_job: {
    args: { kind: 'enhance'; mediaId: string; params: Pick<AiJobParams, 'mode'> };
    result: { etaSeconds: number; backend: string; mode: string };
  };
  run_ai_job: {
    args: { kind: AiJobKind; mediaId: string; params: AiJobParams };
    result: { jobId: string };
  };
  snapshot_project: {
    args: { label: string };
    result: { snapshotId: string };
  };
  restore_snapshot: {
    args: { snapshotId: string };
    result: { ok: boolean };
  };
  undo: {
    args: Record<string, never>;
    result: { ok: boolean };
  };
  get_history: {
    args: Record<string, never>;
    result: { entries: Array<{ description: string; at: string }> };
  };
  check_health: {
    args: Record<string, never>;
    result: { ffmpeg: string; node: string; project: string | null; aiWorker: boolean };
  };
  /**
   * Cheap liveness poll for the UI: `seq` bumps on every document mutation
   * (from ANY client — the UI, the Claude panel, or Claude Desktop over MCP),
   * `visionSeq` bumps whenever a frame/contact-sheet is rendered for a client,
   * so the UI can refresh and show the "Claude is viewing this frame" chip
   * for edits it did not make itself.
   */
  poll_state: {
    args: Record<string, never>;
    result: { seq: number; visionSeq: number; project: string | null };
  };
  /** Serve a project-relative file (media previews) as base64 — dev-host only helper. */
  read_preview_file: {
    args: { path: string };
    result: { base64: string; mimeType: string };
  };
  /**
   * Update an existing effect's params in place (Color workspace only — see
   * apps/desktop/src/ui/hooks/useClipEffects.ts). The engine has no
   * "replace effect params" edit op and no remove_effect, so apply_edits'
   * add_effect covers first-create only; this small additive command covers
   * every update after that without stacking duplicate effects.
   */
  set_effect_params: {
    args: { effectId: string; params: Record<string, number | string | boolean> };
    result: { ok: boolean };
  };
}

export type CommandName = keyof CommandMap;

export interface CommandRequest<C extends CommandName = CommandName> {
  cmd: C;
  args: CommandMap[C]['args'];
}

export interface CommandError {
  error: { code: string; message: string; issues?: unknown };
}

export type CommandResponse<C extends CommandName> = CommandMap[C]['result'] | CommandError;

export function isCommandError(value: unknown): value is CommandError {
  return typeof value === 'object' && value !== null && 'error' in value;
}
