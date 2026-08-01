/**
 * SMPTE timecode — including the drop-frame arithmetic everybody gets wrong.
 *
 * Why a video editor needs this at all: a client's notes say "the shot at
 * 01:04:12:09", a camera's file starts at 10:31:44:02, and a chapter list, a
 * conform and a hand-off to a colourist are all conversations in timecode. A
 * ProRes master with no timecode on it is half a hand-off.
 *
 * ── DROP FRAME, and why it is not optional ─────────────────────────────────
 *
 * NTSC video does not run at 30 fps. It runs at 30000/1001 ≈ 29.97, so a
 * counter that ticks 30 frames per "second" drifts ahead of the clock by about
 * 3.6 seconds per hour. Drop-frame timecode fixes the LABEL, not the video: it
 * SKIPS the numbers `;00` and `;01` at the top of every minute except every
 * tenth minute. No frames are dropped — two labels are never used.
 *
 * The separator carries the flag, as it does everywhere in the industry:
 * `01:00:00:00` is non-drop, `01:00:00;00` is drop-frame. That is not
 * decoration — the same string means two different instants otherwise.
 *
 * Everything here is integer arithmetic on FRAME NUMBERS. Timecode is a label
 * for a frame index, never for a float of seconds, and going through seconds
 * is how a conform lands one frame out on a long timeline.
 */

/** Frame rates that have a legal drop-frame form. */
const DROP_FRAME_RATES = new Set([30000 / 1001, 60000 / 1001, 120000 / 1001]);

export interface TimecodeFormat {
  /** Nominal frames per label-second: 24, 25, 30, 50, 60… */
  base: number;
  /** True when the label skips numbers to track the clock (29.97/59.94 only). */
  dropFrame: boolean;
}

export class TimecodeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * The label format for a real frame rate.
 *
 * 29.97 gets `base: 30`, because the LABEL counts to 30 — that is the whole
 * point of drop frame. `dropFrame` defaults on for the NTSC rates because that
 * is what every camera and every NLE writes; pass `preferDrop: false` for the
 * non-drop form, which is legal and used in film-originated work.
 */
export function timecodeFormat(fps: number, preferDrop = true): TimecodeFormat {
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new TimecodeError('timecode.bad_fps', `frame rate must be positive, got ${fps}`);
  }
  const drop = preferDrop && [...DROP_FRAME_RATES].some((r) => Math.abs(r - fps) < 1e-6);
  // Math.round, not ceil: 23.976 labels as 24 and 29.97 as 30. Ceil would give
  // 24 for 23.1 as well, which is not a rate anybody shoots but is exactly the
  // kind of silent wrongness this module exists to avoid.
  return { base: Math.round(fps), dropFrame: drop };
}

/** Only these label bases have a legal drop-frame form. */
function base30Family(base: number): boolean {
  return base === 30 || base === 60 || base === 120;
}

/** Frames skipped at the top of each minute in drop-frame, by base. */
function dropPerMinute(base: number): number {
  // 2 at 30, 4 at 60, 8 at 120 — it scales with the base, because the drift
  // being corrected is proportional to it.
  return (base / 30) * 2;
}

/**
 * Frame index → `HH:MM:SS:FF` (or `HH:MM:SS;FF` for drop frame).
 *
 * Negative frames throw rather than wrapping: a negative timecode is a bug in
 * the caller, and 23:59:59:23 as an answer to "one frame before zero" is the
 * kind of thing that looks plausible in a UI for months.
 */
export function framesToTimecode(frames: number, fmt: TimecodeFormat): string {
  if (!Number.isInteger(frames) || frames < 0) {
    throw new TimecodeError('timecode.bad_frame', `frame index must be a non-negative integer, got ${frames}`);
  }
  const { base } = fmt;
  let f = frames;
  if (fmt.dropFrame) {
    /*
     * The canonical drop-frame adjustment. Written out rather than derived,
     * because every attempt to re-derive it in the moment produces something
     * that is right for the first minute and one frame out at 01:00:00;00 —
     * and a one-frame conform error is not something anybody traces back here.
     *
     * framesPer10Minutes = base*600 - d*9: nine of every ten minutes skip d
     * labels. The `m > d` guard is what keeps the first two frames of a
     * ten-minute block out of the adjustment.
     */
    const d = dropPerMinute(base);
    const framesPer10Minutes = base * 600 - d * 9;
    const framesPerMinute = base * 60 - d;
    const tens = Math.floor(frames / framesPer10Minutes);
    const m = frames % framesPer10Minutes;
    f = frames + d * 9 * tens + (m > d ? d * Math.floor((m - d) / framesPerMinute) : 0);
  }
  const ff = f % base;
  const ss = Math.floor(f / base) % 60;
  const mm = Math.floor(f / (base * 60)) % 60;
  const hh = Math.floor(f / (base * 3600)) % 24;
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${p(hh)}:${p(mm)}:${p(ss)}${fmt.dropFrame ? ';' : ':'}${p(ff)}`;
}

const TC_RE = /^(\d{2,3}):([0-5]\d):([0-5]\d)([:;.])(\d{2,3})$/;

/**
 * `HH:MM:SS:FF` → frame index.
 *
 * The SEPARATOR decides drop-frame, not the caller: `01:00:00;00` is a
 * drop-frame label whatever `fmt` says, because that is what the string means
 * and silently reinterpreting it would shift the answer by 108 frames an hour.
 * A drop separator on a rate that has no drop-frame form is refused.
 */
export function timecodeToFrames(text: string, fmt: TimecodeFormat): number {
  const m = TC_RE.exec(text.trim());
  if (!m) {
    throw new TimecodeError(
      'timecode.malformed',
      `"${text}" is not a timecode — expected HH:MM:SS:FF (or ;FF for drop frame)`,
    );
  }
  const [, hh, mm, ss, sep, ff] = m;
  const drop = sep === ';' || sep === '.';
  // Only 30/60/120-based rates have a drop-frame form. A `;` on 25 fps is a
  // string somebody pasted from the wrong project, and reading it as non-drop
  // would answer confidently with the wrong frame.
  if (drop && base30Family(fmt.base) === false) {
    throw new TimecodeError(
      'timecode.no_drop_frame',
      `"${text}" is drop-frame but ${fmt.base} fps has no drop-frame form`,
    );
  }
  const h = Number(hh), min = Number(mm), s = Number(ss), f = Number(ff);
  if (f >= fmt.base) {
    throw new TimecodeError(
      'timecode.frame_out_of_range',
      `"${text}" has frame ${f}, but there are only ${fmt.base} per second`,
    );
  }
  const d = dropPerMinute(fmt.base);
  if (drop && f < d && min % 10 !== 0 && s === 0) {
    // `00:01:00;00` is a label that does not exist. Refusing beats accepting
    // it and answering with the frame one before or after, which is a
    // one-frame conform error nobody traces back to here.
    throw new TimecodeError(
      'timecode.dropped_label',
      `"${text}" is one of the labels drop-frame skips (;00 and ;01 at each minute except every tenth)`,
    );
  }
  const total = ((h * 60 + min) * 60 + s) * fmt.base + f;
  if (!drop) return total;
  const droppedSoFar = d * (h * 54 + (min - Math.floor(min / 10)));
  return total - droppedSoFar;
}

/** True when the string parses as a timecode at all. */
export function isTimecode(text: string): boolean {
  return TC_RE.test(text.trim());
}
