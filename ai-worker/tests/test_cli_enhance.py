from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

from sangam_ai.probe import probe_media


def _run(args: list[str], env: dict[str, str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-m", "sangam_ai.enhance", *args],
        capture_output=True,
        text=True,
        env=env,
    )


def test_estimate_only_returns_sane_eta_without_running(
    small_video: Path, cli_env: dict[str, str], tmp_path: Path
) -> None:
    out = tmp_path / "should_not_exist.mp4"
    result = _run(
        ["--input", str(small_video), "--mode", "smooth60", "--out", str(out), "--estimate-only"],
        cli_env,
    )
    assert result.returncode == 0, result.stderr
    payload = json.loads(result.stdout)
    assert payload["backend"] == "ffmpeg-cpu"
    assert payload["mode"] == "smooth60"
    # 2 s source at a >1x realtime factor: sane means "positive and bounded",
    # not "wall-clock accurate" (that's the whole point of an estimate).
    assert 0 < payload["etaSeconds"] < 300
    assert not out.exists()


def test_denoise_produces_playable_mp4(small_video: Path, cli_env: dict[str, str], tmp_path: Path) -> None:
    out = tmp_path / "denoised.mp4"
    result = _run(["--input", str(small_video), "--mode", "denoise", "--out", str(out)], cli_env)
    assert result.returncode == 0, result.stderr
    payload = json.loads(result.stdout)
    assert payload["mode"] == "denoise"
    assert payload["backend"] == "ffmpeg-cpu"
    assert payload["outputPath"] == str(out)
    assert payload["wallSeconds"] > 0

    info = probe_media(str(out))
    assert abs(info.duration_seconds - 2.0) <= 0.2
    video = next(s for s in info.streams if s.codec_type == "video")
    assert video.codec_name == "h264"


def test_smooth60_output_is_60fps(small_video: Path, cli_env: dict[str, str], tmp_path: Path) -> None:
    out = tmp_path / "smooth60.mp4"
    result = _run(["--input", str(small_video), "--mode", "smooth60", "--out", str(out)], cli_env)
    assert result.returncode == 0, result.stderr

    probe = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=r_frame_rate",
         "-of", "csv=p=0", str(out)],
        capture_output=True, text=True, check=True,
    )
    assert probe.stdout.strip() == "60/1"


def test_upscale2x_doubles_dimensions(small_video: Path, cli_env: dict[str, str], tmp_path: Path) -> None:
    out = tmp_path / "upscaled.mp4"
    result = _run(["--input", str(small_video), "--mode", "upscale2x", "--out", str(out)], cli_env)
    assert result.returncode == 0, result.stderr

    src = probe_media(str(small_video))
    dst = probe_media(str(out))
    src_v = next(s for s in src.streams if s.codec_type == "video")
    dst_v = next(s for s in dst.streams if s.codec_type == "video")
    assert dst_v.width == src_v.width * 2
    assert dst_v.height == src_v.height * 2


def test_unavailable_model_backend_is_structured_error(
    small_video: Path, cli_env: dict[str, str], tmp_path: Path
) -> None:
    env = dict(cli_env)
    env["SANGAM_ENHANCE_BACKEND"] = "rife"
    out = tmp_path / "rife_out.mp4"
    result = _run(["--input", str(small_video), "--mode", "smooth60", "--out", str(out)], env)
    assert result.returncode == 1
    error = json.loads(result.stderr)["error"]
    assert error["code"] == "backend.unavailable"
    assert "pip install" in error["message"]
    assert not out.exists()


def test_missing_input_is_structured_error(cli_env: dict[str, str], tmp_path: Path) -> None:
    out = tmp_path / "out.mp4"
    result = _run(["--input", "/nonexistent/clip.mp4", "--mode", "denoise", "--out", str(out)], cli_env)
    assert result.returncode == 1
    error = json.loads(result.stderr)["error"]
    assert error["code"] == "probe.not_found"
