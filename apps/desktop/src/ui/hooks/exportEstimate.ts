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
  encoder: 'x264' | 'h264_nvenc' | 'hevc_nvenc' | 'vp9' | 'prores' | 'dnxhr' | 'qtrle';
  /** Mastering profile, when the encoder is one that has them. */
  proresProfile?: 'proxy' | 'lt' | 'standard' | 'hq' | '4444' | '4444xq';
  dnxhrProfile?: 'lb' | 'sq' | 'hq' | 'hqx' | '444';
}

/**
 * Bits per pixel for the INTRA codecs, derived from the published data rates
 * at 1920x1080 / 29.97 (Apple's ProRes table, Avid's DNxHR one).
 *
 * These ignore `crf` and `videoBitrateKbps` entirely, which is the point: an
 * intra codec's rate IS its profile, so the estimate must come from the same
 * place the file's size does. It runs LOW on small frames — ProRes has a
 * per-frame floor, and a 320x180 test clip lands nearly 2x this — but the
 * numbers are honest at the sizes anybody exports a master at.
 */
const PRORES_BPP: Record<string, number> = {
  proxy: 0.72, lt: 1.64, standard: 2.36, hq: 3.54, '4444': 5.31, '4444xq': 8.04,
};
const DNXHR_BPP: Record<string, number> = {
  lb: 0.6, sq: 1.6, hq: 2.4, hqx: 3.2, '444': 4.8,
};
/**
 * QuickTime Animation is LOSSLESS RLE, so its size is entirely content: flat
 * graphics compress enormously, film grain not at all. 18 bpp is roughly
 * three-quarters of uncompressed RGB — a deliberately pessimistic planning
 * number, because being surprised by a 40 GB file is worse than the reverse.
 */
const QTRLE_BPP = 18;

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
  const pixelsPerSecond = input.width * input.height * input.fps;
  const intraBpp =
    input.encoder === 'prores'
      ? (PRORES_BPP[input.proresProfile ?? 'hq'] ?? PRORES_BPP['hq']!)
      : input.encoder === 'dnxhr'
        ? (DNXHR_BPP[input.dnxhrProfile ?? 'hq'] ?? DNXHR_BPP['hq']!)
        : input.encoder === 'qtrle'
          ? QTRLE_BPP
          : null;
  if (intraBpp !== null) {
    // Profile only — crf and bitrate are not consulted, because the encoder
    // does not consult them either.
    videoKbps = (pixelsPerSecond * intraBpp) / 1000;
  } else if (input.mode === 'bitrate') {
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
