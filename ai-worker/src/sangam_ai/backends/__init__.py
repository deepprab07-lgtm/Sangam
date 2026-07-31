"""ASR backend contract shared by the mock and faster-whisper implementations."""

from __future__ import annotations

from dataclasses import dataclass

from ..times import RationalTime


class BackendUnavailable(RuntimeError):
    """A requested ASR backend cannot run in this environment."""


@dataclass(frozen=True)
class Word:
    """One recognized word. Times are rational seconds — never floats — so the
    stream can be pasted into a .sangam caption track unchanged."""

    text: str
    start: RationalTime
    dur: RationalTime
