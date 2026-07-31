# sangam-engine (Rust) — the performance release, milestones 0–1

The Phase 0–2 TypeScript renderer spawns one ffmpeg process per rendered
frame. This crate is the Doc 03 Phase 2 "Rust engine hot paths": persistent
decoders that open media once and serve frames at arbitrary times, pooled
across media, exposed as a long-lived frame service.

## What exists now

- **Milestone 0 — `MediaDecoder`** (src/lib.rs): one persistent decoder per
  media file — keyframe seek + roll, a sequential fast path (continue forward
  within 3 s instead of re-seeking the GOP), and an exact-repeat cache (two
  clients asking for the same timestamp get the same frame; without the cache
  the sequential path served the *next* frame — a real off-by-one the
  milestone-1 concurrency parity test caught).
- **Milestone 1 — `DecoderPool`** (src/pool.rs): up to N decoders (default 8)
  keyed by canonical media path, opened on miss, LRU-evicted beyond capacity.
  Two-level locking: a map mutex held only for lookup/insert/evict, plus a
  per-entry mutex that serializes same-media requests while different media
  decode fully in parallel; LRU order is a deterministic request-arrival tick,
  and eviction of an entry mid-decode is safe (the in-flight decode finishes
  on its own `Arc`). Failed opens/decodes drop the entry so the next request
  reopens cleanly.
- **Milestone 1 — `sangam-frames`** (src/bin/sangam_frames.rs): the stdio
  frame service the TS renderer will spawn once and stream frames from
  (wired in at milestone 3).

## Parity + measured numbers (this container, `cargo test --release`)

Frames decoded here match the ffmpeg CLI path (`ffmpeg -ss T -i F …
scale=W:-1:flags=bilinear`) **byte-for-byte** in RGB24 — same libav
underneath, same bilinear scaler — including off-grid timestamps, two media
interleaved through the pool, four threads hammering two media concurrently,
and frames returned over the stdio protocol.

| Path | ms/frame | vs spawn-per-frame |
|---|---|---|
| spawn-per-frame (ffmpeg CLI, the Phase 0 TS path) | 108–112 | 1× |
| `MediaDecoder`, 30-frame scrub (milestone 0 bench) | 5.7 | 19.7× |
| `DecoderPool`, sequential 100-frame scrub | 1.9 | 56× |
| `sangam-frames` stdio round-trip, 100 sequential requests (JSON framing + pipe transfer of a 320×180 RGB24 frame) | 2.8 | ~39× |

Doc 02 §9 (get_frame < 300 ms full, < 16 ms timeline interaction) is met with
compositing headroom to spare, protocol overhead included.

## `sangam-frames` stdio protocol, v1

```
sangam-frames [--capacity N]   # N = max open decoders, default 8
```

Newline-delimited JSON requests on stdin, one object per line:

```
{"id":1,"path":"/abs/media.mp4","at":1.5,"width":640}\n
```

- `id` — u64, echoed back verbatim (the client's correlation key).
- `path` — media file path, canonicalized server-side for pool keying.
- `at` — time in float seconds (converted internally to microsecond-precision
  rational, matching `ffmpeg -ss %.6f` exactly).
- `width` — *optional* output width: swscale bilinear downscale (the
  milestone-0 parity scaler), aspect preserved, capped at source width;
  omitted = source width.

Each request gets exactly one response on stdout, in request order. Success
is a JSON header line followed **immediately** by exactly `bytes` bytes of
raw binary payload:

```
{"id":1,"ok":true,"width":640,"height":360,"bytes":691200}\n
<691200 bytes: tightly packed RGB24, row-major, no stride padding;
 bytes == width * height * 3>
```

Failure is a JSON line with **no** payload bytes, and the server keeps
serving:

```
{"id":1,"ok":false,"error":"..."}\n
```

An unparseable line gets `ok:false` with the line's `id` if salvageable, else
`0`. Output is flushed after every response; the process exits 0 on stdin
EOF. Requests are processed one at a time by design (the pool itself is
thread-safe) — one long-lived process serves many sequential requests
cheaply, which is exactly how the TS renderer will drive it.

## Build & test

```sh
apt-get install -y pkg-config clang libavcodec-dev libavformat-dev libavutil-dev libswscale-dev libavfilter-dev libavdevice-dev
cd engine-rs && cargo test --release   # release: debug decode is too slow for the parity tests
```

Tests: `tests/parity.rs` (milestone 0 golden parity + bench),
`tests/pool.rs` (interleaved two-media parity, deterministic LRU eviction,
4-thread concurrency parity, 100-frame scrub bench), `tests/service.rs`
(spawned-binary framing + parity + error recovery, omitted-width default,
round-trip bench). Shared harness in `tests/common/mod.rs`.

`sangam-frame --input F --at 1.5 --out frame.png` decodes a single frame;
`--bench N` measures sequential decode throughput.

## Roadmap (dedicated sessions)

- Milestone 2: compositing in Rust (wgpu) — overlay/letterbox/crop/effects
  parity against the TS filter graphs, golden SSIM gates per Doc 02 §9.
- Milestone 3: the TS renderer spawns `sangam-frames` once and sources
  decoded frames from it (feature-flagged, golden-frame CI comparing both
  paths); then the frame server + export move behind the command API with
  the document format and MCP tool surface unchanged (the day-one rule).
