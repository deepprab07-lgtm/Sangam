# sangam-ai-worker

Python sidecar for Sangam's AI jobs: word-timestamped transcription for the
Hinglish caption engine, silence detection for the silence-removal feature,
and the Phase 2 AI suite CLIs (enhance, voice cleanup, beat detection,
auto-reframe, viral-clip candidates) — see
`docs/engineering/ai-jobs.md` for the full contract. Stdlib-only at runtime;
ffmpeg/ffprobe must be on PATH. The engine talks to it over plain CLI + JSON
— same contract the Rust engine will keep when it takes over process
management.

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

### `python -m sangam_ai.enhance`

| Flag | Values | Default | Notes |
|---|---|---|---|
| `--input PATH` | media file | required | must have a video stream |
| `--mode` | `smooth60`\|`smooth90`\|`denoise`\|`upscale2x` | required | see filter chains below |
| `--out PATH` | output media path | required | ignored (not written) with `--estimate-only` |
| `--estimate-only` | flag | off | reports `{etaSeconds, backend, mode}` without invoking ffmpeg |

CPU backend `ffmpeg-cpu` (always available): `smooth60`/`smooth90` re-encode
with `minterpolate=fps=60|90:mi_mode=mci:mc_mode=aobmc:vsbmc=1` (motion-
compensated frame interpolation, libx264 crf 18 preset medium, audio
copied); `denoise` uses `hqdn3d=3:3:6:6`; `upscale2x` uses
`scale=iw*2:ih*2:flags=lanczos,unsharp=5:5:0.6`. `SANGAM_ENHANCE_BACKEND=rife`
(smooth modes) or `=realesrgan` (upscale) select the guarded GPU model
backends (`sangam_ai.backends.rife` / `.realesrgan`) — import-guarded like
`backends/faster_whisper.py`, and currently always raise
`backend.unavailable` with a `pip install` hint since neither GPU inference
path is wired yet (Phase 2, RTX 4060-class baseline). Result:
`{mode, backend, outputPath, durationSeconds, wallSeconds}`.

### `python -m sangam_ai.voice`

| Flag | Values | Default | Notes |
|---|---|---|---|
| `--input PATH` | media file | required | must have an audio stream |
| `--profile` | `clean`\|`podcast` | required | `podcast` adds a speech-band filter + gentle compressor |
| `--out PATH` | output media path | required | `.mp4`/`.mov` with a video stream re-mux audio only (`-c:v copy`) |
| `--target-lufs FLOAT` | integrated loudness target | `-14.0` | |

CPU backend `ffmpeg-cpu`: `afftdn=nr=12` denoise (`clean`), plus
`highpass=f=80,lowpass=f=12000` + a gentle `acompressor` (`podcast`), then
two-pass EBU R128 `loudnorm` (measure, then apply with `measured_*` values
in linear mode) to `--target-lufs`. Result:
`{profile, backend:"ffmpeg-cpu", outputPath, inputLufs, outputLufs, wallSeconds}`.

### `python -m sangam_ai.beats`

| Flag | Values | Default | Notes |
|---|---|---|---|
| `--input PATH` | media file | required | must have an audio stream |
| `--min-bpm` / `--max-bpm` | float | `60` / `200` | valid tempo range |
| `--out PATH` | file path | stdout | write the JSON here instead |

CPU backend `energy-flux` (always available, deterministic): decodes mono
PCM at 22050 Hz via an ffmpeg pipe, frames it (~46 ms / ~11.6 ms hop),
computes a positive energy-flux onset curve, adaptive-threshold peak-picks
onsets, estimates one global BPM from the octave-folded inter-onset-interval
histogram, and snaps a fixed-period beat grid anchored on the strongest
onset. `librosa`'s beat tracker is used instead when importable (never
installed by this package). Result: `{bpm, backend, beats: [{num,den}...], count}`.

### `python -m sangam_ai.reframe`

| Flag | Values | Default | Notes |
|---|---|---|---|
| `--input PATH` | media file | required | must have a video stream |
| `--target` | `9x16`\|`1x1`\|`4x5` | required | outputs `1080x1920` / `1080x1080` / `1080x1350` |
| `--out PATH` | output media path | required | |
| `--strategy` | `auto`\|`center` | `auto` | `auto` tries a MediaPipe face-tracked crop, else falls back to center |

CPU backend `ffmpeg-cpu` (always available, the v0-required path): a
centered crop to the target aspect ratio then a scale, libx264 crf 18, audio
copied. `--strategy auto` additionally tries `sangam_ai.backends.mediapipe_reframe`
when `mediapipe` is importable (never installed by this package); on any
fallback (`mediapipe` missing, or no face found) the result reports
`strategyUsed: "center"` plus a `note` — this is a soft fallback, not an
error. Result: `{target, strategyUsed, backend, outputPath, width, height, wallSeconds}`.

### `python -m sangam_ai.clips`

| Flag | Values | Default | Notes |
|---|---|---|---|
| `--input PATH` | source media file | required | probed only for total duration |
| `--words PATH` | `sangam_ai.transcribe` output JSON | required | |
| `--count N` | int | required | max candidates returned |
| `--min-dur` / `--max-dur` | seconds | `15` / `45` | candidate window length bounds |
| `--out PATH` | file path | stdout | write the JSON here instead |

CPU backend `heuristic` (always available, deterministic): segments the
transcript at line boundaries and gaps > 1.2 s, grows segments into windows
within `[--min-dur, --max-dur]`, and scores each window 0..1 from four
explainable features — hook-word strength in the first 5 words (Hinglish +
English question words / hook lexicon), word density, an internal
"dead-air" gap penalty, and distance from the media's intro/outro edges —
then greedily de-duplicates overlapping windows and returns the top
`--count` by score. `PySceneDetect` nudges window edges onto a real cut when
importable (never installed by this package); LLM re-ranking is a
client-side concern (Claude is the scorer), not part of this worker. Result:
`{backend, candidates: [{start, dur, score, reason, title}...]}`.

## Backend matrix

| Backend | When | Model / engine | Notes |
|---|---|---|---|
| `mock` | CI, offline dev, agent-loop tests | none | Deterministic per (duration, seed): fixed 15-word Hinglish cycle, ~0.32 s per word, evenly spread over ~90% of the clip. Never touches the audio samples. |
| `faster_whisper` | Real Hinglish transcription on a GPU machine (RTX 4060-class baseline) | `SANGAM_ASR_MODEL`, default `Oriserve/Whisper-Hindi2Hinglish-Apex` (Apache-2.0, ~5 GB VRAM) | Optional extra: `pip install "sangam-ai-worker[asr]"`. Word timestamps + Silero VAD on. **CTranslate2 caveat** (Phase-0 verification item): faster-whisper loads CT2-format models; the Oriserve repo ships transformers weights and may need a `ct2-transformers-converter` pass first — point `SANGAM_ASR_MODEL` at the converted directory. |
| cloud (later) | No/weak GPU, opt-in | Sarvam Saarika (₹30/hr) / ElevenLabs Scribe | Not implemented yet; will follow the same CLI/JSON contract. |
| `ffmpeg-cpu` | `enhance`/`voice`/`reframe`, always | plain ffmpeg filters (see each module's table above) | The always-available CPU path; every other backend below is a guarded add-on, never a requirement. |
| `energy-flux` | `beats`, always | none (pure-Python onset picker) | Deterministic; see `sangam_ai.beats` above. |
| `heuristic` | `clips`, always | none | Deterministic; see `sangam_ai.clips` above. |
| `rife` / `realesrgan` | `enhance` GPU path, opt-in via `SANGAM_ENHANCE_BACKEND` | RIFE / Real-ESRGAN (RTX 4060-class baseline) | Optional extras `pip install "sangam-ai-worker[rife]"` / `[realesrgan]`; not wired to real inference yet (Phase 2) — currently always raises `backend.unavailable`. |
| `librosa` | `beats`, automatic when importable | librosa's beat tracker | Never installed by this package. |
| `mediapipe` | `reframe --strategy auto`, automatic when importable | MediaPipe face detection | Never installed by this package; soft-falls-back to `center`, not an error. |
| PySceneDetect | `clips` boundary snap, automatic when importable | `ContentDetector` | Never installed by this package; only nudges window edges onto a nearby cut. |

## Development

```sh
cd ai-worker
pip install pytest          # or: pip install -e ".[dev]"
PYTHONPATH=src python3 -m pytest tests -q
```

Tests generate their fixtures (sine wav, wav with an inserted 1 s silence,
small lavfi-generated video clips, a synthetic 120 BPM click track) with
ffmpeg `lavfi` under the OS tmpdir and never download model weights; every
guarded backend (`faster_whisper`, `rife`, `realesrgan`, `librosa`,
`mediapipe`, PySceneDetect) is only exercised as far as its import guard.
