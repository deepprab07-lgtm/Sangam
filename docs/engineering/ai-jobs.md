# AI jobs — CLI contract (Phase 2)

Every AI feature is a Python CLI in `ai-worker/` with pluggable backends,
mirroring the transcribe/silence pattern: a **real CPU implementation**
(ffmpeg/librosa class, always available) plus **import-guarded model
backends** that activate on GPU machines (RTX 4060-class baseline per Doc 03
§1 — anything heavier is a cloud path). Output is media or JSON, never an
overwrite of the input (Doc 01: non-destructive always).

## Shared CLI rules

- `python -m sangam_ai.<module> --input PATH [...]` — JSON result on stdout,
  one-line `{"error":{"code","message"}}` on stderr + exit 1 on failure.
- Times in results are `{num,den}` rational seconds; durations/ETAs in plain
  float seconds are labeled `*Seconds`.
- Every result carries `backend` (which implementation actually ran) and
  media-producing results carry `outputPath` + `wallSeconds`.
- `--estimate-only` (where supported) returns `{etaSeconds, backend, mode}`
  without running — the honest-time-estimate rule from Doc 01 §4.2.

## Modules

| Module | Modes / params | CPU backend (always) | Model backend (guarded) |
|---|---|---|---|
| `sangam_ai.enhance` | `--mode smooth60\|smooth90\|denoise\|upscale2x`, `--estimate-only` | ffmpeg minterpolate (motion-compensated fps), hqdn3d denoise, lanczos 2x + unsharp | RIFE/Practical-RIFE (`SANGAM_ENHANCE_BACKEND=rife`), Real-ESRGAN — raise BackendUnavailable with install hint |
| `sangam_ai.voice` | `--profile clean\|podcast`, `--target-lufs` (default −14) | afftdn denoise + high/low-pass + two-pass loudnorm; mp4 out remuxes video untouched | Resemble-Enhance / DeepFilterNet |
| `sangam_ai.beats` | `--min-bpm/--max-bpm` | PCM energy-flux onset picker (deterministic) | librosa beat tracker when importable |
| `sangam_ai.reframe` | `--target 9x16\|1x1\|4x5`, `--strategy auto\|center` | centered crop path + scale (static v0) | MediaPipe face-tracked crop path when importable (`strategy: "face"` in result) |
| `sangam_ai.clips` | `--words words.json --count N --min-dur --max-dur` | deterministic heuristic scoring over the transcript (hook words, gap analysis, line boundaries, 15–45 s shaping); result candidates `[{start, dur, score, reason, title}]` | PySceneDetect boundary snap when importable; LLM re-ranking happens in the client (Claude IS the scorer per Doc 02 §7) |
| `sangam_ai.background` | `--mode remove\|blur\|color`, `--bg-color 0xRRGGBB`, `--blur SIGMA`, `--estimate-only` | deterministic mock matte (centered soft rectangle) through the real ffmpeg compositing path — plumbing/CI only, see caveat below | rembg (MIT) + BiRefNet (MIT) per-frame matte (`SANGAM_BG_BACKEND=model`) — raises BackendUnavailable with install hint off-GPU |
| `sangam_ai.fillers` | `--words words.json`, `--aggressive`, `--gap`, `--no-stutters`, `--extra`, `--keep` | Hinglish-first vocabulary match over a TRANSCRIPT (no audio read); result `fillers [{index,text,reason,start,dur}]` + merged `ranges` | none needed — this is lexical, not a model |
| `sangam_ai.tts` | `--text\|--text-file`, `--out`, `--voice`, `--speed`, `--backend`, `--estimate-only` | word-shaped tone bursts (`speech: false`), for timing/plumbing only | Kokoro (Apache-2.0) — `SANGAM_TTS_BACKEND=kokoro` fails loudly rather than substituting tones |

### background

`python -m sangam_ai.background --input clip.mp4 --output out.mp4 --mode …` —
AI background removal with **no green screen** (Doc 01 §4.6's AI-matte half;
the parametric Ultra Key lives in the engine). Both backends emit one 8-bit
alpha plane per frame and share the same ffmpeg compositing path (rgb24
frames piped out, matte piped back in as gray rawvideo, `alphamerge` +
`overlay`/`gblur`). Modes:

- `remove` — transparent WebM (libvpx-vp9, `yuva420p`) when `--output` ends
  in `.webm`; otherwise the matted subject composited over `--bg-color`.
- `blur` — background gaussian-blurred by `--blur` sigma, subject sharp.
- `color` — subject over a solid `--bg-color` card (default `0x00FF00`).

Results and estimates carry `backendDetail` (why this backend was chosen,
naming the exact interpreter) and, for the model backend, `device`
(`cuda` | `cpu`; the session is created CUDA-first). **`python -m
sangam_ai.doctor`** prints a one-shot environment report — interpreter,
onnxruntime distribution(s), providers, any library that failed to load, rembg
state — with targeted pip advice (e.g. the CPU `onnxruntime` package shadowing
`onnxruntime-gpu`, the top real-world cause of silent CPU inference).

**`device` is not read off the provider list**, and the distinction cost a day.
`get_available_providers()` reports how the WHEEL WAS BUILT, so it names
`CUDAExecutionProvider` on a machine that cannot load a single CUDA library —
which is how the doctor came to print "GPU inference ready" above four
`Failed to load cudart64_13.dll` lines, and how the UI's first-run panel came to
tell a user their models ran on the GPU while every one of them ran on the CPU.
`rembg_bg.device()` now requires both halves: the provider listed AND
`dll_load_failures()` empty. That second function exists because
`preload_dlls()` — the only thing that knows — returns `None`, raises nothing,
and reports purely by PRINTING, so the call has to be made with stdout captured
or the evidence is thrown away. Capturing it also keeps that noise off the JSON
channel, which is what `--json` shares with every other module here.

Speed levers (per-frame matting is expensive — ~12x realtime on CUDA for
BiRefNet): `--model best|fast` (BiRefNet quality vs u2netp speed, both
permissive licenses), `--stride N` (matte every Nth frame, reuse between —
2-3 is near-invisible on stable shots), and `--auto-budget SECONDS` (walk the
quality ladder best/1 → best/2 → best/3 → fast/2 → fast/3 and take the first
combo whose ETA fits; the result reports the resolved `model` and `stride`).
Decode is prefetched on a thread so ffmpeg overlaps inference. Long jobs
stream `{"progress": 0..1}` lines on stderr for the job queue.

**Honest mock caveat:** the always-available backend is a deterministic
centered soft-rectangle matte (central 60% opaque, feathered edge). It is a
non-ML stand-in that exists only to exercise the pipeline in tests/CI and on
GPU-less machines — it is labeled `"backend": "mock"` in the result and must
never be presented to a user as a real segmentation. The real matte is the
guarded rembg/BiRefNet backend (both MIT — RobustVideoMatting (GPL) and
Ultralytics (AGPL) are banned by the license screen) and runs on the user's
RTX 4060-class machine.

## `sangam_ai.fillers` — filler words and stutters

Reads a transcript (the word list `transcribe` emits), not audio, so it
returns instantly on a two-hour podcast. Emits per-word hits with a `reason`
(`filler` or `stutter`) plus merged cut `ranges` in the same rational shape
as `silence`, so both apply through one timeline path.

The vocabulary is Hinglish-first — an English-only filler list is useless on
the audio this product exists to cut — and matched on a normalized form, so
`Matlab,`, `matlab…` and `MATLAB` are one word.

Three deliberate behaviours:

- Words that are markers *and* content (`matlab`, `toh`, `kya`, `na`,
  `right`, `chalo`, `dekho`) are only cut when the speaker pauses around
  them. `--aggressive` drops that check; `--gap` sets the threshold.
- A stutter cuts the FIRST of the repeated pair — the second continues into
  the sentence, so cutting it joins mid-thought.
- Adjacent cuts merge into one range: three fillers in a row is one cut, not
  three joins for the renderer to click through.

`--extra` and `--keep` take comma-separated words, for a creator whose verbal
tic is not on the list (or whose catchphrase is).

## `sangam_ai.tts` — local voiceover

Synthesizes a script to a mono 24 kHz WAV and reports `durationSeconds` plus
a rational `dur`, so the caller places the clip without re-probing the file.

Backends: `kokoro` (Apache-2.0, ~82M params — fits the RTX 4060 baseline and
runs near real time on CPU, and speaks Hindi, which is why it beat the
English-only options; Bark and XTTS are excluded by the licence screen) and
`mock`. Voices: `hi_female` (default), `hi_male`, `en_female`, `en_male`.

**Honest mock caveat, same rule as everywhere else:** the mock emits
word-shaped tone bursts — realistic in *timing* so word-placement bugs show
up in the audio strip, and never presented as speech. `speech` is `false` in
the result, an `auto` run that falls back explains itself in `note`, and
`--backend kokoro` fails loudly with the pip command rather than quietly
substituting tones.

Long scripts are synthesized chunk by chunk (sentence ends, capped at 40
words) and stream `{"progress": 0..1}` on stderr, so a four-minute CPU run
shows a moving bar. Chunks are stitched with the same gap the mock already
leaves between words, so chunking leaves the mock's output bit-identical
(test-enforced). `--estimate-only` answers "which backend would run, how long
would it take, and would it be speech at all" without loading a model.

## Host / MCP integration

- Command API: `estimate_ai_job` and `run_ai_job {kind, mediaId, params}` →
  job queue → media-producing jobs (enhance / voice / reframe / background /
  **tts**) auto-import their output as NEW media (result carries
  `newMediaId`); data jobs (beats / clips / silence / **fillers**) return
  JSON. `estimate_ai_job` supports `enhance`, `background` and `tts`.
- Two kinds break the "operates on a media item" shape, and the shared runner
  (`mcp/src/ai-jobs.ts`) names both:
  - `SOURCELESS_KINDS = {tts}` — **mediaId is optional on the wire** and
    ignored: a voiceover is synthesized from `params.text` (or
    `params.textFile`). An empty script is rejected by `preflightAiJob` at the
    CALL, not as a job that fails a second later. Output is a mono 24 kHz WAV
    (`cache/ai/<jobId>-tts.wav`), auto-imported as `audio` media.
  - `TRANSCRIPT_KINDS = {clips, fillers}` — pass `params.words`, or the job
    transcribes first by calling `runTranscribe()` **directly**. It must never
    call `session.transcribe()`: that enqueues onto the same serial queue the
    job is already running on and deadlocks. The result carries
    `autoTranscribed` so a caller knows whose transcript was used.
- MCP tools (standalone + live proxy): `enhance_media`, `enhance_voice`,
  `auto_reframe`, `remove_background`, `detect_beats`, `find_viral_clips`,
  **`tts_voiceover`** (the Doc 02 §6.1 name) and **`find_filler_words`** —
  same job-id pattern as `start_export`. `tts_voiceover` also takes
  `estimateOnly: true`, and adds an explicit `warning` when the answer is the
  mock, so a client that reads only the text still learns it is not speech.
- Neither new tool edits the timeline. `tts_voiceover` puts a WAV in the bin;
  placing it is an ordinary `apply_edits add_clip` on an audio track (the AI
  Tools workspace offers a "Place at the playhead" button that does exactly
  that, adding the track first when there is none — ids are minted at apply
  time, so that is two batches). `find_filler_words` returns hits and cuts
  nothing.
- Applying filler cuts: `apps/desktop/src/ui/hooks/fillerOps.ts`
  `planCutRemoval()` is a pure helper that reuses `planSilenceRemoval` for the
  source→timeline mapping and compiles it into **ONE transactional
  apply_edits batch** — `trim_clip` (the original clip becomes its first kept
  segment, keeping its id, effects, crop and speed), `add_clip` per later
  segment at its final rippled position, `move_clip` for what follows,
  `delete_clip` when a whole clip is filler. No op names an id minted in the
  same batch, and every position is final, so nothing overlaps mid-batch.
  Two limits are reported, never hidden: a speed-ramped clip needing more
  than one surviving segment is SKIPPED (`add_clip` cannot set speed), and
  effects stay on the first kept segment because the later ones are new
  clips. (Silence removal keeps its split-per-round-trip path, which copies
  effects onto every segment; fillers cannot afford N round trips or N undo
  entries for a hundred small cuts.)
- UI: the AI Tools workspace runs the same commands; results appear in the
  media bin via the normal `poll_state` refresh. The Fillers module lists
  every hit with its reason and lets the user drop individual ones before
  applying — a creator will not accept a blind pass over their own speech.
