"""Sangam AI worker sidecar (Phase 0 scope): transcription and silence analysis.

Runtime is stdlib-only; faster-whisper is the optional "asr" extra so CI and
the deterministic mock path never depend on model machinery.
"""

__version__ = "0.0.1"
