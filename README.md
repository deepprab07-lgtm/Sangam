# Sangam

**AI-native video studio** (working codename) — a professional desktop video editor
with a Premiere-style timeline and After Effects-class motion graphics, built from
day one to be operated by Claude through an embedded MCP server, with visual
self-verification of every edit.

- **[Getting started](docs/getting-started.md)** — install, first edit, troubleshooting
- Product planning documents: [`docs/product/`](docs/product/)
- Project memory for Claude sessions: [`CLAUDE.md`](CLAUDE.md)

```bash
pnpm install && pnpm -r build
pnpm -C apps/desktop dev:all      # engine host + UI, one command
```

## Status

Phases 0–2 are complete and Phase 3 (motion graphics) is under way.

**The editor** — Premiere-grammar timeline (unlimited V/A tracks, razor, ripple,
roll, slip, slide, speed ramps, adjustment layers, snapping, drag-and-drop
import), a frame-server program monitor with chunked playback, 20 transitions
with real audio crossfades, crop + rounded crop with feather, 720p scrubbing
proxies, and an export workspace with encoder/format/bitrate/fps/audio options
and a live file-size estimate.

**Color** — Lumetri-ordered sections (Input LUT via `.cube`, Basic, Creative,
Curves, Wheels, Vignette), an Ultra Key chroma keyer, and
waveform/vectorscope/histogram scopes.

**Motion (Phase 3)** — a keyframe animation core with six easings including
author-controlled bezier, a transform effect (position/scale/rotation/opacity),
text/title layers, 39 blend modes, shape masks, and a Motion workspace with
keyframe lanes and After Effects-style stopwatch properties.

**The AI suite** — Hinglish transcription with word timestamps and four caption
styles, silence detection, auto-reframe, enhancement, voice cleanup, beat
detection, viral-clip scoring, and AI background removal/blur (no green screen).
Every module has a CPU path that runs anywhere plus a GPU model backend, honest
time estimates before you commit, and a `sangam_ai.doctor` command that explains
exactly why a GPU path is or isn't active.

**Claude as a co-editor** — the UI, the in-app Claude panel and Claude Desktop
all drive one validated command API. Claude reads the timeline, applies
transactional edit batches, and *looks at rendered frames* to check its own work.

## Packages

| Package | What it is |
|---|---|
| `formats/` | The `.sangam` document: JSON Schema, rational time, validation, keyframe math |
| `engine/` | Edit ops, store with undo/snapshots, FFmpeg frame server + export |
| `engine-rs/` | Rust performance engine: persistent decoder pool + frame service |
| `mcp/` | The MCP server — see [`docs/engineering/mcp.md`](docs/engineering/mcp.md) |
| `apps/desktop/` | Electron + React app: seven workspaces, the Claude panel, the engine host |
| `ai-worker/` | Python AI modules — see [`docs/engineering/ai-jobs.md`](docs/engineering/ai-jobs.md) |

## Engineering notes

- [`mcp.md`](docs/engineering/mcp.md) — the tool surface, live vs standalone modes
- [`ai-jobs.md`](docs/engineering/ai-jobs.md) — the AI CLI contract and backends
- [`animation.md`](docs/engineering/animation.md) — the keyframe system, and exactly
  where export is more limited than preview

## Design rules that do not bend

Originals are never modified. AI output arrives as normal, editable timeline
objects — never baked. The UI and Claude share one command API; there is no
side door. Anything the renderer cannot reproduce faithfully is reported, not
silently approximated. Dependencies are licence-screened for a commercial
product (no GPL/AGPL in the shipped binary, no non-commercial models).

## Tests

```bash
pnpm -r test                                        # formats, engine, mcp, desktop
pnpm goldens                                        # golden-frame renders
cd ai-worker && PYTHONPATH=src python -m pytest -q  # AI worker
cd engine-rs && cargo test --release                # Rust engine
```

Golden frames are the net for bugs that unit tests structurally cannot catch:
a valid filter graph and a wrong picture. See [`goldens/README.md`](goldens/README.md).
