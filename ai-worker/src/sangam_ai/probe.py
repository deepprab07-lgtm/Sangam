"""ffprobe wrapper for the AI worker.

Subprocess is always invoked with an argument list (never shell=True) so media
paths can never be interpreted by a shell. Errors carry machine-readable codes
matching the engine's ImportError style ("probe.not_found", ...) so an agent
can read a failure and fix its own call.
"""

from __future__ import annotations

import json
import os
import subprocess
from dataclasses import dataclass


class ProbeError(RuntimeError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class StreamInfo:
    codec_type: str
    codec_name: str | None = None
    width: int | None = None
    height: int | None = None
    sample_rate: int | None = None
    channels: int | None = None
    duration_seconds: float | None = None


@dataclass(frozen=True)
class MediaInfo:
    path: str
    duration_seconds: float
    streams: tuple[StreamInfo, ...]

    @property
    def has_audio(self) -> bool:
        return any(s.codec_type == "audio" for s in self.streams)

    @property
    def has_video(self) -> bool:
        return any(s.codec_type == "video" for s in self.streams)


def _opt_int(value: object) -> int | None:
    try:
        return int(value)  # type: ignore[call-overload]
    except (TypeError, ValueError):
        return None


def _opt_float(value: object) -> float | None:
    try:
        return float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return None


def probe_media(path: str) -> MediaInfo:
    if not os.path.isfile(path):
        raise ProbeError("probe.not_found", f"file not found: {path}")

    cmd = [
        "ffprobe",
        "-v", "error",
        "-print_format", "json",
        "-show_format",
        "-show_streams",
        path,
    ]
    try:
        completed = subprocess.run(cmd, capture_output=True, text=True, check=False)
    except FileNotFoundError as err:
        raise ProbeError("probe.no_ffprobe", "ffprobe is not on PATH") from err
    if completed.returncode != 0:
        raise ProbeError(
            "probe.unreadable",
            f"ffprobe could not read {path}: {completed.stderr.strip()}",
        )

    try:
        probed = json.loads(completed.stdout)
    except json.JSONDecodeError as err:
        raise ProbeError("probe.invalid_json", f"ffprobe emitted unparseable JSON for {path}") from err

    raw_streams = probed.get("streams") or []
    streams = tuple(
        StreamInfo(
            codec_type=str(s.get("codec_type", "unknown")),
            codec_name=s.get("codec_name"),
            width=_opt_int(s.get("width")),
            height=_opt_int(s.get("height")),
            sample_rate=_opt_int(s.get("sample_rate")),
            channels=_opt_int(s.get("channels")),
            duration_seconds=_opt_float(s.get("duration")),
        )
        for s in raw_streams
    )
    if not streams:
        raise ProbeError("probe.no_streams", f"{path} has no decodable audio or video stream")

    duration = _opt_float((probed.get("format") or {}).get("duration"))
    if duration is None:
        stream_durations = [s.duration_seconds for s in streams if s.duration_seconds is not None]
        duration = max(stream_durations, default=0.0)

    return MediaInfo(path=path, duration_seconds=duration, streams=streams)
