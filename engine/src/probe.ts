/**
 * Media probing and import via ffprobe. Enforces the 5 GB per-file cap with
 * the "reference anyway" escape hatch (Doc 01 §4.4 — the cap is a clear
 * message plus a proxy path, never a silent hard reject).
 */

import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import { promisify } from 'node:util';
import { stat } from 'node:fs/promises';
import {
  fromSeconds,
  newMediaId,
  normalize,
  rt,
  type MediaItem,
  type MediaKind,
  type SangamDocument,
  isTimecode,
} from '@sangam/formats';
import { ffprobeBin } from './render/bin.js';

const execFileAsync = promisify(execFile);

export const MAX_IMPORT_BYTES = 5 * 1024 * 1024 * 1024; // 5 GB

export class ImportError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

interface FfprobeStream {
  codec_type?: string;
  width?: number;
  height?: number;
  r_frame_rate?: string;
  duration?: string;
  tags?: Record<string, string>;
}

interface FfprobeResult {
  streams?: FfprobeStream[];
  format?: { duration?: string; format_name?: string; tags?: Record<string, string> };
}

/**
 * The file's source timecode, from wherever this container put it.
 *
 * QuickTime and MXF carry it on a `tmcd` stream; MP4 and MKV usually put it in
 * a format-level tag; some cameras write it on the video stream. All three are
 * checked because "which one" is a property of the camera, not of the format,
 * and missing it means a clip that cannot be conformed.
 */
function readTimecode(probed: FfprobeResult, streams: FfprobeStream[]): string | undefined {
  const candidates = [
    probed.format?.tags?.['timecode'],
    ...streams.map((st) => st.tags?.['timecode']),
  ];
  for (const raw of candidates) {
    if (typeof raw === 'string' && isTimecode(raw)) return raw.trim();
  }
  return undefined;
}

function parseFrameRate(raw: string | undefined): { num: number; den: number } | undefined {
  if (!raw) return undefined;
  const [num, den] = raw.split('/').map(Number);
  if (!num || !den || !Number.isFinite(num) || !Number.isFinite(den)) return undefined;
  return normalize(rt(num, den));
}

export async function probeMedia(path: string): Promise<Omit<MediaItem, 'id'>> {
  const info = await stat(path).catch(() => {
    throw new ImportError('import.not_found', `file not found: ${path}`);
  });
  if (info.size > MAX_IMPORT_BYTES) {
    throw new ImportError(
      'import.too_large',
      `${path} is ${(info.size / 1e9).toFixed(2)} GB, over the 5 GB per-file cap. ` +
        `Options: transcode to a smaller proxy first, or split the file.`,
    );
  }

  const { stdout } = await execFileAsync(ffprobeBin(), [
    '-v',
    'error',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    path,
  ]).catch((err: Error) => {
    throw new ImportError('import.unreadable', `ffprobe could not read ${path}: ${err.message}`);
  });

  const probed = JSON.parse(stdout) as FfprobeResult;
  const streams = probed.streams ?? [];
  const video = streams.find((s) => s.codec_type === 'video');
  const audio = streams.find((s) => s.codec_type === 'audio');

  const durationSeconds = Number(probed.format?.duration ?? video?.duration ?? audio?.duration ?? 0);
  const isImage =
    (probed.format?.format_name ?? '').includes('image2') ||
    ['png_pipe', 'jpeg_pipe', 'webp_pipe', 'svg_pipe'].some((n) =>
      (probed.format?.format_name ?? '').includes(n),
    );

  let kind: MediaKind;
  if (isImage) kind = 'image';
  else if (video) kind = 'video';
  else if (audio) kind = 'audio';
  else throw new ImportError('import.no_streams', `${path} has no decodable audio or video stream`);

  const item: Omit<MediaItem, 'id'> = {
    path,
    kind,
    dur: kind === 'image' ? rt(1, 1) : fromSeconds(durationSeconds),
    hasAudio: audio !== undefined,
  };
  if (video?.width) item.width = video.width;
  if (video?.height) item.height = video.height;
  // Recorded at import so a relink can tell "the same file, moved" from "a
  // re-encode with the same name" (see MediaItem.sizeBytes). Best-effort: a
  // path ffprobe could read but stat cannot is not worth failing an import.
  try {
    item.sizeBytes = statSync(path).size;
  } catch {
    /* leave absent */
  }
  // Absent rather than invented. Most consumer footage carries no timecode,
  // and a made-up 00:00:00:00 would be indistinguishable from a real one — so
  // a conform against it would look right and be wrong.
  const tc = readTimecode(probed, streams);
  if (tc !== undefined) item.startTimecode = tc;
  const fps = parseFrameRate(video?.r_frame_rate);
  if (fps && kind === 'video') item.fps = fps;
  return item;
}

/** Probe a file and add it to the document's media map. Returns the new media id. */
export async function importMedia(doc: SangamDocument, path: string): Promise<string> {
  const probed = await probeMedia(path);
  const id = newMediaId();
  doc.media[id] = { id, ...probed };
  return id;
}
