//! Milestone 1: the sangam-frames stdio service — framing (JSON header line +
//! length-prefixed RGB24 payload), byte-for-byte parity of served frames,
//! error responses that keep the process serving, and the round-trip bench.

mod common;

use anyhow::{Context, Result};
use common::{cli_frame, media_a, media_b};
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
        self.round_trip(&format!(
            r#"{{"id":{id},"path":"{path}","at":{at},"width":{width}}}"#
        ))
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
    let a = media_a().to_str().unwrap();
    let b = media_b().to_str().unwrap();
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
    let b = media_b().to_str().unwrap();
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
fn round_trip_bench_100_sequential_requests() -> Result<()> {
    let a = media_a().to_str().unwrap();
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
