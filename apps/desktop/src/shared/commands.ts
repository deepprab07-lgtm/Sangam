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
 * (enhance, voice, reframe, background, tts) auto-import their output as new
 * media; data kinds (beats, clips, silence, fillers) put their JSON straight
 * in the job result. Two exceptions to the "operates on a media item" shape:
 * `tts` synthesizes from a script and takes NO mediaId, and `fillers` reads a
 * transcript (pass words, or it transcribes the media first).
 */
export type AiJobKind =
  | 'enhance'
  | 'voice'
  | 'reframe'
  | 'background'
  | 'beats'
  | 'clips'
  | 'silence'
  | 'tts'
  | 'fillers';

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
  /** enhance: smooth60|smooth90|denoise|upscale2x · background: remove|blur|color. */
  mode?: string;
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
  /** clips + fillers: pre-transcribed words; omit to auto-transcribe (backend auto). */
  words?: AiJobWord[];
  /** tts: the script to speak (or textFile). */
  text?: string;
  /** tts: read the script from this UTF-8 file instead of `text`. */
  textFile?: string;
  /** tts: hi_female | hi_male | en_female | en_male. */
  voice?: string;
  /** tts: speaking rate multiplier, 0.5–2.0. */
  speed?: number;
  /** tts: auto | kokoro | mock. */
  backend?: string;
  /** fillers: also cut ambiguous markers (to, so, na, right…) without a pause. */
  aggressive?: boolean;
  /** fillers: pause (seconds) that marks an ambiguous word as a filler. */
  gap?: number;
  /** fillers: extra filler words / words never to cut. */
  extra?: string[];
  keep?: string[];
  /** fillers: false leaves repeated words alone. */
  includeStutters?: boolean;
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
  /**
   * Poster frame for a media item, straight from the source file (cached per
   * media+time+size). This is deliberately NOT a sequence render: the Media
   * workspace browses footage that may not be on the timeline at all.
   */
  get_media_thumbnail: {
    args: { mediaId: string; atSeconds?: number; width?: number };
    result: { pngBase64: string; widthPx: number; heightPx: number; atSeconds: number };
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
    args: {
      fileName?: string;
      /** Quality-mode rate control (ignored when videoBitrateKbps is set). */
      crf?: number;
      /** Bitrate-mode rate control: average video bitrate in kbps. */
      videoBitrateKbps?: number;
      /** x264 = CPU H.264 (default); *_nvenc = NVIDIA GPU; vp9 = CPU WebM. */
      encoder?: 'x264' | 'h264_nvenc' | 'hevc_nvenc' | 'vp9';
      format?: 'mp4' | 'mov' | 'mkv' | 'webm';
      /** Output frame rate (24/30/60/90/120…); default = sequence fps. */
      fps?: number;
      /** duplicate = repeat frames (fast); interpolate = optical-flow (slow). */
      fpsMode?: 'duplicate' | 'interpolate';
      audioBitrateKbps?: number;
      audioSampleRate?: number;
      audioChannels?: 1 | 2;
      writeSrt?: boolean;
      burnCaptions?: boolean;
      overwrite?: boolean;
    };
    result: { jobId: string };
  };
  /**
   * Which export encoders the local ffmpeg actually has (NVENC exists only
   * on NVIDIA machines with a matching driver). Probed once and cached for
   * the host's lifetime.
   */
  get_export_capabilities: {
    args: Record<string, never>;
    result: { encoders: { x264: boolean; h264_nvenc: boolean; hevc_nvenc: boolean; vp9: boolean } };
  };
  /**
   * Lumetri's colour match (Doc 01 §4.5): measure a reference picture and a
   * target clip and return the Basic Correction that moves the target towards
   * the reference. ANALYSIS ONLY — it never touches the document; the caller
   * applies the returned params as an ordinary `color.basic` effect
   * (apply_edits add_effect / set_effect_params), so the match stays fully
   * editable afterwards. Deterministic: mean/std statistics of a 64px sample,
   * with `explain` carrying the reasoning behind every slider.
   */
  match_color: {
    args: {
      /** Clip to correct. */
      clipId: string;
      /** Reference clip on the timeline (mutually exclusive with referencePath). */
      referenceClipId?: string;
      /** Reference image/video file on disk (mutually exclusive with referenceClipId). */
      referencePath?: string;
      /** Timeline seconds to sample the reference clip at (default its midpoint). */
      referenceAtSeconds?: number;
      /** Timeline seconds to sample the target clip at (default its midpoint). */
      atSeconds?: number;
    };
    result: {
      params: { temperature: number; tint: number; exposure: number; contrast: number; saturation: number };
      explain: string[];
      reference: Record<string, number>;
      target: Record<string, number>;
      referenceAtSeconds: number;
      atSeconds: number;
    };
  };
  /** Store an uploaded .cube LUT under <project>/luts/ for color.lut effects. */
  import_lut: {
    args: { fileName: string; base64: string };
    result: { path: string; fileName: string };
  };
  list_luts: {
    args: Record<string, never>;
    result: { luts: Array<{ fileName: string; path: string }> };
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
  /**
   * GPU/backend environment report (`python -m sangam_ai.doctor --json`):
   * which interpreter the host spawns, onnxruntime distribution(s),
   * execution providers, rembg state, and targeted pip advice.
   */
  ai_doctor: {
    args: Record<string, never>;
    result: {
      pythonExecutable: string;
      pythonVersion: string;
      platform: string;
      ortVersion?: string;
      ortPackages: string;
      providers: string[];
      device: string;
      rembg: string;
      advice: string[];
    };
  };
  /**
   * "enhance", "background" and "tts" support estimates
   * (docs/engineering/ai-jobs.md). mediaId is required for every kind except
   * "tts", which synthesizes from a script and has no input media.
   */
  estimate_ai_job: {
    args: { kind: 'enhance' | 'background' | 'tts'; mediaId?: string; params: AiJobParams };
    result: {
      etaSeconds: number;
      backend: string;
      mode: string;
      device?: string;
      backendDetail?: string;
      model?: string;
      stride?: number;
      /** tts: FALSE means tone bursts would be generated, not speech. */
      speech?: boolean;
      /** tts: length of the voiceover this script would produce. */
      audioSeconds?: number;
      /** tts: word count of the script. */
      words?: number;
      /** tts: why this backend was (or was not) chosen. */
      note?: string;
    };
  };
  /** mediaId is required for every kind except "tts" (no input media). */
  run_ai_job: {
    args: { kind: AiJobKind; mediaId?: string; params: AiJobParams };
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
   * "replace effect params" edit op, so apply_edits' add_effect covers
   * first-create only; this small additive command covers every update after
   * that without stacking duplicate effects. (Removal goes through the normal
   * apply_edits remove_effect op.)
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
