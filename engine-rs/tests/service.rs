//! Milestone 1: the sangam-frames stdio service — framing (JSON header line +
//! length-prefixed RGB24 payload), byte-for-byte parity of served frames,
//! error responses that keep the process serving, and the round-trip bench.
//!
//! Milestone 2 adds `compose` requests to the same protocol: the tests at the
//! bottom hold that they share the framing, that a composed frame over the
//! wire is byte-identical to composing in-process, and that a bad compose
//! request fails like any other request without killing the loop.

mod common;

use anyhow::{Context, Result};
use common::{cli_frame, media_a, media_b, media_c};
use sangam_engine::compose::{compose_from_pool, ComposeSpec, Crop};
use sangam_engine::{CpuCompositor, DecoderPool};
use serde_json::Value;
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

struct Service {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}

impl Service {
    fn spawn(extra_args: &[&str]) -> Result<Self> {
        let mut child = Command::new(env!("CARGO_BIN_EXE_sangam-frames"))
            .args(extra_args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .context("spawn sangam-frames")?;
        let stdin = child.stdin.take().unwrap();
        let stdout = BufReader::new(child.stdout.take().unwrap());
        Ok(Self { child, stdin, stdout })
    }

    /// Send one raw request line and read one response: the parsed JSON
    /// header plus the payload bytes (empty on ok:false).
    fn round_trip(&mut self, line: &str) -> Result<(Value, Vec<u8>)> {
        writeln!(self.stdin, "{line}")?;
        self.stdin.flush()?;
        let mut header = String::new();
        self.stdout.read_line(&mut header).context("read header")?;
        anyhow::ensure!(!header.is_empty(), "service closed stdout");
        let header: Value = serde_json::from_str(header.trim())
            .with_context(|| format!("bad header line: {header:?}"))?;
        let mut payload = Vec::new();
        if header["ok"] == Value::Bool(true) {
            let n = header["bytes"].as_u64().context("bytes field")? as usize;
            payload.resize(n, 0);
            self.stdout.read_exact(&mut payload).context("read payload")?;
        }
        Ok((header, payload))
    }

    fn request(&mut self, id: u64, path: &str, at: f64, width: u32) -> Result<(Value, Vec<u8>)> {
        // Serialized, not interpolated. The line is JSON, and a caller that
        // hands this a raw `C:\Users\...` would otherwise produce a string
        // containing `\U` — not a valid escape, so the service rejects the
        // whole request and every later assertion misreports a fixture problem
        // as a renderer one. The raw-line tests keep using `round_trip`.
        self.round_trip(
            &serde_json::json!({ "id": id, "path": path, "at": at, "width": width }).to_string(),
        )
    }

    /// Close stdin and assert clean exit.
    fn shutdown(mut self) -> Result<()> {
        drop(self.stdin);
        let status = self.child.wait()?;
        anyhow::ensure!(status.success(), "service exited with {status}");
        Ok(())
    }
}

#[test]
fn serves_framed_responses_with_cli_parity() -> Result<()> {
    let a = &common::json_path(media_a());
    let b = &common::json_path(media_b());
    let mut svc = Service::spawn(&[])?;

    // Three requests: two media, one repeat (the repeat reuses A's decoder).
    let cases = [(1u64, a, 1.0, 320u32, 180u32), (2, b, 0.5, 160, 120), (3, a, 2.0, 320, 180)];
    for (id, path, at, width, want_h) in cases {
        let (header, payload) = svc.request(id, path, at, width)?;
        assert_eq!(header["id"].as_u64(), Some(id));
        assert_eq!(header["ok"], Value::Bool(true), "header: {header}");
        assert_eq!(header["width"].as_u64(), Some(width as u64));
        assert_eq!(header["height"].as_u64(), Some(want_h as u64));
        assert_eq!(
            header["bytes"].as_u64(),
            Some((width * want_h * 3) as u64),
            "bytes must be width*height*3"
        );
        let cli = cli_frame(path, at, width)?;
        assert_eq!(payload, cli, "payload parity broken for id {id}");
    }

    // Errors respond without payload and do NOT kill the loop.
    let (header, payload) = svc.request(4, "/no/such/file.mp4", 1.0, 320)?;
    assert_eq!(header["id"].as_u64(), Some(4));
    assert_eq!(header["ok"], Value::Bool(false));
    assert!(header["error"].as_str().is_some_and(|e| !e.is_empty()));
    assert!(payload.is_empty());

    // Malformed line → ok:false with salvaged id (or 0), still serving.
    let (header, _) = svc.round_trip(r#"{"id":5,"nope":true}"#)?;
    assert_eq!(header["id"].as_u64(), Some(5));
    assert_eq!(header["ok"], Value::Bool(false));
    let (header, _) = svc.round_trip("this is not json")?;
    assert_eq!(header["id"].as_u64(), Some(0));
    assert_eq!(header["ok"], Value::Bool(false));

    // Still byte-exact after the error burst.
    let (header, payload) = svc.request(6, a, 1.0, 320)?;
    assert_eq!(header["ok"], Value::Bool(true));
    assert_eq!(payload, cli_frame(a, 1.0, 320)?);

    svc.shutdown()
}

#[test]
fn omitted_width_serves_source_resolution() -> Result<()> {
    let b = &common::json_path(media_b());
    let mut svc = Service::spawn(&[])?;
    let (header, payload) =
        svc.round_trip(&format!(r#"{{"id":9,"path":"{b}","at":0.5}}"#))?;
    assert_eq!(header["ok"], Value::Bool(true));
    assert_eq!(header["width"].as_u64(), Some(320), "source width");
    assert_eq!(header["height"].as_u64(), Some(240), "source height");
    assert_eq!(payload, cli_frame(b, 0.5, 320)?);
    svc.shutdown()
}

#[test]
fn serves_compose_requests_over_the_same_framing() -> Result<()> {
    let a = common::json_path(media_a());
    let c = common::json_path(media_c());
    let mut svc = Service::spawn(&[])?;

    // Two layers, rect crop + rounded corners + feather on the top one, at a
    // size that is neither source's size (so fit/letterbox geometry is live).
    let line = format!(
        r#"{{"id":11,"compose":{{"width":480,"height":270,"layers":[
           {{"path":"{a}","at":1.0}},
           {{"path":"{c}","at":0.5,"crop":{{"left":0.125,"top":0.125,"right":0.125,"bottom":0.125,"radius":40,"feather":4}}}}
        ]}}}}"#
    )
    .replace('\n', "");
    let (header, payload) = svc.round_trip(&line)?;
    assert_eq!(header["id"].as_u64(), Some(11));
    assert_eq!(header["ok"], serde_json::Value::Bool(true), "{header}");
    assert_eq!(header["width"].as_u64(), Some(480));
    assert_eq!(header["height"].as_u64(), Some(270));
    assert_eq!(header["bytes"].as_u64(), Some(480 * 270 * 3));
    assert_eq!(payload.len(), 480 * 270 * 3);

    // Composing the same request in-process must produce the SAME BYTES:
    // the service is a transport, never a second implementation.
    let spec: ComposeSpec = serde_json::from_str(
        &serde_json::from_str::<serde_json::Value>(&line)?["compose"].to_string(),
    )?;
    let direct = compose_from_pool(&DecoderPool::default(), &spec, &CpuCompositor)?;
    assert_eq!(payload, direct.data, "wire bytes must equal in-process bytes");
    // Sanity: it is a real picture, not a black frame.
    assert!(direct.data.iter().any(|&b| b > 16));
    let _ = Crop::default(); // the wire type is the engine type, not a copy

    // A layer that cannot be decoded fails the whole compose, with the id.
    let (header, payload) = svc.round_trip(
        r#"{"id":12,"compose":{"width":64,"height":64,"layers":[{"path":"/no/such.mp4","at":0}]}}"#,
    )?;
    assert_eq!(header["id"].as_u64(), Some(12));
    assert_eq!(header["ok"], serde_json::Value::Bool(false));
    assert!(payload.is_empty());

    // An unknown blend mode is an error, never a silent "normal".
    let (header, _) = svc.round_trip(&format!(
        r#"{{"id":13,"compose":{{"width":64,"height":64,"layers":[{{"path":"{a}","at":1.0,"blend":"telepathy"}}]}}}}"#
    ))?;
    assert_eq!(header["id"].as_u64(), Some(13));
    assert_eq!(header["ok"], serde_json::Value::Bool(false));
    assert!(header["error"]
        .as_str()
        .is_some_and(|e| e.contains("telepathy")));

    // Empty layer list, and a malformed compose body, both stay in-protocol.
    let (header, _) =
        svc.round_trip(r#"{"id":14,"compose":{"width":64,"height":64,"layers":[]}}"#)?;
    assert_eq!(header["ok"], serde_json::Value::Bool(false));
    assert_eq!(header["id"].as_u64(), Some(14));
    let (header, _) = svc.round_trip(r#"{"id":15,"compose":{"width":64}}"#)?;
    assert_eq!(header["ok"], serde_json::Value::Bool(false));
    assert_eq!(header["id"].as_u64(), Some(15));

    // Plain frame requests still work, unchanged, after all of that.
    let (header, payload) = svc.request(16, &a, 1.0, 320)?;
    assert_eq!(header["ok"], serde_json::Value::Bool(true));
    assert_eq!(payload, cli_frame(&a, 1.0, 320)?);

    svc.shutdown()
}

#[test]
fn compose_of_one_full_frame_layer_equals_the_decoded_frame() -> Result<()> {
    // The degenerate composition (one layer, output = source size, no crop)
    // must be a pass-through of the decoded frame — same bytes the milestone-1
    // frame request serves, which is itself CLI-parity-checked above.
    let b = common::json_path(media_b());
    let mut svc = Service::spawn(&[])?;
    let (header, composed) = svc.round_trip(&format!(
        r#"{{"id":21,"compose":{{"width":320,"height":240,"layers":[{{"path":"{b}","at":0.5}}]}}}}"#
    ))?;
    assert_eq!(header["ok"], serde_json::Value::Bool(true), "{header}");
    assert_eq!(composed, cli_frame(&b, 0.5, 320)?, "pass-through parity");
    svc.shutdown()
}

#[test]
fn capabilities_reports_what_this_build_renders() -> Result<()> {
    // The handshake that stops a newer client from being answered `ok:true`
    // with a picture missing the effects it asked for: an older service would
    // IGNORE an unknown `effects` field, and nothing in the response would
    // say so. A client asks once, then routes anything unlisted to ffmpeg.
    let mut svc = Service::spawn(&[])?;
    let (header, payload) = svc.round_trip(r#"{"id":31,"capabilities":true}"#)?;
    assert_eq!(header["id"].as_u64(), Some(31));
    assert_eq!(header["ok"], Value::Bool(true), "{header}");
    assert_eq!(header["bytes"].as_u64(), Some(0), "success framing, no payload");
    assert!(payload.is_empty());

    let caps = &header["capabilities"];
    assert_eq!(caps["protocol"].as_u64(), Some(2));
    let effects: Vec<&str> = caps["effects"]
        .as_array()
        .context("effects list")?
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(effects.contains(&"color.basic"), "{caps}");
    assert!(effects.contains(&"color.lut"), "{caps}");
    // What is NOT there matters as much: these are the fall-back-to-ffmpeg
    // cases, and a build that quietly started claiming them would be a bug.
    assert!(!effects.contains(&"key.ultra"), "{caps}");
    assert!(!effects.contains(&"text.basic"), "{caps}");
    assert_eq!(caps["cropReveal"], Value::Bool(false), "still zoom-crop only");
    let blends: Vec<&str> = caps["blendModes"]
        .as_array()
        .context("blend list")?
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert_eq!(blends.len(), 10, "the milestone-2 table, unchanged");
    assert!(blends.contains(&"multiply") && !blends.contains(&"soft_light"));
    assert_eq!(
        caps["stillFormats"].as_array().map(Vec::len),
        Some(1),
        "PNG only, for the alpha reason in src/resources.rs"
    );

    // The loop keeps serving after a capabilities request.
    let a = &common::json_path(media_a());
    let (header, payload) = svc.request(32, a, 1.0, 320)?;
    assert_eq!(header["ok"], Value::Bool(true));
    assert_eq!(payload, cli_frame(a, 1.0, 320)?);
    svc.shutdown()
}

#[test]
fn compose_with_effects_and_stills_rides_the_same_protocol() -> Result<()> {
    let a = common::json_path(media_a());
    let mut svc = Service::spawn(&[])?;

    // A still PNG written here, so the whole non-video path is exercised over
    // the wire and not just in-process.
    let dir = std::env::temp_dir().join(format!("sangam-rs-svc-{}", std::process::id()));
    std::fs::create_dir_all(&dir)?;
    let badge = dir.join("badge.png");
    {
        let mut rgba = Vec::new();
        for _ in 0..40 * 20 {
            rgba.extend_from_slice(&[0xE5, 0x48, 0x4D, 255]);
        }
        let mut enc = png::Encoder::new(std::fs::File::create(&badge)?, 40, 20);
        enc.set_color(png::ColorType::Rgba);
        enc.set_depth(png::BitDepth::Eight);
        enc.write_header()?.write_image_data(&rgba)?;
    }

    let line = format!(
        r#"{{"id":41,"compose":{{"width":320,"height":180,"layers":[
           {{"path":"{a}","at":1.0,"effects":[{{"type":"color.basic","params":{{"saturation":-100,"contrast":25}}}}]}},
           {{"path":"{}","kind":"still","fit":"none","transform":{{"x":40,"y":-20}}}}
        ]}}}}"#,
        common::json_path(&badge)
    )
    .replace('\n', "");
    let (header, payload) = svc.round_trip(&line)?;
    assert_eq!(header["ok"], Value::Bool(true), "{header}");
    assert_eq!(payload.len(), 320 * 180 * 3);

    // Same bytes in-process: the service is a transport, never a second
    // implementation (the milestone-2 invariant, now with effects + stills).
    let spec: ComposeSpec = serde_json::from_str(
        &serde_json::from_str::<serde_json::Value>(&line)?["compose"].to_string(),
    )?;
    let direct = compose_from_pool(&DecoderPool::default(), &spec, &CpuCompositor)?;
    assert_eq!(payload, direct.data);

    // The refusals, over the wire, each naming what it could not do.
    for (id, layer, needle) in [
        (
            42u64,
            format!(r#"{{"path":"{a}","at":1.0,"effects":[{{"type":"color.curves","params":{{}}}}]}}"#),
            "color.curves",
        ),
        (
            43,
            format!(r#"{{"path":"{a}","at":1.0,"effects":[{{"type":"color.basic","params":{{"gamma":2}}}}]}}"#),
            "gamma",
        ),
        (
            44,
            format!(r#"{{"path":"{a}","at":1.0,"kind":"raw"}}"#),
            "raw",
        ),
        (
            45,
            format!(r#"{{"path":"{a}","at":1.0,"fit":"cover"}}"#),
            "cover",
        ),
    ] {
        let (header, payload) = svc.round_trip(&format!(
            r#"{{"id":{id},"compose":{{"width":64,"height":64,"layers":[{layer}]}}}}"#
        ))?;
        assert_eq!(header["id"].as_u64(), Some(id));
        assert_eq!(header["ok"], Value::Bool(false), "{header}");
        assert!(
            header["error"].as_str().is_some_and(|e| e.contains(needle)),
            "error must name {needle}: {header}"
        );
        assert!(payload.is_empty());
    }

    // …and the loop is still healthy.
    let (header, _) = svc.round_trip(&format!(
        r#"{{"id":46,"compose":{{"width":64,"height":36,"layers":[{{"path":"{a}","at":1.0}}]}}}}"#
    ))?;
    assert_eq!(header["ok"], Value::Bool(true));
    svc.shutdown()
}

#[test]
fn round_trip_bench_100_sequential_requests() -> Result<()> {
    let a = &common::json_path(media_a());
    let mut svc = Service::spawn(&[])?;
    let n = 100u32;

    // Warm the decoder open outside the measurement (one-time cost).
    svc.request(0, a, 0.001, 320)?;

    let start = std::time::Instant::now();
    for i in 0..n {
        let at = (i as f64 * 8.0 / n as f64).max(0.001);
        let (header, payload) = svc.request(100 + i as u64, a, at, 320)?;
        assert_eq!(header["ok"], Value::Bool(true));
        assert_eq!(payload.len(), 320 * 180 * 3);
    }
    let elapsed = start.elapsed();
    let per_frame = elapsed.as_secs_f64() * 1000.0 / n as f64;
    println!(
        "stdio service round-trip: {per_frame:.1} ms/frame over {n} sequential requests \
         (includes JSON framing + pipe transfer of 168.75 KiB/frame)"
    );
    // Protocol overhead must not eat the persistent-decode win: stay far
    // below the ~110 ms/frame spawn-per-frame baseline.
    assert!(
        per_frame < 60.0,
        "stdio round-trip too slow: {per_frame:.1} ms/frame"
    );
    svc.shutdown()
}
