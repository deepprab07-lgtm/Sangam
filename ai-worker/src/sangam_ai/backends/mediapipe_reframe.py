"""Guarded MediaPipe face-tracked crop backend for reframe.py.

Only used when `--strategy auto` and mediapipe is importable in the current
environment (never installed by this package). Import is guarded exactly
like backends/faster_whisper.py — nothing here touches mediapipe at
module-import time, only inside face_crop_rect(). Unlike the enhance.py
model backends this is a soft fallback, not a hard failure: reframe.py falls
back to the centered crop (`strategyUsed: "center"`) whenever this returns
None, whether because mediapipe is absent or no face was found.
"""

from __future__ import annotations

import subprocess
import tempfile
from pathlib import Path


def is_available() -> bool:
    try:
        import mediapipe  # noqa: F401
    except ImportError:
        return False
    return True


def face_crop_rect(
    input_path: str, width: int, height: int, crop_w: int, crop_h: int, duration_seconds: float
) -> tuple[int, int, int, int] | None:
    """Return (crop_w, crop_h, x, y) recentred on the average detected face
    position, or None to fall back to a centered crop (no mediapipe, or no
    face found in the sampled frames)."""
    try:
        import mediapipe as mp
    except ImportError:
        return None

    centers: list[tuple[float, float]] = []
    with tempfile.TemporaryDirectory() as tmp:
        frame_paths = _sample_frames(input_path, tmp, duration_seconds)
        detector = mp.solutions.face_detection.FaceDetection(min_detection_confidence=0.5)
        try:
            import cv2  # noqa: PLC0415 — only needed on this guarded path
        except ImportError:
            return None
        for frame_path in frame_paths:
            image = cv2.imread(frame_path)
            if image is None:
                continue
            rgb = cv2.cvtColor(image, cv2.COLOR_BGR2RGB)
            result = detector.process(rgb)
            if not result.detections:
                continue
            box = result.detections[0].location_data.relative_bounding_box
            centers.append((box.xmin + box.width / 2.0, box.ymin + box.height / 2.0))

    if not centers:
        return None

    cx = sum(c[0] for c in centers) / len(centers) * width
    cy = sum(c[1] for c in centers) / len(centers) * height

    x = int(round(cx - crop_w / 2.0))
    y = int(round(cy - crop_h / 2.0))
    x = max(0, min(width - crop_w, x))
    y = max(0, min(height - crop_h, y))
    x -= x % 2
    y -= y % 2
    return crop_w, crop_h, x, y


def _sample_frames(input_path: str, tmp_dir: str, duration_seconds: float, count: int = 5) -> list[str]:
    paths = []
    for i in range(count):
        t = duration_seconds * (i + 1) / (count + 1)
        out = str(Path(tmp_dir) / f"frame_{i}.png")
        subprocess.run(
            [
                "ffmpeg", "-hide_banner", "-nostdin", "-v", "error",
                "-ss", f"{t:.3f}", "-i", input_path,
                "-frames:v", "1", out,
            ],
            check=False,
            capture_output=True,
        )
        if Path(out).is_file():
            paths.append(out)
    return paths
