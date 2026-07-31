"""Group a word stream into caption lines.

Break rules (Phase-0 defaults for the Hinglish caption engine): a line never
exceeds MAX_WORDS_PER_LINE words, never spans more than MAX_LINE_SPAN seconds
from first word start to last word end, and never bridges an inter-word
silence longer than MAX_WORD_GAP seconds. Comparisons are exact rational
arithmetic — never float seconds.
"""

from __future__ import annotations

from fractions import Fraction
from typing import Sequence

from .backends import Word
from .times import to_fraction

MAX_WORDS_PER_LINE = 4
MAX_LINE_SPAN = Fraction(7, 2)  # 3.5 s
MAX_WORD_GAP = Fraction(4, 5)  # 0.8 s


def assign_lines(words: Sequence[Word]) -> list[int]:
    """Return the caption line index for each word (parallel to `words`).

    Indexes start at 0 and increment by 1 at every break. `words` must be
    sorted by start time (backends emit them in speech order).
    """
    lines: list[int] = []
    line = 0
    line_start = Fraction(0)
    line_words = 0
    prev_end = Fraction(0)

    for word in words:
        start = to_fraction(word.start)
        end = start + to_fraction(word.dur)
        if line_words > 0:
            too_many = line_words + 1 > MAX_WORDS_PER_LINE
            too_long = end - line_start > MAX_LINE_SPAN
            gapped = start - prev_end > MAX_WORD_GAP
            if too_many or too_long or gapped:
                line += 1
                line_words = 0
        if line_words == 0:
            line_start = start
        lines.append(line)
        line_words += 1
        prev_end = end

    return lines
