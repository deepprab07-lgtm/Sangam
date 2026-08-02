//! Shared test harness (milestone-0 parity.rs style): deterministic synthetic
//! media generated once per process, and the ffmpeg-CLI reference decode that
//! parity is measured against byte-for-byte.

#![allow(dead_code)] // each test crate uses a subset

use anyhow::{Context, Result};
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;

/// Spell a path so it can be embedded directly in a JSON string literal.
///
/// The service protocol is JSON, and several tests build a request line by
/// interpolation rather than with a serializer. That is fine until the path is
/// `C:\Users\...`, because inside a JSON string `\U` is not an escape sequence
/// — the line is malformed, the service answers `bad request`, and every
/// assertion downstream reads as a broken renderer instead of a broken fixture.
///
/// Forward slashes are the fix rather than doubling the backslashes, because
/// the result has to satisfy three consumers at once and this form satisfies
/// all of them: JSON (no escapes needed), the Windows file APIs the service
/// opens it with, and the ffmpeg CLI the parity references shell out to.
pub fn json_path(path: &std::path::Path) -> String {
    path.to_str()
        .expect("test path is valid UTF-8")
        .replace('\\', "/")
}

/// Spell a filesystem path so it survives ffmpeg's FILTER-DESCRIPTION parser.
///
/// A filtergraph is not a shell: inside it `\` is an escape character and `:`
/// separates one option from the next. A Windows path is made of both, so
/// interpolating one raw produces `lut3d=file='C:\Users\...\x.cube'` — which
/// ffmpeg reads as an option named `C`, then a run of escapes, and rejects with
/// `No option name near '\Users\...'`. Quoting does not save it; the escape
/// pass runs first.
///
/// Two substitutions make it unambiguous, and neither costs anything on Unix
/// (no backslashes, no drive letter, so both are no-ops there):
///   - `\` → `/`, which Windows ffmpeg accepts in paths;
///   - `:` → `\:`, so the drive letter cannot look like an option separator.
///
/// Same family as the `\,` / `\\,` trap in the TypeScript renderer that CLAUDE.md
/// records: a filter string is its own little language, and paths need escaping
/// on the way in.
pub fn filter_path(path: &std::path::Path) -> String {
    path.to_str()
        .expect("test path is valid UTF-8")
        .replace('\\', "/")
        .replace(':', "\\:")
}

fn make_media(cell: &'static OnceLock<PathBuf>, name: &str, lavfi: &str) -> &'static PathBuf {
    cell.get_or_init(|| {
        let dir = std::env::temp_dir().join(format!("sangam-rs-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(name);
        let status = Command::new("ffmpeg")
            .args([
                "-hide_banner", "-loglevel", "error", "-y",
                "-f", "lavfi", "-i", lavfi,
                "-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-pix_fmt", "yuv420p",
                path.to_str().unwrap(),
            ])
            .status()
            .expect("ffmpeg on PATH");
        assert!(status.success(), "test media generation failed: {name}");
        path
    })
}

/// 640x360 @ 30fps, 10s — the milestone-0 medium.
pub fn media_a() -> &'static PathBuf {
    static M: OnceLock<PathBuf> = OnceLock::new();
    make_media(&M, "a.mp4", "testsrc2=duration=10:size=640x360:rate=30")
}

/// 320x240 @ 25fps, 8s — different pattern, size, and frame grid, so bytes
/// from the wrong medium can never pass parity by accident.
pub fn media_b() -> &'static PathBuf {
    static M: OnceLock<PathBuf> = OnceLock::new();
    make_media(&M, "b.mp4", "testsrc=duration=8:size=320x240:rate=25")
}

/// 256x144 @ 24fps, 4s — third medium for eviction tests.
pub fn media_c() -> &'static PathBuf {
    static M: OnceLock<PathBuf> = OnceLock::new();
    make_media(&M, "c.mp4", "smptebars=duration=4:size=256x144:rate=24")
}

/// CLI reference: input-seek, decode one frame at `at`, bilinear scale to
/// `width`, raw tightly packed RGB24 — exactly what the pool must reproduce.
pub fn cli_frame(path: &str, at: f64, width: u32) -> Result<Vec<u8>> {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let out = std::env::temp_dir().join(format!(
        "sangam-rs-cli-{}-{}.rgb",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    let status = Command::new("ffmpeg")
        .args([
            "-hide_banner", "-loglevel", "error", "-y",
            "-ss", &format!("{at:.6}"),
            "-i", path,
            "-frames:v", "1",
            "-vf", &format!("scale={width}:-1:flags=bilinear"),
            "-f", "rawvideo", "-pix_fmt", "rgb24",
            out.to_str().unwrap(),
        ])
        .status()
        .context("run ffmpeg")?;
    anyhow::ensure!(status.success(), "cli decode failed for {path} at {at}");
    let data = std::fs::read(&out)?;
    std::fs::remove_file(&out).ok();
    Ok(data)
}
