/**
 * FfmpegRenderer: Phase 0 renderer executing via the ffmpeg CLI.
 *
 * STATUS: contract stub — implementation in progress. See types.ts for the
 * contract and test/render.test.ts for the behaviour being built against.
 */

import type { SangamDocument } from '@sangam/formats';
import type {
  ContactSheetRequest,
  ExportRequest,
  ExportResult,
  FrameRequest,
  FrameResult,
  Renderer,
} from './types.js';

export class FfmpegRenderer implements Renderer {
  renderFrame(_doc: SangamDocument, _req: FrameRequest): Promise<FrameResult> {
    return Promise.reject(new Error('FfmpegRenderer.renderFrame: not implemented yet'));
  }

  renderContactSheet(_doc: SangamDocument, _req: ContactSheetRequest): Promise<FrameResult> {
    return Promise.reject(new Error('FfmpegRenderer.renderContactSheet: not implemented yet'));
  }

  exportSequence(_doc: SangamDocument, _req: ExportRequest): Promise<ExportResult> {
    return Promise.reject(new Error('FfmpegRenderer.exportSequence: not implemented yet'));
  }
}
