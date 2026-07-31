//! sangam-frame: decode one frame (or benchmark many) from a media file.
//!
//!   sangam-frame --input F --at SECONDS [--width W] [--out out.png|out.rgb]
//!   sangam-frame --input F --bench N        # decode N spread frames, print ms/frame
//!
//! `.rgb` output writes tightly packed RGB24 (for byte-parity tests);
//! `.png` writes a PNG via the `png` crate.

use anyhow::{anyhow, Context, Result};
use sangam_engine::{MediaDecoder, RationalTime};
use std::fs::File;
use std::io::BufWriter;
use std::io::Write as _;
use std::time::Instant;

fn arg(name: &str) -> Option<String> {
    let args: Vec<String> = std::env::args().collect();
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1))
        .cloned()
}

fn main() -> Result<()> {
    let input = arg("--input").ok_or_else(|| anyhow!("--input required"))?;
    let width: u32 = arg("--width").map(|w| w.parse()).transpose()?.unwrap_or(1280);

    let mut decoder = MediaDecoder::open(&input)?;

    if let Some(n) = arg("--bench") {
        let n: u32 = n.parse()?;
        // Spread targets across the first ~8s deterministically.
        let start = Instant::now();
        for i in 0..n {
            let at = RationalTime {
                num: (i as i64 * 8000 / n as i64).max(1),
                den: 1000,
            };
            decoder.frame_at(at, width)?;
        }
        let elapsed = start.elapsed();
        println!(
            "decoded {} frames in {:.1} ms ({:.1} ms/frame)",
            n,
            elapsed.as_secs_f64() * 1000.0,
            elapsed.as_secs_f64() * 1000.0 / n as f64
        );
        return Ok(());
    }

    let at_seconds: f64 = arg("--at").ok_or_else(|| anyhow!("--at required"))?.parse()?;
    let at = RationalTime {
        num: (at_seconds * 1000.0).round() as i64,
        den: 1000,
    };
    let out = arg("--out").ok_or_else(|| anyhow!("--out required"))?;
    let frame = decoder.frame_at(at, width)?;

    if out.ends_with(".rgb") {
        let mut f = BufWriter::new(File::create(&out).context("create out")?);
        f.write_all(&frame.data)?;
    } else {
        let file = File::create(&out).context("create out")?;
        let mut enc = png::Encoder::new(BufWriter::new(file), frame.width, frame.height);
        enc.set_color(png::ColorType::Rgb);
        enc.set_depth(png::BitDepth::Eight);
        enc.write_header()?.write_image_data(&frame.data)?;
    }
    println!("{}x{} -> {}", frame.width, frame.height, out);
    Ok(())
}
