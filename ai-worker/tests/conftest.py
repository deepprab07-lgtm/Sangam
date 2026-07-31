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
def cli_env() -> dict[str, str]:
    """Environment for `python -m sangam_ai....` subprocesses: src on PYTHONPATH."""
    env = dict(os.environ)
    prior = env.get("PYTHONPATH")
    env["PYTHONPATH"] = str(SRC_DIR) + (os.pathsep + prior if prior else "")
    return env
