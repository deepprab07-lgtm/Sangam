/** Timecode formatting + display (JetBrains Mono via the .timecode class). */

export function parseFps(fps: string | undefined): number {
  if (fps === undefined) return 30;
  const match = /^(\d+)\/(\d+)$/.exec(fps);
  if (match) {
    const num = Number(match[1]);
    const den = Number(match[2]);
    return num > 0 && den > 0 ? num / den : 30;
  }
  const plain = Number(fps);
  return Number.isFinite(plain) && plain > 0 ? plain : 30;
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** HH:MM:SS:FF (frames from the sequence fps; NTSC rates round to nearest). */
export function formatTimecode(seconds: number, fps: number): string {
  const safeSeconds = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const frameRate = Math.max(1, Math.round(fps));
  const totalFrames = Math.round(safeSeconds * frameRate);
  const ff = totalFrames % frameRate;
  const totalSec = Math.floor(totalFrames / frameRate);
  const ss = totalSec % 60;
  const mm = Math.floor(totalSec / 60) % 60;
  const hh = Math.floor(totalSec / 3600);
  return `${pad2(hh)}:${pad2(mm)}:${pad2(ss)}:${pad2(ff)}`;
}

export function Timecode({ seconds, fps, muted }: { seconds: number; fps: number; muted?: boolean }) {
  return <span className={muted ? 'timecode muted' : 'timecode'}>{formatTimecode(seconds, fps)}</span>;
}
