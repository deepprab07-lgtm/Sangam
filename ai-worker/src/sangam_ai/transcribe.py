"""Transcription CLI: python -m sangam_ai.transcribe --input clip.mp4 [...]

Contract (consumed by the engine's transcribe job):
  - success: JSON document on stdout (or --out PATH), exit code 0;
  - failure: one-line JSON error object {"error": {"code", "message"}} on
    stderr, exit code 1 — machine-readable so an agent can read the failure
    and fix its own call, matching the engine's validator style.

Output shape: {backend, lang, durationSeconds, words: [{text, start, dur,
line}]} where start/dur are rational {num, den} seconds — never floats.
"""

from __future__ import annotations

import argparse
import json
import sys
from typing import Sequence

from .backends import BackendUnavailable, Word
from .backends import faster_whisper as fw_backend
from .backends import mock as mock_backend
from .lines import assign_lines
from .probe import ProbeError, probe_media

LANGS = ("hinglish", "hi", "en")
BACKENDS = ("auto", "mock", "faster_whisper")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m sangam_ai.transcribe",
        description="Transcribe a media file into word-timestamped Hinglish captions.",
    )
    parser.add_argument("--input", required=True, help="media file to transcribe")
    parser.add_argument(
        "--backend",
        choices=BACKENDS,
        default="auto",
        help="auto = faster_whisper if importable, else mock (choice printed to stderr)",
    )
    parser.add_argument("--lang", choices=LANGS, default="hinglish")
    parser.add_argument("--seed", type=int, default=None, help="mock backend only: rotates the word cycle")
    parser.add_argument("--format", choices=("json",), default="json")
    parser.add_argument("--out", default=None, help="write JSON here instead of stdout")
    return parser


def _fail(code: str, message: str) -> int:
    print(json.dumps({"error": {"code": code, "message": message}}), file=sys.stderr)
    return 1


def _payload(backend: str, lang: str, duration_seconds: float, words: Sequence[Word]) -> dict[str, object]:
    lines = assign_lines(words)
    return {
        "backend": backend,
        "lang": lang,
        "durationSeconds": duration_seconds,
        "words": [
            {"text": w.text, "start": w.start, "dur": w.dur, "line": line}
            for w, line in zip(words, lines, strict=True)
        ],
    }


def run(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)

    try:
        info = probe_media(args.input)
    except ProbeError as err:
        return _fail(err.code, str(err))

    backend: str = args.backend
    if backend == "auto":
        backend = "faster_whisper" if fw_backend.is_available() else "mock"
        print(f"sangam-ai: auto backend resolved to {backend}", file=sys.stderr)

    try:
        if backend == "mock":
            words = mock_backend.transcribe(info.duration_seconds, seed=args.seed, lang=args.lang)
        else:
            words = fw_backend.transcribe(args.input, lang=args.lang)
    except BackendUnavailable as err:
        return _fail("backend.unavailable", str(err))

    rendered = json.dumps(_payload(backend, args.lang, info.duration_seconds, words), ensure_ascii=False, indent=2)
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
