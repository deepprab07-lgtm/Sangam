"""Text-to-speech CLI: python -m sangam_ai.tts --text "..." --out vo.wav

Local voiceover (Doc 01 §6's TTS addition; `tts_voiceover` in the Doc 02 MCP
surface). Kokoro (Apache-2.0) is the model backend, chosen because it fits
the RTX 4060-class baseline and runs near real time on CPU — and because it
speaks Hindi, which an English-only voice would make useless for the audience
this product is aimed at.

Two backends, the same pattern as every other module here:

  kokoro  the real model, guarded so a missing package is a clear message
  mock    a deterministic formant-ish tone, so the timing, muxing and
          timeline plumbing can be exercised with no model present

The mock is never dressed up as speech: the JSON says which backend ran, and
`speech` is false for the mock. Nothing downstream has to guess.

Output is a mono 24 kHz WAV written with the standard library, so this module
needs neither numpy nor ffmpeg to produce audio. Timing is reported so the
caller can place the voiceover on the timeline without probing the file.

Same CLI contract as the rest of the worker: JSON on stdout (or --out-json)
and exit 0, or a one-line JSON error object on stderr and exit 1.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import struct
import sys
import time
import wave
from typing import Sequence

from .backends import BackendUnavailable
from .backends import kokoro_tts
from .times import from_seconds

BACKENDS = ("auto", "kokoro", "mock")
MOCK_SAMPLE_RATE = 24000

# Rough syllable rate of unhurried speech. The mock uses it so a 40-word
# script produces a plausibly long clip rather than a fixed beep — timing
# bugs downstream show up only when the durations are realistic.
MOCK_SECONDS_PER_WORD = 0.42
MOCK_GAP_SECONDS = 0.12


def _fail(code: str, message: str) -> int:
    print(json.dumps({"error": {"code": code, "message": message}}), file=sys.stderr)
    return 1


def mock_speech(text: str, speed: float, sample_rate: int = MOCK_SAMPLE_RATE) -> list[float]:
    """A deterministic stand-in: one short tone burst per word.

    Pitch cycles over a few values so the waveform is visibly word-shaped in
    the timeline's audio strip — a flat sine would hide off-by-one bugs in
    word placement that this makes obvious.
    """
    words = [w for w in text.split() if w != ""]
    samples: list[float] = []
    for i, word in enumerate(words):
        freq = 150.0 + 40.0 * (len(word) % 5)
        dur = max(0.08, MOCK_SECONDS_PER_WORD * (0.6 + 0.1 * min(len(word), 8)) / max(0.1, speed))
        n = int(dur * sample_rate)
        for s in range(n):
            # Short attack/decay envelope so bursts do not click.
            env = min(1.0, s / (0.01 * sample_rate), (n - s) / (0.02 * sample_rate))
            samples.append(0.35 * env * math.sin(2 * math.pi * freq * s / sample_rate))
        if i != len(words) - 1:
            samples.extend([0.0] * int(MOCK_GAP_SECONDS / max(0.1, speed) * sample_rate))
    return samples


def write_wav(path: str, samples: Sequence[float], sample_rate: int) -> None:
    """Mono 16-bit PCM, standard library only."""
    frames = bytearray()
    for value in samples:
        clipped = max(-1.0, min(1.0, value))
        frames += struct.pack("<h", int(clipped * 32767))
    with wave.open(path, "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(sample_rate)
        out.writeframes(bytes(frames))


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m sangam_ai.tts",
        description="Synthesize a local voiceover (Kokoro, Apache-2.0) to a WAV file.",
    )
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--text", help="the script to speak")
    source.add_argument("--text-file", help="read the script from this file (UTF-8)")
    parser.add_argument("--out", required=True, help="WAV file to write")
    parser.add_argument("--voice", default=kokoro_tts.DEFAULT_VOICE, help="hi_female | hi_male | en_female | en_male")
    parser.add_argument("--speed", type=float, default=1.0, help="speaking rate multiplier (0.5–2.0)")
    parser.add_argument("--backend", default="auto", choices=BACKENDS)
    parser.add_argument("--out-json", default=None, help="write the JSON result here instead of stdout")
    return parser


def run(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)

    if args.text_file is not None:
        try:
            with open(args.text_file, "r", encoding="utf-8") as f:
                text = f.read()
        except OSError as err:
            return _fail("tts.unreadable", f"could not read {args.text_file}: {err}")
    else:
        text = args.text
    text = text.strip()
    if text == "":
        return _fail("tts.empty", "nothing to speak")
    if not 0.5 <= args.speed <= 2.0:
        return _fail("tts.bad_speed", f"speed {args.speed} is outside 0.5–2.0")
    if args.voice not in kokoro_tts.VOICES:
        return _fail(
            "tts.unknown_voice",
            f"unknown voice {args.voice!r}; known: {', '.join(sorted(kokoro_tts.VOICES))}",
        )

    requested = os.environ.get("SANGAM_TTS_BACKEND", args.backend)
    started = time.monotonic()

    backend = "mock"
    sample_rate = MOCK_SAMPLE_RATE
    note = ""
    if requested in ("auto", "kokoro"):
        try:
            speak = kokoro_tts.create_speak_fn(args.voice)
            samples = speak(text, args.voice, args.speed)
            backend = "kokoro"
            sample_rate = kokoro_tts.SAMPLE_RATE
        except BackendUnavailable as err:
            if requested == "kokoro":
                return _fail("tts.backend_unavailable", str(err))
            # auto: fall back, and say so rather than passing tones off as speech.
            note = f"kokoro unavailable, used the mock instead: {err}"
            samples = mock_speech(text, args.speed)
    else:
        samples = mock_speech(text, args.speed)

    try:
        write_wav(args.out, samples, sample_rate)
    except OSError as err:
        return _fail("output.unwritable", f"could not write {args.out}: {err}")

    duration = len(samples) / sample_rate
    payload = {
        "out": args.out,
        "backend": backend,
        # False for the mock: this is tone bursts, not speech. Callers that
        # show a result line say so instead of implying a model spoke.
        "speech": backend != "mock",
        "voice": args.voice,
        "speed": args.speed,
        "words": len(text.split()),
        "sampleRate": sample_rate,
        "durationSeconds": round(duration, 3),
        "dur": from_seconds(duration),
        "elapsedSeconds": round(time.monotonic() - started, 3),
    }
    if note != "":
        payload["note"] = note

    rendered = json.dumps(payload, ensure_ascii=False, indent=2)
    if args.out_json is not None:
        try:
            with open(args.out_json, "w", encoding="utf-8") as f:
                f.write(rendered + "\n")
        except OSError as err:
            return _fail("output.unwritable", f"could not write {args.out_json}: {err}")
    else:
        print(rendered)
    return 0


def main() -> int:
    return run()


if __name__ == "__main__":
    sys.exit(main())
