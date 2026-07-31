"""Real ASR backend on faster-whisper (optional extra "asr").

Model comes from the SANGAM_ASR_MODEL env var, defaulting to
Oriserve/Whisper-Hindi2Hinglish-Apex (Apache-2.0, ~5 GB VRAM on
faster-whisper — Doc 01 section 4.1, the Hinglish wedge model).

CTranslate2 caveat (flagged for Phase-0 verification in CLAUDE.md):
faster-whisper loads CTranslate2-format models, while the Oriserve repo ships
transformers-format weights — the model may need a ct2-transformers-converter
pass (or a pre-converted mirror) before this backend can load it. Point
SANGAM_ASR_MODEL at the converted directory in that case.

Nothing here touches the network at import time; weights are only
fetched/loaded inside transcribe(). Tests must never call it.
"""

from __future__ import annotations

import os

from ..times import from_seconds
from . import BackendUnavailable, Word

DEFAULT_MODEL = "Oriserve/Whisper-Hindi2Hinglish-Apex"

INSTALL_HINT = (
    "faster-whisper is not installed; install the optional extra: "
    'pip install "sangam-ai-worker[asr]"'
)


def is_available() -> bool:
    try:
        import faster_whisper  # noqa: F401
    except ImportError:
        return False
    return True


def transcribe(path: str, lang: str = "hinglish") -> list[Word]:
    try:
        from faster_whisper import WhisperModel
    except ImportError as err:
        raise BackendUnavailable(INSTALL_HINT) from err

    model_name = os.environ.get("SANGAM_ASR_MODEL", DEFAULT_MODEL)
    # "hinglish" is Hindi audio — the Apex model itself emits romanized
    # Hinglish text (English words stay English), so the ASR language is "hi".
    language = "en" if lang == "en" else "hi"

    model = WhisperModel(model_name, device="auto", compute_type="default")
    segments, _info = model.transcribe(
        path,
        language=language,
        word_timestamps=True,
        vad_filter=True,
    )

    words: list[Word] = []
    for segment in segments:
        for w in segment.words or []:
            words.append(
                Word(
                    text=w.word.strip(),
                    start=from_seconds(w.start),
                    dur=from_seconds(max(0.0, w.end - w.start)),
                )
            )
    return words
