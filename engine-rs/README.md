# sangam-engine (Rust) — the performance release, milestone 0

The Phase 0–2 TypeScript renderer spawns one ffmpeg process per rendered
frame. This crate is the beginning of the Doc 03 Phase 2 "Rust engine hot
paths": a **persistent decoder** that opens media once and serves frames at
arbitrary times.

## What milestone 0 proves (tests/parity.rs)

1. **Golden parity** — frames decoded here match the ffmpeg CLI path
   **byte-for-byte** in RGB24 (same libav underneath, same bilinear scaler),
   including targets that fall between source frames. This is the trust
   foundation for swapping the TS renderer's hot path without changing a
   single rendered pixel.
2. **The speed win is real** — with sequential-aware decoding (continue
   forward instead of re-seeking the GOP when the next request is just
   ahead), measured in this container: **7.0 ms/frame persistent vs
   111.5 ms/frame spawn-per-frame — 15.9×**. The Doc 02 §9 target
   (get_frame < 300 ms full, < 16 ms timeline interaction) becomes
   achievable with compositing headroom to spare.

## Build & test

```sh
apt-get install -y pkg-config clang libavcodec-dev libavformat-dev libavutil-dev libswscale-dev libavfilter-dev libavdevice-dev
cd engine-rs && cargo test --release
```

`sangam-frame --input F --at 1.5 --out frame.png` decodes a single frame;
`--bench N` measures sequential decode throughput.

## Roadmap (dedicated sessions)

- Milestone 1: multi-media decoder pool + frame service over stdio/socket;
  TS renderer optionally sources decoded frames from it (feature-flagged,
  golden-frame CI comparing both paths).
- Milestone 2: compositing in Rust (wgpu) — overlay/letterbox/crop/effects
  parity against the TS filter graphs, golden SSIM gates per Doc 02 §9.
- Milestone 3: the frame server + export move behind the command API with
  the document format and MCP tool surface unchanged (the day-one rule).
