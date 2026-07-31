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
//!            rational internally, matching `ffmpeg -ss %.6f` exactly).
//! - `width`  OPTIONAL output width; downscale via swscale bilinear (the
//!            milestone-0 parity scaler), aspect preserved, capped at source
//!            width. Omitted = source width.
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
use sangam_engine::DecoderPool;
use serde::Deserialize;
use serde_json::json;
use std::io::{BufRead, BufWriter, Write};
use std::path::Path;

#[derive(Deserialize)]
struct Request {
    id: u64,
    path: String,
    at: f64,
    width: Option<u32>,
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

    for line in stdin.lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        match serde_json::from_str::<Request>(&line) {
            Ok(req) => {
                let width = req.width.unwrap_or(u32::MAX);
                match pool.frame_at_secs(Path::new(&req.path), req.at, width) {
                    Ok(frame) => {
                        writeln!(
                            out,
                            "{}",
                            json!({
                                "id": req.id,
                                "ok": true,
                                "width": frame.width,
                                "height": frame.height,
                                "bytes": frame.data.len(),
                            })
                        )?;
                        out.write_all(&frame.data)?;
                    }
                    Err(err) => writeln!(
                        out,
                        "{}",
                        json!({ "id": req.id, "ok": false, "error": format!("{err:#}") })
                    )?,
                }
            }
            Err(err) => {
                // Salvage the id when the line is valid JSON with a numeric id
                // but the wrong shape; otherwise correlate as 0.
                let id = serde_json::from_str::<serde_json::Value>(&line)
                    .ok()
                    .and_then(|v| v.get("id").and_then(serde_json::Value::as_u64))
                    .unwrap_or(0);
                writeln!(
                    out,
                    "{}",
                    json!({ "id": id, "ok": false, "error": format!("bad request: {err}") })
                )?;
            }
        }
        out.flush()?;
    }
    Ok(())
}
