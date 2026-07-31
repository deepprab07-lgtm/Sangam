"""Silence detection CLI: python -m sangam_ai.silence --input clip.wav [...]

Runs ffmpeg silencedetect and emits the detected gaps as rational times —
the seed of the silence & filler removal feature (Doc 01 section 6). Same
CLI contract as sangam_ai.transcribe: JSON on stdout (or --out) + exit 0 on
success, one-line JSON error object on stderr + exit 1 on failure.

ffmpeg is always invoked with an argument list, never a shell string.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from typing import Sequence

from .probe import ProbeError, probe_media
from .times import RationalTime, from_seconds

# silencedetect logs on stderr at info level, e.g.:
#   [silencedetect @ 0x...] silence_start: 2.00006
#   [silencedetect @ 0x...] silence_end: 3.00006 | silence_duration: 1
_NUM = r"(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)"
START_RE = re.compile(rf"silence_start:\s*{_NUM}")
END_RE = re.compile(rf"silence_end:\s*{_NUM}\s*\|\s*silence_duration:\s*{_NUM}")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m sangam_ai.silence",
        description="Detect silences in a media file's audio via ffmpeg silencedetect.",
    )
    parser.add_argument("--input", required=True, help="media file to analyse")
    parser.add_argument("--threshold-db", type=float, default=-35.0, help="silence threshold in dBFS")
    parser.add_argument("--min-duration", type=float, default=0.45, help="minimum silence length in seconds")
    parser.add_argument("--out", default=None, help="write JSON here instead of stdout")
    return parser


def _fail(code: str, message: str) -> int:
    print(json.dumps({"error": {"code": code, "message": message}}), file=sys.stderr)
    return 1


def parse_silences(stderr: str, media_duration_seconds: float) -> list[dict[str, RationalTime]]:
    """Parse silencedetect stderr into {start, dur} rationals, in order.

    A silence still open at end of stream (ffmpeg emits no silence_end when
    the file ends silent) is closed at the media duration.
    """
    silences: list[dict[str, RationalTime]] = []
    pending_start: float | None = None
    for line in stderr.splitlines():
        end_match = END_RE.search(line)
        if end_match:
            duration = float(end_match.group(2))
            if pending_start is None:
                # Defensive: derive the start from end - duration.
                pending_start = float(end_match.group(1)) - duration
            silences.append(
                {"start": from_seconds(max(0.0, pending_start)), "dur": from_seconds(duration)}
            )
            pending_start = None
            continue
        start_match = START_RE.search(line)
        if start_match:
            pending_start = float(start_match.group(1))
    if pending_start is not None:
        tail = media_duration_seconds - max(0.0, pending_start)
        if tail > 0:
            silences.append(
                {"start": from_seconds(max(0.0, pending_start)), "dur": from_seconds(tail)}
            )
    return silences


def run(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)

    try:
        info = probe_media(args.input)
    except ProbeError as err:
        return _fail(err.code, str(err))
    if not info.has_audio:
        return _fail("silence.no_audio", f"{args.input} has no audio stream")

    cmd = [
        "ffmpeg",
        "-hide_banner",
        "-nostdin",
        "-i", args.input,
        "-vn",
        "-af", f"silencedetect=noise={args.threshold_db}dB:d={args.min_duration}",
        "-f", "null",
        "-",
    ]
    try:
        completed = subprocess.run(cmd, capture_output=True, text=True, check=False)
    except FileNotFoundError:
        return _fail("silence.no_ffmpeg", "ffmpeg is not on PATH")
    if completed.returncode != 0:
        return _fail(
            "silence.ffmpeg_failed",
            f"ffmpeg silencedetect failed on {args.input}: {completed.stderr.strip()[-500:]}",
        )

    payload: dict[str, object] = {
        "input": args.input,
        "thresholdDb": args.threshold_db,
        "minDurationSeconds": args.min_duration,
        "durationSeconds": info.duration_seconds,
        "silences": parse_silences(completed.stderr, info.duration_seconds),
    }
    rendered = json.dumps(payload, ensure_ascii=False, indent=2)
    if args.out is not None:
        try:
            with open(args.out, "w", encoding="utf-8") as f:
                f.write(rendered + "\n")
        except OSError as err:
            return _fail("output.unwritable", f"could not write {args.out}: {err}")
    else:
        print(rendered)
    return 0


def main() -> int:
    return run()


if __name__ == "__main__":
    sys.exit(main())
