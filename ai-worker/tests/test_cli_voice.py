from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

from sangam_ai.probe import probe_media


def _run(args: list[str], env: dict[str, str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-m", "sangam_ai.voice", *args],
        capture_output=True,
        text=True,
        env=env,
    )


def _measure_lufs(path: Path) -> float:
    """Independent measurement pass — never reuses voice.py's own reported
    value — so the test actually checks the audio, not the module's math."""
    completed = subprocess.run(
        [
            "ffmpeg", "-hide_banner", "-nostdin",
            "-i", str(path), "-af", "loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json",
            "-f", "null", "-",
        ],
        capture_output=True, text=True, check=True,
    )
    import re

    match = re.findall(r"\{[^{}]*\"input_i\"[^{}]*\}", completed.stderr, re.DOTALL)
    assert match, completed.stderr
    return float(json.loads(match[-1])["input_i"])


def test_clean_profile_hits_target_lufs(noisy_wav: Path, cli_env: dict[str, str], tmp_path: Path) -> None:
    out = tmp_path / "clean.wav"
    result = _run(["--input", str(noisy_wav), "--profile", "clean", "--out", str(out)], cli_env)
    assert result.returncode == 0, result.stderr
    payload = json.loads(result.stdout)
    assert payload["profile"] == "clean"
    assert payload["backend"] == "ffmpeg-cpu"
    assert payload["outputPath"] == str(out)
    assert isinstance(payload["inputLufs"], float)
    assert payload["wallSeconds"] > 0

    measured = _measure_lufs(out)
    assert abs(measured - (-14.0)) <= 1.5


def test_podcast_profile_hits_custom_target_lufs(noisy_wav: Path, cli_env: dict[str, str], tmp_path: Path) -> None:
    out = tmp_path / "podcast.wav"
    result = _run(
        ["--input", str(noisy_wav), "--profile", "podcast", "--out", str(out), "--target-lufs", "-16"],
        cli_env,
    )
    assert result.returncode == 0, result.stderr
    measured = _measure_lufs(out)
    assert abs(measured - (-16.0)) <= 1.5


def test_mp4_in_mp4_out_keeps_video_codec(small_video: Path, cli_env: dict[str, str], tmp_path: Path) -> None:
    out = tmp_path / "clean.mp4"
    result = _run(["--input", str(small_video), "--profile", "clean", "--out", str(out)], cli_env)
    assert result.returncode == 0, result.stderr

    src = probe_media(str(small_video))
    dst = probe_media(str(out))
    src_v = next(s for s in src.streams if s.codec_type == "video")
    dst_v = next(s for s in dst.streams if s.codec_type == "video")
    assert dst_v.codec_name == src_v.codec_name
    assert dst_v.width == src_v.width and dst_v.height == src_v.height
    assert abs(dst.duration_seconds - src.duration_seconds) <= 0.2


def test_no_audio_stream_is_structured_error(cli_env: dict[str, str], tmp_path: Path) -> None:
    silent_video = tmp_path / "silent.mp4"
    subprocess.run(
        [
            "ffmpeg", "-hide_banner", "-nostdin", "-y",
            "-f", "lavfi", "-i", "testsrc=size=64x64:rate=10:duration=1",
            "-c:v", "libx264", "-pix_fmt", "yuv420p", "-an",
            str(silent_video),
        ],
        check=True, capture_output=True,
    )
    out = tmp_path / "out.mp4"
    result = _run(["--input", str(silent_video), "--profile", "clean", "--out", str(out)], cli_env)
    assert result.returncode == 1
    error = json.loads(result.stderr)["error"]
    assert error["code"] == "voice.no_audio"


def test_missing_input_is_structured_error(cli_env: dict[str, str], tmp_path: Path) -> None:
    out = tmp_path / "out.wav"
    result = _run(["--input", "/nonexistent/clip.wav", "--profile", "clean", "--out", str(out)], cli_env)
    assert result.returncode == 1
    error = json.loads(result.stderr)["error"]
    assert error["code"] == "probe.not_found"
