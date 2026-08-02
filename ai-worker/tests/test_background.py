from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

from conftest import parse_json_stream
from sangam_ai.background import mock_matte, parse_bg_color
from sangam_ai.probe import probe_media

WIDTH, HEIGHT = 240, 136  # small_video dimensions (conftest.py)


def _run(args: list[str], env: dict[str, str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-m", "sangam_ai.background", *args],
        capture_output=True,
        text=True,
        env=env,
    )


@pytest.fixture()
def mock_env(cli_env: dict[str, str]) -> dict[str, str]:
    """Force the deterministic mock matte so tests run on any machine."""
    env = dict(cli_env)
    env["SANGAM_BG_BACKEND"] = "mock"
    return env


def _first_frame_rgb(path: Path) -> bytes:
    """Decode frame 0 to raw rgb24 with ffmpeg — an independent read-back,
    never trusting the module's own numbers."""
    completed = subprocess.run(
        [
            "ffmpeg", "-hide_banner", "-nostdin", "-v", "error",
            "-i", str(path), "-frames:v", "1",
            "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
        ],
        capture_output=True, check=True,
    )
    return completed.stdout


def _pixel(frame: bytes, x: int, y: int, width: int = WIDTH) -> tuple[int, int, int]:
    i = (y * width + x) * 3
    return frame[i], frame[i + 1], frame[i + 2]


def _close(pixel: tuple[int, int, int], target: tuple[int, int, int], tol: int = 25) -> bool:
    """Channel-wise closeness with codec tolerance (yuv420p round-trip)."""
    return all(abs(p - t) <= tol for p, t in zip(pixel, target))


def _assert_common_payload(payload: dict[str, object], mode: str, out: Path) -> None:
    assert payload["mode"] == mode
    assert payload["backend"] == "mock"
    assert payload["outputPath"] == str(out)
    assert payload["wallSeconds"] > 0
    assert payload["width"] == WIDTH
    assert payload["height"] == HEIGHT
    assert abs(payload["durationSeconds"] - 2.0) <= 0.2


def test_mock_matte_is_deterministic_centered_soft_rect() -> None:
    plane = mock_matte(WIDTH, HEIGHT)
    assert len(plane) == WIDTH * HEIGHT
    assert plane == mock_matte(WIDTH, HEIGHT)  # bit-for-bit deterministic
    assert plane[0] == 0  # corner fully transparent
    assert plane[(HEIGHT // 2) * WIDTH + WIDTH // 2] == 255  # center fully opaque
    # feathered band exists: some alpha strictly between the extremes
    assert any(0 < a < 255 for a in plane)


def test_estimate_only_returns_sane_eta_without_running(
    small_video: Path, mock_env: dict[str, str], tmp_path: Path
) -> None:
    out = tmp_path / "should_not_exist.mp4"
    result = _run(
        ["--input", str(small_video), "--output", str(out), "--mode", "blur", "--estimate-only"],
        mock_env,
    )
    assert result.returncode == 0, result.stderr
    payload = parse_json_stream(result.stdout)
    assert payload["backend"] == "mock"
    assert payload["mode"] == "blur"
    # 2 s source: sane means "positive and bounded", not wall-clock accurate.
    assert 0 < payload["etaSeconds"] < 300
    assert not out.exists()
    # Backend transparency: the detail says the mock is a pipeline stand-in
    # and names the interpreter, so env mismatches are visible upstream.
    assert "pipeline test only" in payload["backendDetail"]
    assert "device" not in payload  # mock has no inference device


def test_color_mode_puts_bg_color_in_corner_subject_in_center(
    small_video: Path, mock_env: dict[str, str], tmp_path: Path
) -> None:
    out = tmp_path / "color.mp4"
    result = _run(["--input", str(small_video), "--output", str(out), "--mode", "color"], mock_env)
    assert result.returncode == 0, result.stderr
    _assert_common_payload(parse_json_stream(result.stdout), "color", out)

    info = probe_media(str(out))
    assert abs(info.duration_seconds - 2.0) <= 0.2
    video = next(s for s in info.streams if s.codec_type == "video")
    assert (video.width, video.height) == (WIDTH, HEIGHT)
    assert video.codec_name == "h264"

    frame = _first_frame_rgb(out)
    green = parse_bg_color("0x00FF00")  # the default --bg-color
    # corner is outside the mock matte -> pure background color
    assert _close(_pixel(frame, 4, 4), green), _pixel(frame, 4, 4)
    # center is inside the opaque matte -> testsrc content, not the bg card
    assert not _close(_pixel(frame, WIDTH // 2, HEIGHT // 2), green), _pixel(frame, WIDTH // 2, HEIGHT // 2)


def test_remove_mode_over_custom_bg_color_for_mp4(
    small_video: Path, mock_env: dict[str, str], tmp_path: Path
) -> None:
    out = tmp_path / "removed.mp4"
    result = _run(
        ["--input", str(small_video), "--output", str(out), "--mode", "remove", "--bg-color", "0xFF0000"],
        mock_env,
    )
    assert result.returncode == 0, result.stderr
    _assert_common_payload(parse_json_stream(result.stdout), "remove", out)

    frame = _first_frame_rgb(out)
    assert _close(_pixel(frame, 4, 4), (255, 0, 0)), _pixel(frame, 4, 4)
    assert not _close(_pixel(frame, WIDTH // 2, HEIGHT // 2), (255, 0, 0))


def test_remove_mode_writes_transparent_vp9_webm(
    small_video: Path, mock_env: dict[str, str], tmp_path: Path
) -> None:
    out = tmp_path / "removed.webm"
    result = _run(["--input", str(small_video), "--output", str(out), "--mode", "remove"], mock_env)
    assert result.returncode == 0, result.stderr
    _assert_common_payload(parse_json_stream(result.stdout), "remove", out)

    info = probe_media(str(out))
    assert abs(info.duration_seconds - 2.0) <= 0.2
    video = next(s for s in info.streams if s.codec_type == "video")
    assert (video.width, video.height) == (WIDTH, HEIGHT)
    assert video.codec_name == "vp9"
    # the webm muxer tags alpha_mode=1 only when the stream really has alpha
    probe = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0",
         "-show_entries", "stream_tags=alpha_mode", "-of", "csv=p=0", str(out)],
        capture_output=True, text=True, check=True,
    )
    assert probe.stdout.strip() == "1"


def test_blur_mode_keeps_size_and_duration(
    small_video: Path, mock_env: dict[str, str], tmp_path: Path
) -> None:
    out = tmp_path / "blurred.mp4"
    result = _run(
        ["--input", str(small_video), "--output", str(out), "--mode", "blur", "--blur", "20"],
        mock_env,
    )
    assert result.returncode == 0, result.stderr
    _assert_common_payload(parse_json_stream(result.stdout), "blur", out)

    info = probe_media(str(out))
    assert abs(info.duration_seconds - 2.0) <= 0.2
    video = next(s for s in info.streams if s.codec_type == "video")
    assert (video.width, video.height) == (WIDTH, HEIGHT)


def test_unknown_mode_is_structured_error(
    small_video: Path, mock_env: dict[str, str], tmp_path: Path
) -> None:
    out = tmp_path / "out.mp4"
    result = _run(["--input", str(small_video), "--output", str(out), "--mode", "sparkle"], mock_env)
    assert result.returncode == 1
    error = parse_json_stream(result.stderr)["error"]
    assert error["code"] == "background.unknown_mode"
    assert not out.exists()


def test_model_backend_never_silently_becomes_the_mock(
    small_video: Path, cli_env: dict[str, str], tmp_path: Path
) -> None:
    """`SANGAM_BG_BACKEND=model` must either run the model or refuse by name.

    Which half of this runs depends on the machine, and BOTH are real
    contracts. The test used to assert only the first half, under the name
    "without rembg" — a premise that is false on any machine where the GPU
    extra is installed, which is this project's own target hardware. There it
    did not skip: the model ran, exited 0, and the assertion `returncode == 1`
    failed, reporting an installed dependency as a bug.

    What must hold on every machine is the thing worth pinning: a run asked for
    the model backend never quietly produces a mock matte and calls it success.
    """
    from sangam_ai.backends import rembg_bg

    available, detail = rembg_bg.availability_detail()

    env = dict(cli_env)
    env["SANGAM_BG_BACKEND"] = "model"
    out = tmp_path / "model_out.mp4"
    result = _run(["--input", str(small_video), "--output", str(out), "--mode", "remove"], env)

    if not available:
        assert result.returncode == 1, f"rembg is unavailable ({detail}) but the run succeeded"
        error = parse_json_stream(result.stderr)["error"]
        assert error["code"] == "backend.unavailable"
        assert "pip install" in error["message"]
        assert not out.exists()
        return

    # rembg IS importable here, so the model backend is expected to do the work.
    assert result.returncode == 0, result.stderr
    payload = parse_json_stream(result.stdout)
    # "model" is what the caller ASKS for; the payload names the backend that
    # served it. The claim under test is that it is a real one — the mock is
    # required to identify itself, and reports no inference device at all.
    assert payload["backend"] != "mock", "asked for the model and silently got the mock"
    assert payload["backend"] == "rembg"
    assert "device" in payload
    assert out.exists()


def test_unknown_backend_env_is_structured_error(
    small_video: Path, cli_env: dict[str, str], tmp_path: Path
) -> None:
    env = dict(cli_env)
    env["SANGAM_BG_BACKEND"] = "sorcery"
    result = _run(
        ["--input", str(small_video), "--output", str(tmp_path / "o.mp4"), "--mode", "color"], env
    )
    assert result.returncode == 1
    assert parse_json_stream(result.stderr)["error"]["code"] == "background.unknown_backend"


def test_refuses_to_overwrite_input(small_video: Path, mock_env: dict[str, str]) -> None:
    result = _run(["--input", str(small_video), "--output", str(small_video), "--mode", "color"], mock_env)
    assert result.returncode == 1
    assert parse_json_stream(result.stderr)["error"]["code"] == "background.output_is_input"


def test_missing_input_is_structured_error(mock_env: dict[str, str], tmp_path: Path) -> None:
    result = _run(
        ["--input", "/nonexistent/clip.mp4", "--output", str(tmp_path / "o.mp4"), "--mode", "color"],
        mock_env,
    )
    assert result.returncode == 1
    assert parse_json_stream(result.stderr)["error"]["code"] == "probe.not_found"


def test_color_mode_streams_progress_lines_on_stderr(
    small_video: Path, mock_env: dict[str, str], tmp_path: Path
) -> None:
    out = tmp_path / "progress.mp4"
    result = _run(
        ["--input", str(small_video), "--output", str(out), "--mode", "color"],
        mock_env,
    )
    assert result.returncode == 0, result.stderr
    progress = [
        json.loads(line)["progress"]
        for line in result.stderr.splitlines()
        if line.strip().startswith("{") and '"progress"' in line
    ]
    # 2s @ 25fps = 50 frames → at least the frame-24 and frame-48 reports.
    assert len(progress) >= 2
    assert all(0 < p <= 1 for p in progress)
    assert progress == sorted(progress)


def test_speed_lever_eta_model() -> None:
    from sangam_ai.background import AUTO_LADDER, model_eta_seconds

    # Stride divides the matte cost; the fast model undercuts the best model.
    assert model_eta_seconds(60, "best", 2, "cuda") < model_eta_seconds(60, "best", 1, "cuda")
    assert model_eta_seconds(60, "fast", 1, "cuda") < model_eta_seconds(60, "best", 1, "cuda")
    # The ladder is ordered fastest-last so the auto fallback is the cheapest combo.
    etas = [model_eta_seconds(60, m, s, "cuda") for m, s in AUTO_LADDER]
    assert etas[-1] == min(etas)


def test_stride_runs_end_to_end_with_mock(
    small_video: Path, mock_env: dict[str, str], tmp_path: Path
) -> None:
    out = tmp_path / "stride.mp4"
    result = _run(
        ["--input", str(small_video), "--output", str(out), "--mode", "color", "--stride", "3"],
        mock_env,
    )
    assert result.returncode == 0, result.stderr
    payload = parse_json_stream(result.stdout)
    assert payload["stride"] == 3
    assert out.exists()


def test_bad_stride_and_model_are_structured_errors(
    small_video: Path, mock_env: dict[str, str], tmp_path: Path
) -> None:
    out = tmp_path / "x.mp4"
    bad_stride = _run(
        ["--input", str(small_video), "--output", str(out), "--mode", "blur", "--stride", "0"], mock_env
    )
    assert bad_stride.returncode == 1
    assert parse_json_stream(bad_stride.stderr)["error"]["code"] == "background.bad_stride"
    bad_model = _run(
        ["--input", str(small_video), "--output", str(out), "--mode", "blur", "--model", "huge"], mock_env
    )
    assert bad_model.returncode == 1
    assert parse_json_stream(bad_model.stderr)["error"]["code"] == "background.unknown_model"
