/**
 * Where ffmpeg and ffprobe come from.
 *
 * Every spawn in the codebase routes through these two functions so that
 * resolution is EXPLICIT rather than ambient. The packaged app resolves a
 * real build once at startup (apps/desktop/src/host/ffmpeg-runtime.ts) and
 * sets SANGAM_FFMPEG / SANGAM_FFPROBE to absolute paths; it also prepends the
 * binary's directory to PATH, which used to be the only thing making a bare
 * 'ffmpeg' work. Relying on that meant a caller could get a DIFFERENT build
 * from the one the app reported it was using — a PATH entry ahead of ours, or
 * a child process that inherited a trimmed environment.
 *
 * Read at CALL time, never captured in a module-level constant: tests set and
 * unset these to point at a stub, and the host may resolve its runtime after
 * this module has already been imported.
 */

/** The ffmpeg binary to spawn. */
export function ffmpegBin(): string {
  return process.env['SANGAM_FFMPEG'] ?? 'ffmpeg';
}

/** The ffprobe binary to spawn. */
export function ffprobeBin(): string {
  return process.env['SANGAM_FFPROBE'] ?? 'ffprobe';
}
