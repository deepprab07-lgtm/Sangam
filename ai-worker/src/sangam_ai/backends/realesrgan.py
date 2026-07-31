"""Guarded Real-ESRGAN upscale backend for enhance.py.

Same shape as backends/rife.py: import-guarded, never touches a GPU at
import time, and enhance() always raises BackendUnavailable in this
environment (Real-ESRGAN targets an RTX 4060-class GPU per Doc 03 section 1;
CPU inference is impractically slow and out of scope for the CPU dev
baseline this worker runs on).
"""

from __future__ import annotations

from . import BackendUnavailable

INSTALL_HINT = (
    "realesrgan is not installed (Real-ESRGAN targets an RTX 4060-class GPU "
    'per Doc 03 section 1); install the optional extra: pip install '
    '"sangam-ai-worker[realesrgan]", or drop SANGAM_ENHANCE_BACKEND to use '
    "the ffmpeg-cpu lanczos+unsharp path instead."
)


def is_available() -> bool:
    try:
        import realesrgan  # noqa: F401
    except ImportError:
        return False
    return True


def enhance(input_path: str, mode: str, out_path: str) -> dict[str, object]:
    if not is_available():
        raise BackendUnavailable(INSTALL_HINT)
    raise BackendUnavailable(
        "realesrgan is installed but the Sangam GPU inference path is not "
        "wired yet (Phase 2); use the ffmpeg-cpu path for now."
    )
