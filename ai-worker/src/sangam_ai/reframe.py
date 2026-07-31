"""Auto-reframe CLI: python -m sangam_ai.reframe --input clip.mp4 [...]

CPU backend "ffmpeg-cpu" (always available, v0 required path per the
contract): a centered crop to the target aspect ratio, then a scale to a
fixed output size (9x16 -> 1080x1920, 1x1 -> 1080x1080, 4x5 -> 1080x1350),
libx264 crf 18, audio copied untouched.

`--strategy auto` additionally tries a MediaPipe face-tracked crop when
mediapipe is importable (never installed by this package); if mediapipe is
absent, or no face is found in the sampled frames, it falls back to the
centered crop and reports `strategyUsed: "center"` plus a `note` — this is a
soft fallback, not an error (unlike enhance.py's guarded model backends).
`--strategy center` always uses the centered crop with no note.

Same CLI contract as transcribe/silence: JSON on stdout, one-line JSON error
object on stderr + exit 1 on failure.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import time
from typing import Sequence

from .backends import mediapipe_reframe as face_backend
from .probe import ProbeError, probe_media

# target -> (aspect_ratio_w, aspect_ratio_h, output_width, output_height)
TARGETS: dict[str, tuple[int, int, int, int]] = {
    "9x16": (9, 16, 1080, 1920),
    "1x1": (1, 1, 1080, 1080),
    "4x5": (4, 5, 1080, 1350),
}
STRATEGIES = ("auto", "center")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m sangam_ai.reframe",
        description="Auto-reframe a clip to a vertical/square/portrait aspect ratio.",
    )
    parser.add_argument("--input", required=True, help="media file to reframe")
    parser.add_argument("--target", required=True, choices=tuple(TARGETS))
    parser.add_argument("--out", required=True, help="output media path")
    parser.add_argument("--strategy", choices=STRATEGIES, default="auto")
    return parser


def _fail(code: str, message: str) -> int:
    print(json.dumps({"error": {"code": code, "message": message}}), file=sys.stderr)
    return 1


def crop_rect(width: int, height: int, ratio_w: int, ratio_h: int) -> tuple[int, int, int, int]:
    """Centered crop rect (w, h, x, y) matching ratio_w:ratio_h, clamped to
    the source frame and rounded to even pixels (encoder-friendly)."""
    target_ar = ratio_w / ratio_h
    src_ar = width / height
    if src_ar > target_ar:
        crop_h = height
        crop_w = round(height * target_ar)
    else:
        crop_w = width
        crop_h = round(width / target_ar)

    crop_w = max(2, min(width, crop_w - crop_w % 2))
    crop_h = max(2, min(height, crop_h - crop_h % 2))
    x = (width - crop_w) // 2
    y = (height - crop_h) // 2
    x -= x % 2
    y -= y % 2
    return crop_w, crop_h, x, y


def run(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)

    try:
        info = probe_media(args.input)
    except ProbeError as err:
        return _fail(err.code, str(err))
    video_streams = [s for s in info.streams if s.codec_type == "video" and s.width and s.height]
    if not video_streams:
        return _fail("reframe.no_video", f"{args.input} has no video stream with known dimensions")
    width, height = video_streams[0].width, video_streams[0].height

    ratio_w, ratio_h, out_w, out_h = TARGETS[args.target]
    crop_w, crop_h, x, y = crop_rect(width, height, ratio_w, ratio_h)

    strategy_used = "center"
    backend = "ffmpeg-cpu"
    note: str | None = None

    if args.strategy == "auto":
        if face_backend.is_available():
            face_rect = face_backend.face_crop_rect(args.input, width, height, crop_w, crop_h, info.duration_seconds)
            if face_rect is not None:
                crop_w, crop_h, x, y = face_rect
                strategy_used = "face"
                backend = "mediapipe"
            else:
                note = "mediapipe found no face in the sampled frames; used centered crop"
        else:
            note = "mediapipe not installed; used centered crop"

    filter_chain = f"crop={crop_w}:{crop_h}:{x}:{y},scale={out_w}:{out_h}"
    cmd = [
        "ffmpeg", "-hide_banner", "-nostdin", "-y",
        "-i", args.input,
        "-vf", filter_chain,
        "-c:v", "libx264", "-crf", "18", "-preset", "medium",
    ]
    cmd += ["-c:a", "copy"] if info.has_audio else ["-an"]
    cmd.append(args.out)

    start = time.monotonic()
    try:
        completed = subprocess.run(cmd, capture_output=True, text=True, check=False)
    except FileNotFoundError:
        return _fail("reframe.no_ffmpeg", "ffmpeg is not on PATH")
    wall = time.monotonic() - start
    if completed.returncode != 0:
        return _fail(
            "reframe.ffmpeg_failed",
            f"ffmpeg reframe failed on {args.input}: {completed.stderr.strip()[-500:]}",
        )

    payload: dict[str, object] = {
        "target": args.target,
        "strategyUsed": strategy_used,
        "backend": backend,
        "outputPath": args.out,
        "width": out_w,
        "height": out_h,
        "wallSeconds": wall,
    }
    if note is not None:
        payload["note"] = note
    print(json.dumps(payload))
    return 0


def main() -> int:
    return run()


if __name__ == "__main__":
    sys.exit(main())
