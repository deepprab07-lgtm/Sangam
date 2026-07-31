"""sangam_ai.doctor: environment-agnostic assertions — the report must name
the interpreter, list providers, and always give at least one advice line,
whatever this machine has installed."""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

SRC = str(Path(__file__).resolve().parent.parent / "src")


def _run(args: list[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-m", "sangam_ai.doctor", *args],
        capture_output=True,
        text=True,
        env={"PYTHONPATH": SRC, "PATH": "/usr/bin:/bin:/usr/local/bin"},
    )


def test_doctor_json_reports_interpreter_and_advice() -> None:
    result = _run(["--json"])
    assert result.returncode == 0, result.stderr
    info = json.loads(result.stdout)
    assert info["pythonExecutable"] == sys.executable
    assert isinstance(info["providers"], list)
    assert info["device"] in ("cuda", "cpu")
    assert len(info["advice"]) >= 1
    # Advice is actionable: either ready, or names a pip command to run.
    assert any(("pip" in line or "ready" in line) for line in info["advice"])


def test_doctor_human_output_has_the_key_lines() -> None:
    result = _run([])
    assert result.returncode == 0, result.stderr
    for prefix in ("python:", "onnxruntime:", "providers:", "device:", "rembg:", "advice:"):
        assert prefix in result.stdout
