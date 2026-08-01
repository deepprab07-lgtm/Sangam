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

Long scripts are synthesized chunk by chunk (sentence ends, word-capped) so
the job queue gets `{"progress": 0..1}` lines on stderr instead of a bar
stuck at 5%; `--estimate-only` answers "which backend would run, and how
long would it take" without loading a model — the honest-estimate rule from
Doc 01 §4.2, and the honest-backend rule applied before the run, not after.

Same CLI contract as the rest of the worker: JSON on stdout (or --out-json)
and exit 0, or a one-line JSON error object on stderr and exit 1.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import struct
import sys
import time
import wave
from typing import Callable, Sequence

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

# Estimate-only maths. Unhurried speech runs ~135 words per minute, so a word
# is a bit under half a second including the gap after it; Kokoro on CPU is
# roughly real time (that is why it was picked for the 4060-class baseline),
# so the ETA is the audio length itself with a little model-load overhead.
ESTIMATED_SECONDS_PER_WORD = 0.45
KOKORO_LOAD_SECONDS = 6.0
KOKORO_REALTIME_FACTOR = 1.0

# Long scripts are synthesized a chunk at a time so the job queue can show a
# moving bar (runAiJobProcess in mcp/src/ai-jobs.ts parses these stderr lines)
# instead of sitting at 5% for four minutes. Chunks are cut on sentence ends,
# with a word cap so an unpunctuated wall of text still reports progress.
CHUNK_MAX_WORDS = 40
# Silence stitched between chunks. For the mock this is exactly the gap it
# already puts between words, so chunking leaves its output bit-identical.
KOKORO_CHUNK_GAP_SECONDS = 0.10

_SENTENCE_END = re.compile(r"(?<=[.!?।…])\s+")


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


def split_chunks(text: str, max_words: int = CHUNK_MAX_WORDS) -> list[str]:
    """Cut a script into synthesis chunks on sentence ends, capped by words.

    Chunking exists for two reasons: a long utterance gives the caller no
    progress at all, and a model with a token limit would truncate it. The
    split is on whitespace only, so the word sequence — and therefore the
    mock's timing — is exactly what it would have been in one pass.
    """
    chunks: list[str] = []
    for sentence in _SENTENCE_END.split(text.strip()):
        words = sentence.split()
        if not words:
            continue
        for i in range(0, len(words), max_words):
            chunks.append(" ".join(words[i : i + max_words]))
    return chunks


def synthesize(
    text: str,
    speak: "Callable[[str, str, float], list[float]] | None",
    voice: str,
    speed: float,
    sample_rate: int,
    on_progress: "Callable[[float], None] | None" = None,
) -> list[float]:
    """Run the chosen backend over the script chunk by chunk.

    `speak=None` means the mock. Chunks are stitched with a silence equal to
    the gap the mock already leaves between words, so the mock's output is
    identical whether or not it was chunked (test-enforced).
    """
    chunks = split_chunks(text)
    gap_seconds = (
        MOCK_GAP_SECONDS / max(0.1, speed) if speak is None else KOKORO_CHUNK_GAP_SECONDS
    )
    gap = [0.0] * int(gap_seconds * sample_rate)
    samples: list[float] = []
    for i, chunk in enumerate(chunks):
        if i != 0:
            samples.extend(gap)
        samples.extend(speak(chunk, voice, speed) if speak is not None else mock_speech(chunk, speed, sample_rate))
        if on_progress is not None:
            on_progress((i + 1) / len(chunks))
    return samples


def report_progress(fraction: float) -> None:
    """One {"progress": 0..1} JSON line on stderr — the job-queue contract."""
    print(json.dumps({"progress": round(min(1.0, max(0.0, fraction)), 4)}), file=sys.stderr, flush=True)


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
    parser.add_argument(
        "--estimate-only",
        action="store_true",
        help="report {etaSeconds, backend, speech, audioSeconds} without synthesizing anything",
    )
    parser.add_argument("--out-json", default=None, help="write the JSON result here instead of stdout")
    return parser


def _emit(payload: dict[str, object], out_json: "str | None") -> int:
    rendered = json.dumps(payload, ensure_ascii=False, indent=2)
    if out_json is not None:
        try:
            with open(out_json, "w", encoding="utf-8") as f:
                f.write(rendered + "\n")
        except OSError as err:
            return _fail("output.unwritable", f"could not write {out_json}: {err}")
    else:
        print(rendered)
    return 0


def _estimate(args: argparse.Namespace, requested: str, text: str, word_count: int) -> int:
    """--estimate-only: which backend WOULD run, and how long it would take.

    Nothing is synthesized and no model is loaded — only an import check, the
    same cheap probe the background module uses. The honesty rule applies to
    estimates too: if the answer is the mock, the estimate says so before the
    user commits, not after.
    """
    audio_seconds = round(word_count * ESTIMATED_SECONDS_PER_WORD / max(0.1, args.speed), 3)
    backend = "mock"
    note = ""
    if requested in ("auto", "kokoro"):
        ok, detail = kokoro_tts.availability_detail()
        if ok:
            backend = "kokoro"
            note = detail
        elif requested == "kokoro":
            return _fail("tts.backend_unavailable", f"{detail}. {kokoro_tts.INSTALL_HINT}")
        else:
            note = f"kokoro unavailable, the mock would run instead: {detail}"

    eta = (
        round(KOKORO_LOAD_SECONDS + audio_seconds * KOKORO_REALTIME_FACTOR, 2)
        if backend == "kokoro"
        # The mock is arithmetic on a list of floats: fast, but not free on a
        # long script (it writes every sample), so scale rather than say 0.
        else round(0.2 + audio_seconds * 0.05, 2)
    )
    payload: dict[str, object] = {
        "mode": args.voice,
        "voice": args.voice,
        "backend": backend,
        "speech": backend != "mock",
        "words": word_count,
        "audioSeconds": audio_seconds,
        "etaSeconds": eta,
        "chunks": len(split_chunks(text)),
    }
    if note != "":
        payload["note"] = note
        payload["backendDetail"] = note
    return _emit(payload, args.out_json)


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
    word_count = len(text.split())

    if args.estimate_only:
        return _estimate(args, requested, text, word_count)

    backend = "mock"
    sample_rate = MOCK_SAMPLE_RATE
    note = ""
    if requested in ("auto", "kokoro"):
        try:
            speak = kokoro_tts.create_speak_fn(args.voice)
            sample_rate = kokoro_tts.SAMPLE_RATE
            samples = synthesize(text, speak, args.voice, args.speed, sample_rate, report_progress)
            backend = "kokoro"
        except BackendUnavailable as err:
            if requested == "kokoro":
                return _fail("tts.backend_unavailable", str(err))
            # auto: fall back, and say so rather than passing tones off as speech.
            note = f"kokoro unavailable, used the mock instead: {err}"
            sample_rate = MOCK_SAMPLE_RATE
            samples = synthesize(text, None, args.voice, args.speed, sample_rate, report_progress)
    else:
        samples = synthesize(text, None, args.voice, args.speed, sample_rate, report_progress)

    try:
        write_wav(args.out, samples, sample_rate)
    except OSError as err:
        return _fail("output.unwritable", f"could not write {args.out}: {err}")

    duration = len(samples) / sample_rate
    payload = {
        "out": args.out,
        "outputPath": args.out,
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

    return _emit(payload, args.out_json)


def main() -> int:
    return run()


if __name__ == "__main__":
    sys.exit(main())
