from __future__ import annotations

import math

import pytest

from sangam_ai.times import from_seconds, normalize, rt, to_fraction, to_seconds


def test_round_trip_at_default_timebase() -> None:
    for sec in (0.0, 0.25, 0.32, 1.5, 4.498, 123.456):
        t = from_seconds(sec)
        assert isinstance(t["num"], int)
        assert isinstance(t["den"], int)
        assert t["den"] > 0
        # Round-trip is exact to within half a tick of the 1/1000 timebase.
        assert abs(to_seconds(t) - sec) <= 0.5 / 1000


def test_normalizes_via_gcd() -> None:
    assert from_seconds(0.5) == {"num": 1, "den": 2}
    assert from_seconds(1.5) == {"num": 3, "den": 2}
    assert from_seconds(2.0) == {"num": 2, "den": 1}
    assert normalize({"num": 4020, "den": 30}) == {"num": 134, "den": 1}
    t = from_seconds(0.32)
    assert math.gcd(t["num"], t["den"]) == 1


def test_matches_js_math_round_semantics() -> None:
    # JS Math.round rounds halves toward +infinity; Python's round() would
    # give 0 for both of these. The engine and worker must agree bit-for-bit.
    assert from_seconds(0.5, den=1) == {"num": 1, "den": 1}
    assert from_seconds(-0.5, den=1) == {"num": 0, "den": 1}


def test_rt_rejects_bad_denominators() -> None:
    with pytest.raises(ValueError):
        rt(1, 0)
    with pytest.raises(ValueError):
        rt(1, -5)


def test_to_fraction_is_exact() -> None:
    assert to_fraction({"num": 1, "den": 3}) * 3 == 1
