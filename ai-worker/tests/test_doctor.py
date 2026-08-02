"""sangam_ai.doctor: environment-agnostic assertions — the report must name
the interpreter, list providers, and always give at least one advice line,
whatever this machine has installed."""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

from conftest import parse_json_stream

SRC = str(Path(__file__).resolve().parent.parent / "src")


def _run(args: list[str]) -> subprocess.CompletedProcess[str]:
    # Inherit the environment and override only PYTHONPATH. Handing the child a
    # dict built from scratch replaced two things Windows needs: `SystemRoot`,
    # without which Winsock cannot initialise — so `import asyncio` dies with
    # `OSError [WinError 10106]` before the doctor prints a byte — and a PATH
    # written as `/usr/bin:/bin`, which means nothing on this platform. The
    # scrub bought no determinism either: the doctor reports on the interpreter,
    # not on PATH.
    env = dict(os.environ)
    prior = env.get("PYTHONPATH")
    env["PYTHONPATH"] = SRC + (os.pathsep + prior if prior else "")
    return subprocess.run(
        [sys.executable, "-m", "sangam_ai.doctor", *args],
        capture_output=True,
        text=True,
        env=env,
    )


def test_doctor_json_reports_interpreter_and_advice() -> None:
    result = _run(["--json"])
    assert result.returncode == 0, result.stderr
    info = parse_json_stream(result.stdout)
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


def test_a_provider_that_cannot_load_is_never_reported_as_ready() -> None:
    """The listed provider is not the usable provider.

    `get_available_providers()` describes how the wheel was BUILT. On a machine
    with onnxruntime-gpu but no CUDA runtime it still names
    CUDAExecutionProvider while every `cudart`/`cublas` load fails, and the
    doctor used to print "GPU inference ready" over the top of it — the exact
    shape of wrongness this project treats as worse than a missing feature,
    because the UI's first-run panel repeats it to the user.

    Machine-agnostic on purpose: it asserts the two halves agree, whichever way
    this particular box happens to be set up.
    """
    info = parse_json_stream(_run(["--json"]).stdout)
    failures = info["dllLoadFailures"]
    assert isinstance(failures, list)

    if failures:
        assert info["device"] == "cpu", "libraries failed to load but the device still claims GPU"
        assert not any("ready" in line for line in info["advice"]), (
            "advice claims readiness while naming libraries that would not load"
        )
        # And it must say WHICH, or the report is not actionable.
        assert any("could NOT load" in line for line in info["advice"])
    if info["device"] == "cuda":
        assert failures == []
