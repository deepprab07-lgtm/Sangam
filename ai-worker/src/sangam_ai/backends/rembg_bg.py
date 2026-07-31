"""Guarded rembg/BiRefNet matting backend for background.py.

Per-frame salient-object matting with a real model (rembg, MIT, driving a
BiRefNet session — BiRefNet itself is MIT, per Doc 01 §4.6's no-green-screen
matte and the Doc 02 §7 license screen; RobustVideoMatting and Ultralytics
are GPL/AGPL and banned) needs a CUDA GPU for usable speed (RTX 4060-class
baseline, Doc 03 section 1) — nothing here runs in the CPU CI container.

Import is guarded exactly like backends/faster_whisper.py: the module never
touches the network, a model download, or a GPU at import time — only inside
create_matte_fn(). The matte function it returns produces one 8-bit alpha
plane per rgb24 frame; all compositing happens in background.py's shared
ffmpeg path, identical for this backend and the mock.
"""

from __future__ import annotations

from typing import Callable

from . import BackendUnavailable

INSTALL_HINT = (
    "rembg is not installed (background matting targets an RTX 4060-class "
    'GPU per Doc 03 section 1); install the optional extra: pip install '
    '"sangam-ai-worker[background]" or pip install "rembg[gpu]", or set '
    "SANGAM_BG_BACKEND=mock to exercise the pipeline without a model."
)

# rembg model names (weights download on demand per Doc 02's model policy):
# "best" = BiRefNet general (MIT, ~900 MB, highest edge quality, slow);
# "fast" = u2netp (Apache-2.0, ~4 MB, several times faster, softer edges).
MODEL_BY_QUALITY = {"best": "birefnet-general", "fast": "u2netp"}
MODEL_NAME = MODEL_BY_QUALITY["best"]

MatteFn = Callable[[bytes, int, int], bytes]


def availability_detail() -> tuple[bool, str]:
    """(available, human detail). The detail names the exact interpreter so a
    'pip installed into a different Python' mismatch is visible at a glance —
    the #1 real-world cause of the mock backend running unexpectedly."""
    import contextlib
    import sys

    try:
        # The model stack (rembg/onnxruntime/pooch, especially on Windows)
        # can print import-time noise to STDOUT — which is our JSON channel.
        # Route anything it prints to stderr instead.
        with contextlib.redirect_stdout(sys.stderr):
            import rembg  # noqa: F401
            from PIL import Image  # noqa: F401
    except ImportError as err:
        return False, f"rembg not importable by {sys.executable}: {err}"
    return True, f"rembg importable ({sys.executable}), device: {device()}"


def is_available() -> bool:
    return availability_detail()[0]


def device() -> str:
    """'cuda' when onnxruntime lists the CUDA provider, else 'cpu'. Cheap —
    no session/model download — so estimates can report it honestly."""
    import contextlib
    import sys

    try:
        with contextlib.redirect_stdout(sys.stderr):
            import onnxruntime  # type: ignore[import-untyped]

            # ORT 1.21+: load CUDA/cuDNN DLLs from nvidia pip wheels if
            # present (Windows especially — without this the provider can
            # exist but fail to load).
            preload = getattr(onnxruntime, "preload_dlls", None)
            if preload is not None:
                try:
                    preload()
                except Exception:  # noqa: BLE001 — diagnostic path, never fatal
                    pass
            if "CUDAExecutionProvider" in onnxruntime.get_available_providers():
                return "cuda"
    except ImportError:
        pass
    return "cpu"


def ort_packages() -> str:
    """Which onnxruntime distributions are installed — the CPU package
    shadowing onnxruntime-gpu is the #1 cause of silent CPU inference."""
    from importlib import metadata

    found = []
    for dist in ("onnxruntime", "onnxruntime-gpu", "onnxruntime-directml"):
        try:
            found.append(f"{dist}=={metadata.version(dist)}")
        except metadata.PackageNotFoundError:
            continue
    return ", ".join(found) if found else "no onnxruntime distribution found"


def cuda_hint() -> str:
    return (
        f"onnxruntime has no CUDAExecutionProvider — inference runs on CPU. Installed: {ort_packages()}. "
        "Fix: python -m pip uninstall -y onnxruntime onnxruntime-gpu && python -m pip install onnxruntime-gpu "
        "(RTX 50-series needs the LATEST onnxruntime-gpu). "
        "Full report: python -m sangam_ai.doctor"
    )


# Kept for backward reference; prefer cuda_hint() which names installed packages.
CUDA_HINT = (
    "onnxruntime has no CUDAExecutionProvider — inference will run on CPU. "
    'For GPU: pip uninstall onnxruntime && pip install onnxruntime-gpu '
    "(needs the NVIDIA driver + CUDA runtime the onnxruntime-gpu wheel targets)."
)


def create_matte_fn(model: str = "best") -> MatteFn:
    """Return a (rgb24_frame_bytes, width, height) -> alpha_bytes callable
    backed by a shared matting session, or raise BackendUnavailable.
    model: "best" (BiRefNet) or "fast" (u2netp)."""
    import contextlib
    import sys

    available, detail = availability_detail()
    if not available:
        raise BackendUnavailable(f"{INSTALL_HINT} ({detail})")

    model_name = MODEL_BY_QUALITY.get(model, MODEL_BY_QUALITY["best"])

    # Session creation may download the model (pooch/tqdm) — keep any of its
    # output off stdout, which is reserved for the JSON result.
    with contextlib.redirect_stdout(sys.stderr):
        from PIL import Image
        from rembg import new_session, remove

        # CUDA-first: onnxruntime silently falls back to CPU when the CUDA
        # provider is missing, so device() is what reports the truth upstream.
        session = new_session(model_name, providers=["CUDAExecutionProvider", "CPUExecutionProvider"])

    def matte(frame: bytes, width: int, height: int) -> bytes:
        img = Image.frombytes("RGB", (width, height), frame)
        mask = remove(img, session=session, only_mask=True)
        if mask.size != (width, height):
            mask = mask.resize((width, height))
        return mask.convert("L").tobytes()

    return matte
