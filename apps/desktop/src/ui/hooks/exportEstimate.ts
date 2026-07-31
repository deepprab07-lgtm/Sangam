/**
 * Pure export file-size estimator for the Export workspace.
 *
 * This is a ROUGH PLANNING ESTIMATE, not a promise: CRF is quality-targeted,
 * so actual bitrate depends entirely on content complexity (grain, motion,
 * flat graphics). The heuristic maps CRF → bits-per-pixel via piecewise-linear
 * interpolation over anchors measured from typical H.264 output, then applies
 * a flat 0.65 multiplier for HEVC/VP9 (better compression at the same visual
 * quality). Bitrate mode is simple arithmetic and therefore close to exact
 * (container overhead ignored).
 */

export interface ExportEstimateInput {
  mode: 'crf' | 'bitrate';
  crf?: number;
  videoBitrateKbps?: number;
  width: number;
  height: number;
  fps: number;
  durationSeconds: number;
  audioBitrateKbps: number;
  encoder: 'x264' | 'h264_nvenc' | 'hevc_nvenc' | 'vp9';
}

/** CRF → bits-per-pixel anchors (H.264-ish), clamped at both ends. */
const CRF_BPP: ReadonlyArray<readonly [number, number]> = [
  [14, 0.18],
  [18, 0.12],
  [20, 0.09],
  [24, 0.055],
  [28, 0.035],
  [32, 0.02],
];

function bitsPerPixelForCrf(crf: number): number {
  const first = CRF_BPP[0]!;
  const last = CRF_BPP[CRF_BPP.length - 1]!;
  if (crf <= first[0]) return first[1];
  if (crf >= last[0]) return last[1];
  for (let i = 1; i < CRF_BPP.length; i++) {
    const [x1, y1] = CRF_BPP[i]!;
    const [x0, y0] = CRF_BPP[i - 1]!;
    if (crf <= x1) {
      const t = (crf - x0) / (x1 - x0);
      return y0 + t * (y1 - y0);
    }
  }
  return last[1];
}

/** Estimated output size in bytes. Rough planning number — see module doc. */
export function estimateExportBytes(input: ExportEstimateInput): number {
  let videoKbps: number;
  if (input.mode === 'bitrate') {
    videoKbps = input.videoBitrateKbps ?? 0;
  } else {
    const bpp = bitsPerPixelForCrf(input.crf ?? 20);
    videoKbps = (input.width * input.height * input.fps * bpp) / 1000;
    if (input.encoder === 'hevc_nvenc' || input.encoder === 'vp9') {
      videoKbps *= 0.65;
    }
  }
  return ((videoKbps + input.audioBitrateKbps) * input.durationSeconds * 1000) / 8;
}

/** "482 MB", "1.2 GB" — decimal units, one decimal below 10, integer above. */
export function formatBytes(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'] as const;
  let value = safe;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit++;
  }
  const text = unit === 0 ? String(Math.round(value)) : value < 10 ? value.toFixed(1) : String(Math.round(value));
  return `${text} ${units[unit]}`;
}
