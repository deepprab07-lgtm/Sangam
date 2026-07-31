from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

import pytest

SRC_DIR = Path(__file__).resolve().parents[1] / "src"
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))


def _ffmpeg(args: list[str]) -> None:
    subprocess.run(
        ["ffmpeg", "-hide_banner", "-nostdin", "-v", "error", *args],
        check=True,
        capture_output=True,
        text=True,
    )


@pytest.fixture(scope="session")
def sine_wav(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """5 s 440 Hz sine wav (pytest's tmp dir lives under the OS tmpdir and is cleaned up)."""
    path = tmp_path_factory.mktemp("media") / "sine5s.wav"
    _ffmpeg(
        [
            "-f", "lavfi",
            "-i", "sine=frequency=440:sample_rate=16000:duration=5",
            "-c:a", "pcm_s16le",
            str(path),
        ]
    )
    return path


@pytest.fixture(scope="session")
def gap_wav(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """2 s sine + 1 s digital silence + 2 s sine, concatenated at 16 kHz mono."""
    path = tmp_path_factory.mktemp("media") / "gap.wav"
    _ffmpeg(
        [
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=16000:duration=2",
            "-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono:d=1",
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=16000:duration=2",
            "-filter_complex", "[0:a][1:a][2:a]concat=n=3:v=0:a=1[out]",
            "-map", "[out]",
            "-c:a", "pcm_s16le",
            str(path),
        ]
    )
    return path


@pytest.fixture(scope="session")
def small_video(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """2 s 240x136 h264+aac clip — small enough that minterpolate stays fast."""
    path = tmp_path_factory.mktemp("media") / "small.mp4"
    _ffmpeg(
        [
            "-f", "lavfi", "-i", "testsrc=size=240x136:rate=25:duration=2",
            "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
            "-c:v", "libx264", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-shortest",
            str(path),
        ]
    )
    return path


@pytest.fixture(scope="session")
def wide_video(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """2 s 640x360 (16:9) h264+aac clip for reframe tests."""
    path = tmp_path_factory.mktemp("media") / "wide.mp4"
    _ffmpeg(
        [
            "-f", "lavfi", "-i", "testsrc=size=640x360:rate=25:duration=2",
            "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
            "-c:v", "libx264", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-shortest",
            str(path),
        ]
    )
    return path


@pytest.fixture(scope="session")
def noisy_wav(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """4 s 440 Hz sine + white noise — a rough stand-in for "quiet voice with
    hiss" so voice.py's denoise + loudnorm path has something to normalize."""
    path = tmp_path_factory.mktemp("media") / "noisy.wav"
    _ffmpeg(
        [
            "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
            "-f", "lavfi", "-i", "anoisesrc=duration=4:color=white:amplitude=0.05",
            "-filter_complex", "[0:a][1:a]amix=inputs=2:duration=first[out]",
            "-map", "[out]",
            "-ar", "44100",
            str(path),
        ]
    )
    return path


@pytest.fixture(scope="session")
def click_track_wav(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """6 s mono click track at exactly 120 BPM (period 0.5 s): a 20 ms 1 kHz
    tone burst every half-second, generated with ffmpeg's aevalsrc."""
    path = tmp_path_factory.mktemp("media") / "click120.wav"
    _ffmpeg(
        [
            "-f", "lavfi",
            "-i", r"aevalsrc=if(lt(mod(t\,0.5)\,0.02)\,sin(2*PI*1000*t)\,0):s=22050:d=6",
            str(path),
        ]
    )
    return path


@pytest.fixture(scope="session")
def clips_probe_wav(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """30 s sine wav used only so sangam_ai.clips has an --input to probe for
    total media duration; its content is irrelevant (clips.py scores the
    supplied words JSON, not the audio)."""
    path = tmp_path_factory.mktemp("media") / "clips_probe.wav"
    _ffmpeg(["-f", "lavfi", "-i", "sine=frequency=220:duration=30", str(path)])
    return path


@pytest.fixture(scope="session")
def cli_env() -> dict[str, str]:
    """Environment for `python -m sangam_ai....` subprocesses: src on PYTHONPATH."""
    env = dict(os.environ)
    prior = env.get("PYTHONPATH")
    env["PYTHONPATH"] = str(SRC_DIR) + (os.pathsep + prior if prior else "")
    return env
