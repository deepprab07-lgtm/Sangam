/**
 * Renderer contract. The frame server and export pipeline implement this
 * interface; the MCP server and tests consume it. Phase 0 executes via
 * ffmpeg CLI; the Rust engine will implement the same contract later.
 */

import type { RationalTime, SangamDocument } from '@sangam/formats';

export interface FrameRequest {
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

export interface ContactSheetRequest {
  /** Explicit times, or omit to sample `count` frames evenly across the sequence. */
  times?: RationalTime[];
  count?: number;
  /** Grid columns (default 3). */
  columns?: number;
  /** Per-tile width (default 426). */
  tileWidth?: number;
}

export interface ExportRequest {
  outputPath: string;
  /** H.264 CRF (default 20). */
  crf?: number;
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
}

export type ScopeKind = 'waveform' | 'vectorscope' | 'histogram';

export interface ScopeRequest {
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
