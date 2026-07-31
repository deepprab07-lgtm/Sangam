"""Enhance & Smooth CLI: python -m sangam_ai.enhance --input clip.mp4 [...]

CPU backend "ffmpeg-cpu" (always available) implements the four modes with
plain ffmpeg filters; a GPU model backend (RIFE for the smooth modes,
Real-ESRGAN for upscale) can be selected with SANGAM_ENHANCE_BACKEND, but is
import-guarded exactly like backends/faster_whisper.py and currently always
raises BackendUnavailable with an install hint — there is no wired GPU
inference path yet (Phase 2, Doc 03 section 1: RTX 4060-class baseline).

Same CLI contract as transcribe/silence: JSON on stdout (or --out is not
offered here — enhance always writes media to --out), one-line JSON error
object on stderr + exit 1 on failure. --estimate-only never invokes ffmpeg;
it only probes the input and reports a coarse honest ETA (Doc 01 section
4.2, "honest time estimates").
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
from typing import Sequence

from .backends import BackendUnavailable
from .backends import realesrgan as realesrgan_backend
from .backends import rife as rife_backend
from .probe import ProbeError, probe_media

MODES = ("smooth60", "smooth90", "denoise", "upscale2x")
MODEL_BACKENDS = ("rife", "realesrgan")

# Coarse, honest realtime-cost factors for the ffmpeg-cpu backend:
# eta_seconds = source_duration_seconds * FACTOR. Derived by timing this
# module's own ffmpeg commands on a small (240x135, a few seconds) sample
# clip on a GPU-less dev machine and rounding up generously — actual
# throughput depends heavily on source resolution and core count, so these
# are deliberately pessimistic constants meant to avoid under-promising a
# render time, not a calibrated benchmark. minterpolate's motion-compensated
# search (mi_mode=mci, mc_mode=aobmc, vsbmc=1) dominates cost for the smooth
# modes and is the single most expensive filter ffmpeg ships; hqdn3d and a
# lanczos scale + unsharp pass are comparatively cheap per-pixel filters.
REALTIME_FACTORS: dict[str, float] = {
    "smooth60": 12.0,
    "smooth90": 15.0,
    "denoise": 1.5,
    "upscale2x": 3.0,
}


def _mode_filter(mode: str) -> str:
    if mode == "smooth60":
        return "minterpolate=fps=60:mi_mode=mci:mc_mode=aobmc:vsbmc=1"
    if mode == "smooth90":
        return "minterpolate=fps=90:mi_mode=mci:mc_mode=aobmc:vsbmc=1"
    if mode == "denoise":
        return "hqdn3d=3:3:6:6"
    if mode == "upscale2x":
        return "scale=iw*2:ih*2:flags=lanczos,unsharp=5:5:0.6"
    raise ValueError(f"unknown mode {mode!r}")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m sangam_ai.enhance",
        description="Frame-rate smoothing, denoise and upscale (Topaz-class Enhance & Smooth, CPU path).",
    )
    parser.add_argument("--input", required=True, help="media file to enhance")
    parser.add_argument("--mode", required=True, choices=MODES)
    parser.add_argument("--out", required=True, help="output media path")
    parser.add_argument(
        "--estimate-only",
        action="store_true",
        help="report an honest ETA without running ffmpeg or writing --out",
    )
    return parser


def _fail(code: str, message: str) -> int:
    print(json.dumps({"error": {"code": code, "message": message}}), file=sys.stderr)
    return 1


def _run_ffmpeg(cmd: list[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(cmd, capture_output=True, text=True, check=False)


def _build_ffmpeg_cmd(input_path: str, mode: str, out_path: str, has_audio: bool) -> list[str]:
    cmd = [
        "ffmpeg", "-hide_banner", "-nostdin", "-y",
        "-i", input_path,
        "-vf", _mode_filter(mode),
        "-c:v", "libx264", "-crf", "18", "-preset", "medium",
    ]
    cmd += ["-c:a", "copy"] if has_audio else ["-an"]
    cmd.append(out_path)
    return cmd


def run(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)

    try:
        info = probe_media(args.input)
    except ProbeError as err:
        return _fail(err.code, str(err))
    if not info.has_video:
        return _fail("enhance.no_video", f"{args.input} has no video stream")

    if args.estimate_only:
        eta = info.duration_seconds * REALTIME_FACTORS[args.mode]
        print(json.dumps({"etaSeconds": eta, "backend": "ffmpeg-cpu", "mode": args.mode}))
        return 0

    backend_env = os.environ.get("SANGAM_ENHANCE_BACKEND")
    if backend_env:
        if backend_env not in MODEL_BACKENDS:
            return _fail(
                "enhance.unknown_backend",
                f"unknown SANGAM_ENHANCE_BACKEND {backend_env!r}: expected one of {MODEL_BACKENDS}",
            )
        module = rife_backend if backend_env == "rife" else realesrgan_backend
        start = time.monotonic()
        try:
            module.enhance(args.input, args.mode, args.out)
        except BackendUnavailable as err:
            return _fail("backend.unavailable", str(err))
        wall = time.monotonic() - start
        print(
            json.dumps(
                {
                    "mode": args.mode,
                    "backend": backend_env,
                    "outputPath": args.out,
                    "durationSeconds": info.duration_seconds,
                    "wallSeconds": wall,
                }
            )
        )
        return 0

    cmd = _build_ffmpeg_cmd(args.input, args.mode, args.out, info.has_audio)
    start = time.monotonic()
    try:
        completed = _run_ffmpeg(cmd)
    except FileNotFoundError:
        return _fail("enhance.no_ffmpeg", "ffmpeg is not on PATH")
    wall = time.monotonic() - start
    if completed.returncode != 0:
        return _fail(
            "enhance.ffmpeg_failed",
            f"ffmpeg {args.mode} failed on {args.input}: {completed.stderr.strip()[-500:]}",
        )

    print(
        json.dumps(
            {
                "mode": args.mode,
                "backend": "ffmpeg-cpu",
                "outputPath": args.out,
                "durationSeconds": info.duration_seconds,
                "wallSeconds": wall,
            }
        )
    )
    return 0


def main() -> int:
    return run()


if __name__ == "__main__":
    sys.exit(main())
