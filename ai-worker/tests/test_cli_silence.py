from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

from sangam_ai.times import to_seconds


def _run(args: list[str], env: dict[str, str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-m", "sangam_ai.silence", *args],
        capture_output=True,
        text=True,
        env=env,
    )


def test_detects_inserted_1s_gap(gap_wav: Path, cli_env: dict[str, str]) -> None:
    result = _run(["--input", str(gap_wav)], cli_env)
    assert result.returncode == 0, result.stderr
    payload = json.loads(result.stdout)
    assert payload["thresholdDb"] == -35.0
    assert payload["minDurationSeconds"] == 0.45
    assert abs(payload["durationSeconds"] - 5.0) <= 0.1

    silences = payload["silences"]
    assert silences, "expected the 1 s inserted gap to be detected"
    matches = [
        s
        for s in silences
        if abs(to_seconds(s["start"]) - 2.0) <= 0.2 and abs(to_seconds(s["dur"]) - 1.0) <= 0.2
    ]
    assert matches, f"no silence near start=2.0s dur=1.0s in {silences}"
    for s in silences:
        assert isinstance(s["start"]["num"], int) and s["start"]["den"] > 0
        assert isinstance(s["dur"]["num"], int) and s["dur"]["den"] > 0


def test_pure_tone_has_no_silences(sine_wav: Path, cli_env: dict[str, str]) -> None:
    result = _run(["--input", str(sine_wav)], cli_env)
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout)["silences"] == []


def test_missing_input_is_structured_error(cli_env: dict[str, str]) -> None:
    result = _run(["--input", "/nonexistent/audio.wav"], cli_env)
    assert result.returncode == 1
    error = json.loads(result.stderr)["error"]
    assert error["code"] == "probe.not_found"


def test_parse_closes_trailing_silence_at_media_end() -> None:
    from sangam_ai.silence import parse_silences

    stderr = (
        "[silencedetect @ 0x1] silence_start: 1.5\n"
        "[silencedetect @ 0x1] silence_end: 2.5 | silence_duration: 1\n"
        "[silencedetect @ 0x1] silence_start: 4\n"
    )
    silences = parse_silences(stderr, media_duration_seconds=5.0)
    assert silences == [
        {"start": {"num": 3, "den": 2}, "dur": {"num": 1, "den": 1}},
        {"start": {"num": 4, "den": 1}, "dur": {"num": 1, "den": 1}},
    ]
