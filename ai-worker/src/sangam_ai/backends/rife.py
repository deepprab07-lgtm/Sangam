"""Guarded RIFE (Practical-RIFE) frame-interpolation backend for enhance.py.

Frame interpolation with a real optical-flow model needs a CUDA GPU
(RTX 4060-class baseline, Doc 03 section 1) — nothing here runs on the CPU
dev machine. Import is guarded exactly like backends/faster_whisper.py: the
module never touches the network or a GPU at import time, only inside
enhance(), and enhance() always raises BackendUnavailable until the Phase 2
GPU integration lands (there is no wired inference path yet even when the
package is present).
"""

from __future__ import annotations

from . import BackendUnavailable

INSTALL_HINT = (
    "rife-ncnn-vulkan-python is not installed (RIFE targets an RTX 4060-class "
    'GPU per Doc 03 section 1); install the optional extra: pip install '
    '"sangam-ai-worker[rife]", or drop SANGAM_ENHANCE_BACKEND to use the '
    "ffmpeg-cpu minterpolate path instead."
)


def is_available() -> bool:
    try:
        import rife_ncnn_vulkan_python  # noqa: F401
    except ImportError:
        return False
    return True


def enhance(input_path: str, mode: str, out_path: str) -> dict[str, object]:
    """Always unavailable in this environment; the GPU inference path is not
    wired yet even when the package can be imported (Phase 2 work)."""
    if not is_available():
        raise BackendUnavailable(INSTALL_HINT)
    raise BackendUnavailable(
        "rife-ncnn-vulkan-python is installed but the Sangam GPU inference "
        "path is not wired yet (Phase 2); use the ffmpeg-cpu path for now."
    )
