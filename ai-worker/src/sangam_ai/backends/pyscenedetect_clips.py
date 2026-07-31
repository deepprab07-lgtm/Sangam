"""Guarded PySceneDetect boundary-snap backend for clips.py.

Only used when scenedetect is importable in the current environment (never
installed by this package). Import is guarded exactly like
backends/faster_whisper.py — nothing here touches scenedetect at
module-import time, only inside scene_boundaries(). This is a soft
refinement, not a hard requirement: clips.py's heuristic windows are already
snapped to word boundaries; this only nudges edges onto a real cut when one
is close by.
"""

from __future__ import annotations


def is_available() -> bool:
    try:
        import scenedetect  # noqa: F401
    except ImportError:
        return False
    return True


def scene_boundaries(input_path: str) -> list[float]:
    """Scene-cut timestamps (seconds) via PySceneDetect's ContentDetector."""
    from scenedetect import SceneManager, open_video
    from scenedetect.detectors import ContentDetector

    video = open_video(input_path)
    manager = SceneManager()
    manager.add_detector(ContentDetector())
    manager.detect_scenes(video)
    return [scene[0].get_seconds() for scene in manager.get_scene_list()]


def snap_window(start: float, end: float, boundaries: list[float], tolerance: float = 1.0) -> tuple[float, float]:
    """Nudge start/end onto the nearest boundary within `tolerance` seconds."""

    def nearest(t: float) -> float:
        best, best_d = t, tolerance
        for b in boundaries:
            d = abs(b - t)
            if d < best_d:
                best, best_d = b, d
        return best

    return nearest(start), nearest(end)
