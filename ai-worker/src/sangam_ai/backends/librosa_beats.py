"""Guarded librosa beat-tracking backend for beats.py.

Only used when librosa is importable in the current environment — Sangam
code never installs it itself (the CPU baseline stays dependency-free).
Import is guarded exactly like backends/faster_whisper.py: nothing here
touches librosa at module-import time, only inside beats().
"""

from __future__ import annotations


def is_available() -> bool:
    try:
        import librosa  # noqa: F401
    except ImportError:
        return False
    return True


def beats(path: str, min_bpm: float, max_bpm: float) -> tuple[float, list[float]]:
    """Return (bpm, beat_times_seconds) using librosa's beat tracker."""
    import librosa

    y, sr = librosa.load(path, sr=22050, mono=True)
    tempo, beat_frames = librosa.beat.beat_track(y=y, sr=sr, start_bpm=(min_bpm + max_bpm) / 2.0)
    bpm = max(min_bpm, min(max_bpm, float(tempo)))
    beat_times = [float(t) for t in librosa.frames_to_time(beat_frames, sr=sr)]
    return bpm, beat_times
