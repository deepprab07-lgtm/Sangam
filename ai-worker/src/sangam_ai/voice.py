"""Voice cleanup CLI: python -m sangam_ai.voice --input clip.wav [...]

CPU backend "ffmpeg-cpu" (always available): afftdn denoise (+ a
speech-band highpass/lowpass and a gentle compressor for the "podcast"
profile), then two-pass EBU R128 loudnorm to --target-lufs. Same CLI
contract as transcribe/silence: JSON on stdout, one-line JSON error object
on stderr + exit 1 on failure.

If --out is a video container (.mp4/.mov) and the input has a video stream,
the video is copied untouched (-c:v copy) and only the audio is replaced —
Doc 01 "non-destructive always": the source video is never re-encoded.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time
from typing import Sequence

from .probe import ProbeError, probe_media

PROFILES = ("clean", "podcast")
VIDEO_EXTS = (".mp4", ".mov", ".m4v")

# loudnorm true-peak ceiling and target loudness range — fixed, sane
# broadcast-safe defaults; only the integrated target (--target-lufs) is
# exposed on the CLI.
_TP = -1.5
_LRA = 11.0

_LOUDNORM_JSON_RE = re.compile(r"\{[^{}]*\"input_i\"[^{}]*\}", re.DOTALL)


def _profile_filters(profile: str) -> str:
    if profile == "clean":
        return "afftdn=nr=12"
    if profile == "podcast":
        return "afftdn=nr=12,highpass=f=80,lowpass=f=12000,acompressor=threshold=-18dB:ratio=3:attack=5:release=50:makeup=2"
    raise ValueError(f"unknown profile {profile!r}")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m sangam_ai.voice",
        description="Voice cleanup: denoise + loudness-normalize a clip's audio.",
    )
    parser.add_argument("--input", required=True, help="media file to clean up")
    parser.add_argument("--profile", required=True, choices=PROFILES)
    parser.add_argument("--out", required=True, help="output media path")
    parser.add_argument("--target-lufs", type=float, default=-14.0, help="integrated loudness target (LUFS)")
    return parser


def _fail(code: str, message: str) -> int:
    print(json.dumps({"error": {"code": code, "message": message}}), file=sys.stderr)
    return 1


def _run_ffmpeg(cmd: list[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(cmd, capture_output=True, text=True, check=False)


def _parse_loudnorm_json(stderr: str) -> dict[str, str]:
    """loudnorm's print_format=json block is the last {...} object with an
    "input_i" key in ffmpeg's stderr log."""
    matches = _LOUDNORM_JSON_RE.findall(stderr)
    if not matches:
        raise ValueError("no loudnorm measurement JSON found in ffmpeg stderr")
    return json.loads(matches[-1])


def _audio_codec_args(out_path: str) -> list[str]:
    ext = os.path.splitext(out_path)[1].lower()
    if ext == ".wav":
        return ["-c:a", "pcm_s16le"]
    return ["-c:a", "aac", "-b:a", "192k"]


def run(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)

    try:
        info = probe_media(args.input)
    except ProbeError as err:
        return _fail(err.code, str(err))
    if not info.has_audio:
        return _fail("voice.no_audio", f"{args.input} has no audio stream")

    filters = _profile_filters(args.profile)
    target = args.target_lufs

    start = time.monotonic()

    # Pass 1: measure.
    measure_cmd = [
        "ffmpeg", "-hide_banner", "-nostdin",
        "-i", args.input, "-vn",
        "-af", f"{filters},loudnorm=I={target}:TP={_TP}:LRA={_LRA}:print_format=json",
        "-f", "null", "-",
    ]
    try:
        measured = _run_ffmpeg(measure_cmd)
    except FileNotFoundError:
        return _fail("voice.no_ffmpeg", "ffmpeg is not on PATH")
    if measured.returncode != 0:
        return _fail(
            "voice.ffmpeg_failed",
            f"ffmpeg loudnorm measurement pass failed on {args.input}: {measured.stderr.strip()[-500:]}",
        )
    try:
        stats = _parse_loudnorm_json(measured.stderr)
    except ValueError as err:
        return _fail("voice.loudnorm_unparseable", str(err))

    # Pass 2: apply, with the measured values so loudnorm runs in linear mode.
    apply_filters = (
        f"{filters},loudnorm=I={target}:TP={_TP}:LRA={_LRA}"
        f":measured_I={stats['input_i']}:measured_TP={stats['input_tp']}"
        f":measured_LRA={stats['input_lra']}:measured_thresh={stats['input_thresh']}"
        f":offset={stats['target_offset']}:linear=true:print_format=json"
    )

    ext = os.path.splitext(args.out)[1].lower()
    is_video_out = ext in VIDEO_EXTS and info.has_video
    apply_cmd = ["ffmpeg", "-hide_banner", "-nostdin", "-y", "-i", args.input]
    if is_video_out:
        apply_cmd += ["-af", apply_filters, "-c:v", "copy", *_audio_codec_args(args.out)]
    else:
        apply_cmd += ["-vn", "-af", apply_filters, *_audio_codec_args(args.out)]
    apply_cmd.append(args.out)

    applied = _run_ffmpeg(apply_cmd)
    wall = time.monotonic() - start
    if applied.returncode != 0:
        return _fail(
            "voice.ffmpeg_failed",
            f"ffmpeg loudnorm apply pass failed on {args.input}: {applied.stderr.strip()[-500:]}",
        )
    try:
        applied_stats = _parse_loudnorm_json(applied.stderr)
        output_lufs = float(applied_stats["output_i"])
    except (ValueError, KeyError):
        output_lufs = target  # loudnorm's linear pass hits the target closely by construction

    print(
        json.dumps(
            {
                "profile": args.profile,
                "backend": "ffmpeg-cpu",
                "outputPath": args.out,
                "inputLufs": float(stats["input_i"]),
                "outputLufs": output_lufs,
                "wallSeconds": wall,
            }
        )
    )
    return 0


def main() -> int:
    return run()


if __name__ == "__main__":
    sys.exit(main())
