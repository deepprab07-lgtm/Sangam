/**
 * Renderer contract. The frame server and export pipeline implement this
 * interface; the MCP server and tests consume it. Phase 0 executes via
 * ffmpeg CLI; the Rust engine will implement the same contract later.
 */

import type { RationalTime, SangamDocument } from '@sangam/formats';

/**
 * Which timeline a render request means. Absent = the document's active
 * sequence, which is what the UI and an unqualified agent call want; an id or
 * a name renders another one without opening it.
 */
export interface SequenceScoped {
  sequence?: string;
}

export interface FrameRequest extends SequenceScoped {
  /** Timeline time of the frame. */
  at: RationalTime;
  /** Output width; height derives from the sequence aspect. Default 1280 capped to sequence size. */
  width?: number;
  /** draft = fast bilinear scale, full = quality. */
  quality?: 'draft' | 'full';
  /** Burn caption tracks into the frame (default true — Claude should see captions). */
  includeCaptions?: boolean;
}

export interface FrameResult {
  /** PNG bytes. */
  png: Buffer;
  widthPx: number;
  heightPx: number;
  atSeconds: number;
}

export interface ContactSheetRequest extends SequenceScoped {
  /** Explicit times, or omit to sample `count` frames evenly across the sequence. */
  times?: RationalTime[];
  count?: number;
  /** Grid columns (default 3). */
  columns?: number;
  /** Per-tile width (default 426). */
  tileWidth?: number;
}

/**
 * Encoders offered by the export pipeline. x264 is the CPU baseline; the
 * nvenc pair route through NVIDIA hardware (available only when the local
 * ffmpeg reports them — see get_export_capabilities); vp9 is the CPU WebM
 * path. Software HEVC (libx265) is deliberately absent per the license
 * guardrails — HEVC exports go through hardware only.
 */
export type ExportEncoder = 'x264' | 'h264_nvenc' | 'hevc_nvenc' | 'vp9';

export type ExportFormat = 'mp4' | 'mov' | 'mkv' | 'webm';

export interface ExportRequest extends SequenceScoped {
  outputPath: string;
  /**
   * Quality-targeted rate control (H.264/HEVC CRF or VP9 CRF; default 20).
   * Ignored when videoBitrateKbps sets an explicit bitrate instead.
   */
  crf?: number;
  /** Bitrate-targeted rate control: average video bitrate in kbps (VBR). */
  videoBitrateKbps?: number;
  /** Video encoder (default 'x264'). */
  encoder?: ExportEncoder;
  /**
   * Container (default: inferred from outputPath's extension, falling back
   * to mp4). webm requires the vp9 encoder and vice versa.
   */
  format?: ExportFormat;
  /** Output frame rate override (e.g. 24/30/60/90/120). Default: sequence fps. */
  fps?: number;
  /**
   * How to reach a HIGHER fps than the sequence: 'duplicate' repeats frames
   * (fast, default); 'interpolate' synthesizes in-between frames with
   * motion-compensated optical flow (minterpolate — much slower).
   */
  fpsMode?: 'duplicate' | 'interpolate';
  /** Audio bitrate in kbps (default 192). */
  audioBitrateKbps?: number;
  /** Audio sample rate in Hz (default: sequence sampleRate; webm forces 48000 for Opus). */
  audioSampleRate?: number;
  /** 1 = mono downmix, 2 = stereo (default). */
  audioChannels?: 1 | 2;
  /**
   * One-click loudness normalization (Doc 01 §6): the integrated target in
   * LUFS for the finished mix — −14 for YouTube/Spotify, −16 for Apple
   * Podcasts, −23 for EBU R128 broadcast. Omit for no normalization.
   *
   * This is a SINGLE-pass `loudnorm` (dynamic mode) on the mixed programme:
   * it hits the target without a measurement round trip, at the cost of some
   * level movement within the piece. The two-pass measured version — exact
   * integrated loudness, no dynamics — already exists per-file in
   * `sangam_ai.voice`, which is the right tool for a dialogue stem.
   */
  loudnessTargetLufs?: number;
  /** True-peak ceiling in dBTP for that normalization (default −1.0). */
  loudnessTruePeakDb?: number;
  /** Also write an SRT sidecar next to the output for each caption track. */
  writeSrt?: boolean;
  /** Burn captions into the picture (default true). */
  burnCaptions?: boolean;
}

export interface ExportResult {
  outputPath: string;
  srtPaths: string[];
  durationSeconds: number;
  wallTimeSeconds: number;
  /**
   * Non-fatal notes about what the export could not reproduce exactly —
   * e.g. animated params whose ffmpeg filter is not runtime-commandable and
   * were baked at the clip midpoint. Empty on a clean export.
   */
  warnings?: string[];
}

export type ScopeKind = 'waveform' | 'vectorscope' | 'histogram';

export interface ScopeRequest extends SequenceScoped {
  /** Timeline time to analyze. */
  at: RationalTime;
  kind: ScopeKind;
  /** Output width (default 640). */
  width?: number;
}

export interface Renderer {
  /** Compose the timeline at a single timecode into a PNG. */
  renderFrame(doc: SangamDocument, req: FrameRequest): Promise<FrameResult>;
  /** Tile several frames into one PNG for cheap whole-edit review. */
  renderContactSheet(doc: SangamDocument, req: ContactSheetRequest): Promise<FrameResult>;
  /** Encode the full sequence to H.264 MP4 (+ optional SRT sidecars). */
  exportSequence(doc: SangamDocument, req: ExportRequest): Promise<ExportResult>;
  /** Analyze the composed frame at a timecode into a scope image (Lumetri-class scopes). */
  renderScope(doc: SangamDocument, req: ScopeRequest): Promise<FrameResult>;
}
