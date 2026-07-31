# sangam-ai-worker

Python sidecar for Sangam's AI jobs (Phase 0 scope): word-timestamped
transcription for the Hinglish caption engine, and silence detection for the
silence-removal feature. Stdlib-only at runtime; ffmpeg/ffprobe must be on
PATH. The engine talks to it over plain CLI + JSON — same contract the Rust
engine will keep when it takes over process management.

Format rules follow the `.sangam` document model: all times in payloads are
exact rationals `{num, den}` in seconds (never float seconds), normalized via
gcd, at a 1/1000 timebase by default. `sangam_ai.times.from_seconds` mirrors
`formats/src/time.ts` `fromSeconds` bit-for-bit (including JS `Math.round`
half-up semantics).

## CLI contract

Both commands share one convention:

- **success** — JSON document on stdout (or `--out PATH`), exit code `0`;
- **failure** — one-line JSON error object on **stderr**, exit code `1`:
  `{"error": {"code": "probe.not_found", "message": "file not found: ..."}}`.
  Codes are stable machine strings (`probe.*`, `backend.unavailable`,
  `silence.*`, `output.unwritable`) so an agent can read the failure and fix
  its own call. Argparse usage errors exit `2` as usual.

### `python -m sangam_ai.transcribe`

| Flag | Values | Default | Notes |
|---|---|---|---|
| `--input PATH` | media file | required | probed with ffprobe first |
| `--backend` | `auto` \| `mock` \| `faster_whisper` | `auto` | `auto` = `faster_whisper` if importable, else `mock`; the resolved choice is printed to stderr (`sangam-ai: auto backend resolved to ...`) |
| `--lang` | `hinglish` \| `hi` \| `en` | `hinglish` | mock validates but ignores it |
| `--seed INT` | any int | none | mock only: rotates the fixed word cycle |
| `--format` | `json` | `json` | only JSON for now |
| `--out PATH` | file path | stdout | write the JSON here instead |

Output shape:

```json
{
  "backend": "mock",
  "lang": "hinglish",
  "durationSeconds": 5.0,
  "words": [
    { "text": "kya", "start": { "num": 1, "den": 4 }, "dur": { "num": 8, "den": 25 }, "line": 0 }
  ]
}
```

`words[*]` maps 1:1 onto the engine's `add_caption_track` items
(`text`, `start`, `dur`, `line`). Line grouping (`sangam_ai.lines`) breaks a
caption line when it would exceed **4 words**, a **3.5 s span** (first word
start to last word end), or bridge an inter-word gap **> 0.8 s**; line indexes
start at 0 and increment by 1.

### `python -m sangam_ai.silence`

| Flag | Default | Notes |
|---|---|---|
| `--input PATH` | required | must have an audio stream |
| `--threshold-db` | `-35` | silencedetect `noise` threshold in dBFS |
| `--min-duration` | `0.45` | minimum silence length in seconds |
| `--out PATH` | stdout | write the JSON here instead |

Runs ffmpeg `silencedetect` (list-args subprocess, never a shell string) and
emits:

```json
{
  "input": "clip.wav",
  "thresholdDb": -35.0,
  "minDurationSeconds": 0.45,
  "durationSeconds": 5.0,
  "silences": [
    { "start": { "num": 2, "den": 1 }, "dur": { "num": 1, "den": 1 } }
  ]
}
```

A silence still open at end of stream is closed at the media duration.

## Backend matrix

| Backend | When | Model / engine | Notes |
|---|---|---|---|
| `mock` | CI, offline dev, agent-loop tests | none | Deterministic per (duration, seed): fixed 15-word Hinglish cycle, ~0.32 s per word, evenly spread over ~90% of the clip. Never touches the audio samples. |
| `faster_whisper` | Real Hinglish transcription on a GPU machine (RTX 4060-class baseline) | `SANGAM_ASR_MODEL`, default `Oriserve/Whisper-Hindi2Hinglish-Apex` (Apache-2.0, ~5 GB VRAM) | Optional extra: `pip install "sangam-ai-worker[asr]"`. Word timestamps + Silero VAD on. **CTranslate2 caveat** (Phase-0 verification item): faster-whisper loads CT2-format models; the Oriserve repo ships transformers weights and may need a `ct2-transformers-converter` pass first — point `SANGAM_ASR_MODEL` at the converted directory. |
| cloud (later) | No/weak GPU, opt-in | Sarvam Saarika (₹30/hr) / ElevenLabs Scribe | Not implemented yet; will follow the same CLI/JSON contract. |

## Development

```sh
cd ai-worker
pip install pytest          # or: pip install -e ".[dev]"
PYTHONPATH=src python3 -m pytest tests -q
```

Tests generate their fixtures (sine wav, wav with an inserted 1 s silence)
with ffmpeg `lavfi` under the OS tmpdir and never download model weights; the
faster-whisper backend is only exercised as far as its import guard.
