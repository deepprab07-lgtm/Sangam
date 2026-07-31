//! Shared test harness (milestone-0 parity.rs style): deterministic synthetic
//! media generated once per process, and the ffmpeg-CLI reference decode that
//! parity is measured against byte-for-byte.

#![allow(dead_code)] // each test crate uses a subset

use anyhow::{Context, Result};
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;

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
