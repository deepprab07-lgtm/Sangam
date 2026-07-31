from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

from sangam_ai.times import to_seconds


def _run(args: list[str], env: dict[str, str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-m", "sangam_ai.beats", *args],
        capture_output=True,
        text=True,
        env=env,
    )


def test_120bpm_click_track(click_track_wav: Path, cli_env: dict[str, str]) -> None:
    result = _run(["--input", str(click_track_wav)], cli_env)
    assert result.returncode == 0, result.stderr
    payload = json.loads(result.stdout)
    assert payload["backend"] == "energy-flux"
    assert abs(payload["bpm"] - 120.0) <= 3.0

    beats = [to_seconds(b) for b in payload["beats"]]
    assert payload["count"] == len(beats)
    assert len(beats) >= 6  # ~12 beats expected over 6 s at 120 BPM
    diffs = [b - a for a, b in zip(beats, beats[1:])]
    diffs.sort()
    median = diffs[len(diffs) // 2]
    assert abs(median - 0.5) <= 0.05

    for b in payload["beats"]:
        assert isinstance(b["num"], int) and isinstance(b["den"], int) and b["den"] > 0


def test_deterministic_across_runs(click_track_wav: Path, cli_env: dict[str, str]) -> None:
    args = ["--input", str(click_track_wav)]
    first = _run(args, cli_env)
    second = _run(args, cli_env)
    assert first.returncode == 0 and second.returncode == 0
    assert first.stdout == second.stdout


def test_bpm_range_is_respected(click_track_wav: Path, cli_env: dict[str, str]) -> None:
    result = _run(["--input", str(click_track_wav), "--min-bpm", "100", "--max-bpm", "140"], cli_env)
    assert result.returncode == 0, result.stderr
    payload = json.loads(result.stdout)
    assert 100.0 <= payload["bpm"] <= 140.0


def test_pure_tone_has_no_reliable_onsets(sine_wav: Path, cli_env: dict[str, str]) -> None:
    # A constant tone has no strong onsets; the CLI should still succeed and
    # return a well-formed (possibly sparse) payload rather than crashing.
    result = _run(["--input", str(sine_wav)], cli_env)
    assert result.returncode == 0, result.stderr
    payload = json.loads(result.stdout)
    assert "bpm" in payload
    assert isinstance(payload["beats"], list)


def test_missing_input_is_structured_error(cli_env: dict[str, str]) -> None:
    result = _run(["--input", "/nonexistent/audio.wav"], cli_env)
    assert result.returncode == 1
    error = json.loads(result.stderr)["error"]
    assert error["code"] == "probe.not_found"


def test_invalid_bpm_range_is_structured_error(click_track_wav: Path, cli_env: dict[str, str]) -> None:
    result = _run(["--input", str(click_track_wav), "--min-bpm", "150", "--max-bpm", "100"], cli_env)
    assert result.returncode == 1
    error = json.loads(result.stderr)["error"]
    assert error["code"] == "beats.invalid_range"
