from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path


def _run(args: list[str], env: dict[str, str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-m", "sangam_ai.reframe", *args],
        capture_output=True,
        text=True,
        env=env,
    )


def _dims(path: Path) -> tuple[str, int, int]:
    probe = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0",
         "-show_entries", "stream=codec_name,width,height", "-of", "csv=p=0", str(path)],
        capture_output=True, text=True, check=True,
    )
    codec, width, height = probe.stdout.strip().split(",")
    return codec, int(width), int(height)


def test_9x16_is_1080x1920_h264(wide_video: Path, cli_env: dict[str, str], tmp_path: Path) -> None:
    out = tmp_path / "vertical.mp4"
    result = _run(["--input", str(wide_video), "--target", "9x16", "--out", str(out)], cli_env)
    assert result.returncode == 0, result.stderr
    payload = json.loads(result.stdout)
    assert payload["target"] == "9x16"
    assert payload["width"] == 1080 and payload["height"] == 1920
    assert payload["strategyUsed"] == "center"
    assert payload["backend"] == "ffmpeg-cpu"

    codec, w, h = _dims(out)
    assert codec == "h264"
    assert (w, h) == (1080, 1920)


def test_1x1_is_1080x1080(wide_video: Path, cli_env: dict[str, str], tmp_path: Path) -> None:
    out = tmp_path / "square.mp4"
    result = _run(["--input", str(wide_video), "--target", "1x1", "--out", str(out)], cli_env)
    assert result.returncode == 0, result.stderr
    payload = json.loads(result.stdout)
    assert payload["width"] == 1080 and payload["height"] == 1080
    _, w, h = _dims(out)
    assert (w, h) == (1080, 1080)


def test_4x5_is_1080x1350(wide_video: Path, cli_env: dict[str, str], tmp_path: Path) -> None:
    out = tmp_path / "portrait.mp4"
    result = _run(["--input", str(wide_video), "--target", "4x5", "--out", str(out)], cli_env)
    assert result.returncode == 0, result.stderr
    payload = json.loads(result.stdout)
    assert payload["width"] == 1080 and payload["height"] == 1350
    _, w, h = _dims(out)
    assert (w, h) == (1080, 1350)


def test_strategy_center_reports_no_fallback_note(wide_video: Path, cli_env: dict[str, str], tmp_path: Path) -> None:
    out = tmp_path / "centered.mp4"
    result = _run(
        ["--input", str(wide_video), "--target", "9x16", "--out", str(out), "--strategy", "center"], cli_env
    )
    assert result.returncode == 0, result.stderr
    payload = json.loads(result.stdout)
    assert payload["strategyUsed"] == "center"
    assert "note" not in payload


def test_strategy_auto_falls_back_to_center_without_mediapipe(
    wide_video: Path, cli_env: dict[str, str], tmp_path: Path
) -> None:
    out = tmp_path / "auto.mp4"
    result = _run(
        ["--input", str(wide_video), "--target", "9x16", "--out", str(out), "--strategy", "auto"], cli_env
    )
    assert result.returncode == 0, result.stderr
    payload = json.loads(result.stdout)
    assert payload["strategyUsed"] == "center"
    assert "mediapipe" in payload["note"]


def test_missing_input_is_structured_error(cli_env: dict[str, str], tmp_path: Path) -> None:
    out = tmp_path / "out.mp4"
    result = _run(["--input", "/nonexistent/clip.mp4", "--target", "9x16", "--out", str(out)], cli_env)
    assert result.returncode == 1
    error = json.loads(result.stderr)["error"]
    assert error["code"] == "probe.not_found"
