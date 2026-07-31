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

## Host / MCP integration

- Command API: `estimate_ai_job` and `run_ai_job {kind, mediaId, params}` →
  job queue → media-producing jobs auto-import their output as NEW media
  (result carries `newMediaId`); data jobs (beats/clips/silence) return JSON.
- MCP tools (standalone + live proxy): `enhance_media`, `enhance_voice`,
  `auto_reframe`, `detect_beats`, `find_viral_clips` — same job-id pattern as
  `start_export`.
- UI: the AI Tools workspace runs the same commands; results appear in the
  media bin via the normal `poll_state` refresh.
