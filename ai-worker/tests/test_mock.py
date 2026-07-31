from __future__ import annotations

import pytest

from sangam_ai.backends import mock
from sangam_ai.times import to_fraction

DURATION = 5.0


def _span_covered(words: list[mock.Word]) -> float:
    first_start = to_fraction(words[0].start)
    last_end = to_fraction(words[-1].start) + to_fraction(words[-1].dur)
    return float(last_end - first_start)


def test_covers_about_90_percent_of_duration() -> None:
    words = mock.transcribe(DURATION)
    assert words
    covered = _span_covered(words)
    assert 0.85 * DURATION <= covered <= 0.95 * DURATION
    # Everything stays inside the media.
    for w in words:
        start = to_fraction(w.start)
        assert 0 <= start
        assert start + to_fraction(w.dur) <= DURATION


def test_word_pacing_is_about_320ms() -> None:
    for w in mock.transcribe(DURATION):
        assert abs(float(to_fraction(w.dur)) - mock.WORD_SECONDS) <= 0.02


def test_deterministic_across_runs() -> None:
    assert mock.transcribe(DURATION, seed=7) == mock.transcribe(DURATION, seed=7)
    assert mock.transcribe(DURATION) == mock.transcribe(DURATION)


def test_seed_rotates_word_cycle() -> None:
    base = mock.transcribe(DURATION, seed=0)
    rotated = mock.transcribe(DURATION, seed=3)
    assert [w.text for w in base] != [w.text for w in rotated]
    # Timings are duration-driven, not seed-driven.
    assert [(w.start, w.dur) for w in base] == [(w.start, w.dur) for w in rotated]


def test_cycles_through_fixed_word_list() -> None:
    words = mock.transcribe(DURATION)
    for i, w in enumerate(words):
        assert w.text == mock.WORD_CYCLE[i % len(mock.WORD_CYCLE)]


def test_validates_lang_but_ignores_it() -> None:
    assert mock.transcribe(DURATION, lang="en") == mock.transcribe(DURATION, lang="hinglish")
    with pytest.raises(ValueError):
        mock.transcribe(DURATION, lang="fr")


def test_zero_duration_yields_no_words() -> None:
    assert mock.transcribe(0.0) == []
