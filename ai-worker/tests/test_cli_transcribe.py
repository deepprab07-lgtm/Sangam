from __future__ import annotations

import importlib.util
import json
import math
import subprocess
import sys
from pathlib import Path

import pytest

HAS_FASTER_WHISPER = importlib.util.find_spec("faster_whisper") is not None


def _run(args: list[str], env: dict[str, str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-m", "sangam_ai.transcribe", *args],
        capture_output=True,
        text=True,
        env=env,
    )


def _assert_valid_payload(payload: dict[str, object], expect_backend: str) -> None:
    assert payload["backend"] == expect_backend
    assert payload["lang"] in ("hinglish", "hi", "en")
    duration = payload["durationSeconds"]
    assert isinstance(duration, float)
    words = payload["words"]
    assert isinstance(words, list) and words
    prev_line = 0
    for word in words:
        assert isinstance(word["text"], str) and word["text"]
        for key in ("start", "dur"):
            t = word[key]
            assert isinstance(t["num"], int)
            assert isinstance(t["den"], int)
            assert t["den"] > 0
            assert math.gcd(t["num"], t["den"]) == 1  # normalized
        line = word["line"]
        assert isinstance(line, int)
        assert line in (prev_line, prev_line + 1)  # incrementing indexes
        prev_line = line


def test_mock_end_to_end(sine_wav: Path, cli_env: dict[str, str]) -> None:
    result = _run(["--input", str(sine_wav), "--backend", "mock", "--seed", "1"], cli_env)
    assert result.returncode == 0, result.stderr
    payload = json.loads(result.stdout)
    _assert_valid_payload(payload, expect_backend="mock")
    assert abs(payload["durationSeconds"] - 5.0) <= 0.1


def test_mock_is_deterministic_across_processes(sine_wav: Path, cli_env: dict[str, str]) -> None:
    args = ["--input", str(sine_wav), "--backend", "mock", "--seed", "4"]
    first = _run(args, cli_env)
    second = _run(args, cli_env)
    assert first.returncode == 0 and second.returncode == 0
    assert first.stdout == second.stdout


def test_out_writes_file(sine_wav: Path, cli_env: dict[str, str], tmp_path: Path) -> None:
    out = tmp_path / "words.json"
    result = _run(["--input", str(sine_wav), "--backend", "mock", "--out", str(out)], cli_env)
    assert result.returncode == 0, result.stderr
    assert result.stdout == ""
    payload = json.loads(out.read_text(encoding="utf-8"))
    _assert_valid_payload(payload, expect_backend="mock")


def test_missing_input_is_structured_error(cli_env: dict[str, str]) -> None:
    result = _run(["--input", "/nonexistent/clip.mp4", "--backend", "mock"], cli_env)
    assert result.returncode == 1
    error = json.loads(result.stderr)["error"]
    assert error["code"] == "probe.not_found"
    assert "clip.mp4" in error["message"]


@pytest.mark.skipif(HAS_FASTER_WHISPER, reason="auto would engage the real model; mock-only in CI")
def test_auto_falls_back_to_mock_and_reports_choice(sine_wav: Path, cli_env: dict[str, str]) -> None:
    result = _run(["--input", str(sine_wav), "--backend", "auto"], cli_env)
    assert result.returncode == 0, result.stderr
    assert "auto backend resolved to mock" in result.stderr
    assert json.loads(result.stdout)["backend"] == "mock"


@pytest.mark.skipif(HAS_FASTER_WHISPER, reason="backend is available here")
def test_unavailable_backend_is_structured_error(sine_wav: Path, cli_env: dict[str, str]) -> None:
    result = _run(["--input", str(sine_wav), "--backend", "faster_whisper"], cli_env)
    assert result.returncode == 1
    error = json.loads(result.stderr)["error"]
    assert error["code"] == "backend.unavailable"
    assert "pip install" in error["message"]


def test_rejects_unknown_lang(sine_wav: Path, cli_env: dict[str, str]) -> None:
    result = _run(["--input", str(sine_wav), "--backend", "mock", "--lang", "fr"], cli_env)
    assert result.returncode == 2  # argparse usage error
