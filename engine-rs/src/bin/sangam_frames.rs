//! sangam-frames: the milestone-1 frame service. One long-lived process the
//! TS renderer spawns once and streams frames from (milestone 3 wires it in).
//!
//!   sangam-frames [--capacity N]     # N = max open decoders, default 8
//!
//! # Protocol (newline-delimited JSON + length-prefixed binary), v1
//!
//! Requests arrive on stdin, one JSON object per line:
//!
//!   {"id":1,"path":"/abs/media.mp4","at":1.5,"width":640}\n
//!
//! - `id`     u64, echoed back verbatim; the client's correlation key.
//! - `path`   media file path (canonicalized server-side for pool keying).
//! - `at`     time in float seconds (converted to microsecond-precision
//!   rational internally, matching `ffmpeg -ss %.6f` exactly).
//! - `width`  OPTIONAL output width; downscale via swscale bilinear (the
//!   milestone-0 parity scaler), aspect preserved, capped at source width.
//!   Omitted = source width.
//!
//! # Compose requests (milestone 2)
//!
//! A line carrying a `compose` object composites a stack of layers instead of
//! serving one decoded frame — same response framing, so a client tells them
//! apart only by what it asked for:
//!
//!   {"id":2,"compose":{"width":640,"height":360,"layers":[
//!      {"path":"/abs/bg.mp4","at":1.0},
//!      {"path":"/abs/top.mp4","at":0.5,
//!       "crop":{"left":0.1,"top":0.1,"right":0.1,"bottom":0.1,
//!               "radius":60,"feather":6},
//!       "transform":{"x":0,"y":0,"scale":100,"rotation":0,"opacity":100},
//!       "blend":"multiply"}]}}\n
//!
//! Layers are BOTTOM-UP; `crop`, `transform` and `blend` are optional; unknown
//! fields are ignored (forward compatibility). Output is always exactly
//! `width`x`height` (no aspect adjustment — the caller owns the frame size).
//! Evaluation order and the blend table live in engine-rs/README.md and
//! src/compose.rs.
//!
//! # Effects, stills and capabilities (milestone 3)
//!
//! A layer may carry an ordered `effects` array and may name a still RGBA PNG
//! instead of a video:
//!
//!   {"id":3,"compose":{"width":640,"height":360,"layers":[
//!      {"path":"/abs/bg.mp4","at":1.0,
//!       "effects":[{"type":"color.basic","params":{"temperature":40}}]},
//!      {"path":"/abs/shape.png","kind":"still","fit":"none",
//!       "transform":{"x":120,"y":-40,"opacity":80}}]}}\n
//!
//! An effect type — or a parameter — this build does not render is an ERROR,
//! never a silent skip; the client falls back to ffmpeg and gets a right
//! picture slowly instead of a wrong one quickly. Because an older service
//! would IGNORE an `effects` array it has never heard of (and answer ok:true
//! with an ungraded frame), a client must ask what this build understands
//! before it sends anything new:
//!
//!   {"id":4,"capabilities":true}\n
//!   {"id":4,"ok":true,"bytes":0,"capabilities":{…}}\n
//!
//! The response uses the ordinary success framing with `bytes:0`, so a client
//! that already handles the header/payload alternation needs no new state.
//!
//! Each request gets exactly one response on stdout. Success is a JSON header
//! line followed IMMEDIATELY by exactly `bytes` bytes of raw video data:
//!
//!   {"id":1,"ok":true,"width":640,"height":360,"bytes":691200}\n
//!   <691200 bytes of tightly packed RGB24, row-major, no stride padding;
//!    bytes == width * height * 3>
//!
//! Failure is a JSON line with NO payload bytes, and the server keeps
//! serving subsequent requests:
//!
//!   {"id":1,"ok":false,"error":"..."}\n
//!
//! An unparseable request line gets an ok:false response with the line's
//! `id` if one could be salvaged, else 0. Responses are written in request
//! order (requests are processed one at a time — the pool itself is
//! thread-safe, but this binary is a sequential loop by design; the output
//! stream is flushed after every response). The process exits 0 on stdin EOF.

use anyhow::{anyhow, Result};
use sangam_engine::compose::{compose_from_pool, ComposeSpec};
use sangam_engine::{CpuCompositor, DecoderPool, RgbFrame};
use serde::Deserialize;
use serde_json::json;
use std::io::{BufRead, BufWriter, Write};
use std::path::Path;

#[derive(Deserialize)]
struct FrameRequest {
    id: u64,
    path: String,
    at: f64,
    width: Option<u32>,
}

#[derive(Deserialize)]
struct ComposeRequest {
    id: u64,
    compose: ComposeSpec,
}

fn arg(name: &str) -> Option<String> {
    let args: Vec<String> = std::env::args().collect();
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1))
        .cloned()
}

fn main() -> Result<()> {
    let capacity: usize = arg("--capacity")
        .map(|c| c.parse())
        .transpose()
        .map_err(|e| anyhow!("bad --capacity: {e}"))?
        .unwrap_or(sangam_engine::pool::DEFAULT_CAPACITY);
    let pool = DecoderPool::new(capacity);

    let stdin = std::io::stdin().lock();
    let mut out = BufWriter::new(std::io::stdout().lock());

    let compositor = CpuCompositor;

    for line in stdin.lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        // Dispatch on the request shape rather than an untagged enum, so a
        // malformed line still reports WHICH shape failed and why.
        let value = serde_json::from_str::<serde_json::Value>(&line);
        let has_compose = value
            .as_ref()
            .is_ok_and(|v| v.get("compose").is_some_and(|c| !c.is_null()));
        let has_capabilities = value
            .as_ref()
            .is_ok_and(|v| v.get("capabilities").is_some_and(|c| !c.is_null()));
        let salvaged_id = value
            .as_ref()
            .ok()
            .and_then(|v| v.get("id").and_then(serde_json::Value::as_u64))
            .unwrap_or(0);

        if has_capabilities {
            writeln!(
                out,
                "{}",
                json!({
                    "id": salvaged_id,
                    "ok": true,
                    "bytes": 0,
                    "capabilities": sangam_engine::capabilities(),
                })
            )?;
            out.flush()?;
            continue;
        }

        let served: std::result::Result<(u64, RgbFrame), (u64, String)> = if has_compose {
            match serde_json::from_str::<ComposeRequest>(&line) {
                Ok(req) => compose_from_pool(&pool, &req.compose, &compositor)
                    .map(|frame| (req.id, frame))
                    .map_err(|err| (req.id, format!("{err:#}"))),
                Err(err) => Err((salvaged_id, format!("bad compose request: {err}"))),
            }
        } else {
            match serde_json::from_str::<FrameRequest>(&line) {
                Ok(req) => pool
                    .frame_at_secs(Path::new(&req.path), req.at, req.width.unwrap_or(u32::MAX))
                    .map(|frame| (req.id, frame))
                    .map_err(|err| (req.id, format!("{err:#}"))),
                Err(err) => Err((salvaged_id, format!("bad request: {err}"))),
            }
        };

        match served {
            Ok((id, frame)) => {
                writeln!(
                    out,
                    "{}",
                    json!({
                        "id": id,
                        "ok": true,
                        "width": frame.width,
                        "height": frame.height,
                        "bytes": frame.data.len(),
                    })
                )?;
                out.write_all(&frame.data)?;
            }
            Err((id, error)) => writeln!(out, "{}", json!({ "id": id, "ok": false, "error": error }))?,
        }
        out.flush()?;
    }
    Ok(())
}
