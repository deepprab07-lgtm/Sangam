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

# rembg model name for the BiRefNet general-purpose session (BiRefNet is MIT;
# weights are downloaded on demand per Doc 02's model policy).
MODEL_NAME = "birefnet-general"

MatteFn = Callable[[bytes, int, int], bytes]


def is_available() -> bool:
    try:
        import rembg  # noqa: F401
        from PIL import Image  # noqa: F401
    except ImportError:
        return False
    return True


def create_matte_fn() -> MatteFn:
    """Return a (rgb24_frame_bytes, width, height) -> alpha_bytes callable
    backed by a shared BiRefNet session, or raise BackendUnavailable."""
    if not is_available():
        raise BackendUnavailable(INSTALL_HINT)

    from PIL import Image
    from rembg import new_session, remove

    session = new_session(MODEL_NAME)

    def matte(frame: bytes, width: int, height: int) -> bytes:
        img = Image.frombytes("RGB", (width, height), frame)
        mask = remove(img, session=session, only_mask=True)
        if mask.size != (width, height):
            mask = mask.resize((width, height))
        return mask.convert("L").tobytes()

    return matte
