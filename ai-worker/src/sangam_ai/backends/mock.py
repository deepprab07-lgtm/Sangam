"""Deterministic mock ASR backend for CI and offline development.

No model and no audio decoding: word timings are synthesized from the media
duration alone, so results are bit-for-bit reproducible for the same
(duration, seed) inputs — which is what golden tests and agent-loop CI need.
"""

from __future__ import annotations

from ..times import from_seconds
from . import Word

LANGS = ("hinglish", "hi", "en")

WORD_CYCLE = (
    "kya", "haal", "hai", "doston", "aaj",
    "hum", "sangam", "editor", "ka", "demo",
    "dekhenge", "chalo", "shuru", "karte", "hain",
)

# ~0.32 s per word, words spread evenly over ~90% of the media duration
# (centred, so there is a lead-in and tail like real speech).
WORD_SECONDS = 0.32
COVERAGE = 0.9


def transcribe(duration_seconds: float, seed: int | None = None, lang: str = "hinglish") -> list[Word]:
    """Emit a fixed Hinglish word stream for a clip of the given duration.

    `lang` is validated but ignored (the word list is fixed); `seed` rotates
    the starting point in the word cycle, keeping determinism per (D, seed).
    """
    if lang not in LANGS:
        raise ValueError(f"unsupported lang {lang!r}: expected one of {LANGS}")
    if duration_seconds <= 0:
        return []

    span = COVERAGE * duration_seconds
    lead_in = (duration_seconds - span) / 2
    count = max(1, int(span // WORD_SECONDS))
    step = span / count
    offset = 0 if seed is None else seed % len(WORD_CYCLE)

    words: list[Word] = []
    for i in range(count):
        start = lead_in + i * step
        words.append(
            Word(
                text=WORD_CYCLE[(offset + i) % len(WORD_CYCLE)],
                start=from_seconds(start),
                dur=from_seconds(min(WORD_SECONDS, step)),
            )
        )
    return words
