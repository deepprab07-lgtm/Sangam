//! Golden parity: the persistent Rust decoder must produce EXACTLY the bytes
//! the ffmpeg CLI path produces for the same (file, time, width) — same libav
//! underneath, same bilinear scaler, so equality is exact, not approximate.
//! This is the trust foundation for swapping the TS renderer's hot path.

use anyhow::{Context, Result};
use sangam_engine::{MediaDecoder, RationalTime};
use std::path::PathBuf;
use std::process::Command;
use std::sync::OnceLock;

fn test_media() -> &'static PathBuf {
    static MEDIA: OnceLock<PathBuf> = OnceLock::new();
    MEDIA.get_or_init(|| {
        let dir = std::env::temp_dir().join(format!("sangam-rs-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("test.mp4");
        let status = Command::new("ffmpeg")
            .args([
                "-hide_banner", "-loglevel", "error", "-y",
                "-f", "lavfi", "-i", "testsrc2=duration=10:size=640x360:rate=30",
                "-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-pix_fmt", "yuv420p",
                path.to_str().unwrap(),
            ])
            .status()
            .expect("ffmpeg on PATH");
        assert!(status.success(), "test media generation failed");
        path
    })
}

/// CLI reference: input-seek, decode one frame at `at`, bilinear scale, raw RGB24.
fn cli_frame(path: &str, at: f64, width: u32) -> Result<Vec<u8>> {
    let out = std::env::temp_dir().join(format!(
        "sangam-rs-cli-{}-{}.rgb",
        std::process::id(),
        (at * 1000.0) as i64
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
    anyhow::ensure!(status.success(), "cli decode failed");
    let data = std::fs::read(&out)?;
    std::fs::remove_file(&out).ok();
    Ok(data)
}

#[test]
fn decoded_frames_match_the_cli_byte_for_byte() -> Result<()> {
    let media = test_media();
    let mut decoder = MediaDecoder::open(media.to_str().unwrap())?;

    // On-grid, off-grid (between source frames), and late timestamps.
    for at_ms in [1000_i64, 950, 2848, 7333] {
        let rust = decoder.frame_at(
            RationalTime { num: at_ms, den: 1000 },
            320,
        )?;
        let cli = cli_frame(media.to_str().unwrap(), at_ms as f64 / 1000.0, 320)?;
        assert_eq!(rust.width, 320);
        assert_eq!(
            rust.data.len(),
            cli.len(),
            "size mismatch at {at_ms}ms: rust {}x{}, cli {} bytes",
            rust.width,
            rust.height,
            cli.len()
        );
        assert_eq!(
            rust.data, cli,
            "pixel mismatch at {at_ms}ms — parity broken"
        );
    }
    Ok(())
}

#[test]
fn persistent_decoder_beats_spawn_per_frame() -> Result<()> {
    let media = test_media();
    let n = 30u32;

    let mut decoder = MediaDecoder::open(media.to_str().unwrap())?;
    let start = std::time::Instant::now();
    for i in 0..n {
        let at_ms = (i as i64 * 8000 / n as i64).max(1);
        decoder.frame_at(RationalTime { num: at_ms, den: 1000 }, 320)?;
    }
    let persistent = start.elapsed();

    let start = std::time::Instant::now();
    for i in 0..n {
        let at_ms = (i as i64 * 8000 / n as i64).max(1);
        cli_frame(media.to_str().unwrap(), at_ms as f64 / 1000.0, 320)?;
    }
    let spawned = start.elapsed();

    let speedup = spawned.as_secs_f64() / persistent.as_secs_f64();
    println!(
        "persistent: {:.1} ms/frame · spawn-per-frame: {:.1} ms/frame · speedup {:.1}x",
        persistent.as_secs_f64() * 1000.0 / n as f64,
        spawned.as_secs_f64() * 1000.0 / n as f64,
        speedup
    );
    // The whole point of the hot path: meaningfully faster than spawning.
    assert!(
        speedup > 2.0,
        "expected >2x speedup, got {speedup:.2}x — persistent decode is not paying off"
    );
    Ok(())
}
