"""GPU/backend diagnostic: `python -m sangam_ai.doctor` prints exactly which
interpreter, onnxruntime distribution(s), and execution providers this
environment has, plus targeted advice — so "why is my GPU idle" is a
one-command answer instead of a support thread.

Human-readable lines on stdout by default; `--json` for the same as JSON.
Never raises: every probe failure becomes a reported line.
"""

from __future__ import annotations

import argparse
import json
import platform
import sys
from typing import Any


def collect() -> dict[str, Any]:
    from .backends import rembg_bg

    info: dict[str, Any] = {
        "pythonExecutable": sys.executable,
        "pythonVersion": platform.python_version(),
        "platform": platform.platform(),
        "ortPackages": rembg_bg.ort_packages(),
        "providers": [],
        "device": "cpu",
        "rembg": "not importable",
        "advice": [],
    }

    try:
        import onnxruntime  # type: ignore[import-untyped]

        info["ortVersion"] = onnxruntime.__version__
        preload = getattr(onnxruntime, "preload_dlls", None)
        if preload is not None:
            try:
                preload()
            except Exception as err:  # noqa: BLE001
                info["preloadDlls"] = f"failed: {err}"
        info["providers"] = list(onnxruntime.get_available_providers())
    except ImportError as err:
        info["ortVersion"] = f"not importable: {err}"

    available, detail = rembg_bg.availability_detail()
    info["rembg"] = detail if available else f"unavailable — {detail}"
    info["device"] = rembg_bg.device()

    advice: list[str] = info["advice"]
    packages = str(info["ortPackages"])
    providers = info["providers"]
    if packages == "no onnxruntime distribution found":
        pass  # the rembg advice below covers the full install
    elif "onnxruntime==" in packages and "onnxruntime-gpu==" in packages:
        advice.append(
            "BOTH the CPU and GPU onnxruntime packages are installed — the CPU one can shadow the GPU one. "
            "Run: python -m pip uninstall -y onnxruntime onnxruntime-gpu && python -m pip install onnxruntime-gpu"
        )
    elif "onnxruntime-gpu==" not in packages:
        advice.append(
            "Only the CPU onnxruntime is installed. "
            "Run: python -m pip uninstall -y onnxruntime && python -m pip install onnxruntime-gpu"
        )
    elif "CUDAExecutionProvider" not in providers:
        advice.append(
            "onnxruntime-gpu is installed but reports no CUDAExecutionProvider — usually a wheel/python-version "
            "mismatch or missing CUDA runtime DLLs. Upgrade to the latest: "
            "python -m pip install --upgrade onnxruntime-gpu (RTX 50-series needs a recent build), and check "
            "the NVIDIA driver is current."
        )
    if not available:
        advice.append('rembg missing in THIS interpreter: python -m pip install "rembg[gpu]"')
    if not advice:
        advice.append(
            "GPU inference ready (CUDAExecutionProvider present). First background job downloads the "
            "BiRefNet model (~1 GB) once."
        )
    return info


def run(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m sangam_ai.doctor")
    parser.add_argument("--json", action="store_true", help="emit JSON instead of readable lines")
    args = parser.parse_args(argv)
    info = collect()
    if args.json:
        # Compact single line: model imports can splash noise onto stdout, and
        # consumers parse the LAST valid JSON line (mcp parseJsonFromStdout).
        print(json.dumps(info))
        return 0
    print(f"python:      {info['pythonExecutable']} ({info['pythonVersion']})")
    print(f"platform:    {info['platform']}")
    print(f"onnxruntime: {info.get('ortVersion', 'n/a')} [{info['ortPackages']}]")
    print(f"providers:   {', '.join(info['providers']) or 'none'}")
    print(f"device:      {info['device']}")
    print(f"rembg:       {info['rembg']}")
    for line in info["advice"]:
        print(f"advice:      {line}")
    return 0


def main() -> int:
    return run()


if __name__ == "__main__":
    raise SystemExit(main())
