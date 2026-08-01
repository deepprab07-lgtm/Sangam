/**
 * Minimal ffmpeg/ffprobe invocation helpers. Commands are always spawned with
 * an args ARRAY via execFile — never shell string concatenation.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { toSeconds, type RationalTime } from '@sangam/formats';
import { ffmpegBin, ffprobeBin } from '@sangam/engine';

const execFileAsync = promisify(execFile);

export async function runFfmpeg(args: string[]): Promise<void> {
  const full = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args];
  try {
    await execFileAsync(ffmpegBin(), full, { maxBuffer: 64 * 1024 * 1024 });
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr ?? '';
    throw new Error(`ffmpeg failed: ${stderr.trim() || (err as Error).message}`);
  }
}

/** Fixed-point seconds for ffmpeg arguments. */
export function sec(t: RationalTime): string {
  return toSeconds(t).toFixed(6);
}

/** First stdout/stderr line of a command, or null when it cannot run. */
export async function commandFirstLine(
  command: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, {
      maxBuffer: 4 * 1024 * 1024,
      ...(env ? { env } : {}),
    });
    const text = stdout.trim() || stderr.trim();
    return text.split('\n')[0] ?? null;
  } catch {
    return null;
  }
}
