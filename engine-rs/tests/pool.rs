//! Milestone 1: DecoderPool — interleaved multi-media parity (byte-for-byte
//! vs the ffmpeg CLI path), deterministic LRU eviction, concurrency safety,
//! and the 100-frame scrub bench vs spawn-per-frame.

mod common;

use anyhow::Result;
use common::{cli_frame, media_a, media_b, media_c};
use sangam_engine::{DecoderPool, RationalTime};
use std::sync::Arc;

fn ms(at_ms: i64) -> RationalTime {
    RationalTime { num: at_ms, den: 1000 }
}

#[test]
fn interleaved_two_media_match_the_cli_byte_for_byte() -> Result<()> {
    let a = media_a().to_str().unwrap();
    let b = media_b().to_str().unwrap();
    let pool = DecoderPool::new(8);

    // Interleave the two media; forward jumps hit the sequential fast path,
    // b at 3210→950 forces a backward re-seek mid-stream.
    let cases: [(&str, i64, u32); 7] = [
        (a, 1000, 320),
        (b, 500, 160),
        (a, 2848, 320),
        (b, 3210, 160),
        (a, 7333, 320),
        (b, 950, 160),
        (a, 7500, 320),
    ];
    for (path, at_ms, width) in cases {
        let rust = pool.frame_at(path, ms(at_ms), width)?;
        let cli = cli_frame(path, at_ms as f64 / 1000.0, width)?;
        assert_eq!(rust.width, width, "{path} at {at_ms}ms");
        assert_eq!(
            rust.data.len(),
            cli.len(),
            "size mismatch for {path} at {at_ms}ms: rust {}x{}, cli {} bytes",
            rust.width,
            rust.height,
            cli.len()
        );
        assert_eq!(
            rust.data, cli,
            "pixel mismatch for {path} at {at_ms}ms — pool parity broken"
        );
    }
    // Both decoders stayed open the whole time — no churn under capacity.
    assert_eq!(pool.len(), 2);
    assert!(pool.contains(a) && pool.contains(b));
    Ok(())
}

#[test]
fn lru_evicts_the_least_recently_used_beyond_capacity() -> Result<()> {
    let a = media_a();
    let b = media_b();
    let c = media_c();
    let pool = DecoderPool::new(2);

    pool.frame_at(a, ms(100), 64)?; // open A
    pool.frame_at(b, ms(100), 64)?; // open B
    pool.frame_at(a, ms(200), 64)?; // touch A → B is now LRU
    pool.frame_at(c, ms(100), 64)?; // open C at capacity → evicts B, not A

    assert_eq!(pool.len(), 2, "capacity must hold at 2");
    assert!(pool.contains(a), "recently touched A must survive");
    assert!(pool.contains(c), "just-opened C must be present");
    assert!(!pool.contains(b), "least-recently-used B must be evicted");

    // An evicted medium is still servable — it reopens and evicts the
    // now-least-recent A (order after C's insert: A then C).
    let frame = pool.frame_at(b, ms(300), 64)?;
    assert_eq!(frame.width, 64);
    assert!(pool.contains(b) && pool.contains(c));
    assert!(!pool.contains(a));
    assert_eq!(pool.len(), 2);
    Ok(())
}

#[test]
fn concurrent_threads_on_two_media_stay_byte_exact() -> Result<()> {
    let a = media_a().to_str().unwrap().to_string();
    let b = media_b().to_str().unwrap().to_string();
    let times_ms: [i64; 4] = [500, 1500, 2500, 3500];

    // CLI references computed up front, once per (medium, time).
    let ref_a: Vec<Vec<u8>> = times_ms
        .iter()
        .map(|&t| cli_frame(&a, t as f64 / 1000.0, 320))
        .collect::<Result<_>>()?;
    let ref_b: Vec<Vec<u8>> = times_ms
        .iter()
        .map(|&t| cli_frame(&b, t as f64 / 1000.0, 160))
        .collect::<Result<_>>()?;

    let pool = Arc::new(DecoderPool::new(8));
    // Four threads: 0,2 hammer A (same-media requests must serialize
    // correctly), 1,3 hammer B — different media decode concurrently.
    let handles: Vec<_> = (0..4)
        .map(|thread| {
            let pool = Arc::clone(&pool);
            let (path, width, reference) = if thread % 2 == 0 {
                (a.clone(), 320u32, ref_a.clone())
            } else {
                (b.clone(), 160u32, ref_b.clone())
            };
            std::thread::spawn(move || -> Result<()> {
                for round in 0..3 {
                    // Forward within a round, backward at each round wrap —
                    // both decoder paths run under contention.
                    for (i, &t) in times_ms.iter().enumerate() {
                        let frame = pool.frame_at(&path, ms(t), width)?;
                        anyhow::ensure!(
                            frame.data == reference[i],
                            "thread {thread} round {round}: mismatch at {t}ms for {path}"
                        );
                    }
                }
                Ok(())
            })
        })
        .collect();
    for handle in handles {
        handle.join().expect("thread panicked")?;
    }
    assert_eq!(pool.len(), 2);
    Ok(())
}

#[test]
fn pool_scrub_100_frames_beats_spawn_per_frame() -> Result<()> {
    let a = media_a().to_str().unwrap();
    let n = 100u32;
    let pool = DecoderPool::new(8);

    let start = std::time::Instant::now();
    for i in 0..n {
        let at_ms = (i as i64 * 8000 / n as i64).max(1);
        pool.frame_at(a, ms(at_ms), 320)?;
    }
    let pooled = start.elapsed();

    let start = std::time::Instant::now();
    for i in 0..n {
        let at_ms = (i as i64 * 8000 / n as i64).max(1);
        cli_frame(a, at_ms as f64 / 1000.0, 320)?;
    }
    let spawned = start.elapsed();

    let speedup = spawned.as_secs_f64() / pooled.as_secs_f64();
    println!(
        "pool sequential scrub: {:.1} ms/frame · spawn-per-frame: {:.1} ms/frame · speedup {:.1}x",
        pooled.as_secs_f64() * 1000.0 / n as f64,
        spawned.as_secs_f64() * 1000.0 / n as f64,
        speedup
    );
    assert!(
        speedup > 2.0,
        "expected >2x speedup through the pool, got {speedup:.2}x"
    );
    Ok(())
}
