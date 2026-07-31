"""Guarded local text-to-speech backend for tts.py.

Kokoro (Apache-2.0, ~82M parameters) is the pick from Doc 02 §7's licence
screen: small enough to run on the RTX 4060-class baseline — and on CPU at
roughly real time — with no commercial restriction. Chatterbox (MIT) is the
alternative if voice cloning becomes a requirement; both are permissive,
which is why neither Bark nor XTTS is here.

Import is guarded exactly like backends/rembg_bg.py and
backends/faster_whisper.py: nothing here touches the network, a model
download or a GPU at import time — only inside create_speak_fn(). The
returned function synthesizes one utterance to a mono float32 waveform at
`SAMPLE_RATE`; every container decision (encoding, muxing, timing) belongs to
tts.py so it is identical for this backend and the mock.
"""

from __future__ import annotations

from typing import Callable

from . import BackendUnavailable

SAMPLE_RATE = 24000

INSTALL_HINT = (
    "kokoro is not installed. Install the optional extra: pip install "
    '"sangam-ai-worker[tts]" or pip install kokoro soundfile, or set '
    "SANGAM_TTS_BACKEND=mock to exercise the pipeline without a model."
)

# Kokoro voice ids. The Hindi voices matter more than the count here: the
# whole product wedge is Hinglish creators, and an English-only TTS would be
# the same mistake as an English-only caption model.
VOICES = {
    "hi_female": "hf_alpha",
    "hi_male": "hm_omega",
    "en_female": "af_heart",
    "en_male": "am_michael",
}
DEFAULT_VOICE = "hi_female"

# Kokoro's lang_code is a single character; 'h' is Hindi, 'a' American English.
_LANG_BY_PREFIX = {"hi": "h", "en": "a"}

SpeakFn = Callable[[str, str, float], "list[float]"]


def availability_detail() -> tuple[bool, str]:
    """(available, human detail) — names the exact interpreter, because "pip
    installed into a different Python" is the usual reason a mock backend
    runs when the user expected a model."""
    import contextlib
    import sys

    try:
        with contextlib.redirect_stdout(sys.stderr):
            import kokoro  # noqa: F401
    except Exception as err:  # pragma: no cover - depends on the environment
        return False, f"kokoro not importable in {sys.executable}: {err}"
    return True, f"kokoro available in {sys.executable}"


def available() -> bool:
    return availability_detail()[0]


def create_speak_fn(voice: str = DEFAULT_VOICE) -> SpeakFn:
    """Load the model and return a synthesis function.

    Raises BackendUnavailable when the package is missing or the voice is
    unknown — the caller decides whether to fall back to the mock, and says
    so in its output rather than pretending a model ran.
    """
    if voice not in VOICES:
        raise BackendUnavailable(f"unknown voice {voice!r}; known: {', '.join(sorted(VOICES))}")
    ok, detail = availability_detail()
    if not ok:
        raise BackendUnavailable(f"{detail}. {INSTALL_HINT}")

    import contextlib
    import sys

    with contextlib.redirect_stdout(sys.stderr):
        from kokoro import KPipeline  # type: ignore[import-not-found]

        lang_code = _LANG_BY_PREFIX.get(voice.split("_")[0], "a")
        pipeline = KPipeline(lang_code=lang_code)

    def speak(text: str, voice_id: str, speed: float) -> list[float]:
        with contextlib.redirect_stdout(sys.stderr):
            samples: list[float] = []
            for _, _, audio in pipeline(text, voice=VOICES.get(voice_id, VOICES[DEFAULT_VOICE]), speed=speed):
                samples.extend(float(x) for x in audio)
            return samples

    return speak
