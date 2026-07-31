"""Rational time helpers mirroring formats/src/time.ts.

All times exchanged with the engine are exact rationals {num, den} in SECONDS.
Never float seconds in documents or tool payloads: floats drift, and the
engine, the MCP layer, and this worker must agree on positions bit-for-bit
(Doc 02 section 4 — non-negotiable format rule).
"""

from __future__ import annotations

import math
from fractions import Fraction
from typing import TypedDict


class RationalTime(TypedDict):
    num: int
    den: int


def rt(num: int, den: int = 1) -> RationalTime:
    if not isinstance(num, int) or not isinstance(den, int) or den <= 0:
        raise ValueError(f"invalid rational time {num}/{den}: integers with den > 0 required")
    return {"num": num, "den": den}


def normalize(t: RationalTime) -> RationalTime:
    g = math.gcd(t["num"], t["den"])
    if g == 0:
        g = 1
    # num divides exactly by the gcd, so floor division is exact even when negative.
    return {"num": t["num"] // g, "den": t["den"] // g}


def _js_round(x: float) -> int:
    # Mirrors JS Math.round (half toward +infinity). Python's round() uses
    # banker's rounding, which would disagree with the engine's fromSeconds
    # on exact halves — the two sides must produce identical integers.
    return math.floor(x + 0.5)


def from_seconds(seconds: float, den: int = 1000) -> RationalTime:
    """Parse float seconds into a rational at the given timebase (default 1/1000)."""
    return normalize(rt(_js_round(seconds * den), den))


def to_seconds(t: RationalTime) -> float:
    return t["num"] / t["den"]


def to_fraction(t: RationalTime) -> Fraction:
    """Exact form for arithmetic/comparisons — never compare via to_seconds floats."""
    return Fraction(t["num"], t["den"])
