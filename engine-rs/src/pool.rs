//! Milestone 1: `DecoderPool` — up to N persistent [`MediaDecoder`]s keyed by
//! canonical media path, least-recently-used eviction beyond capacity.
//!
//! # Locking model (two levels, never held across each other's slow work)
//!
//! - **Map lock** — one `Mutex<HashMap<PathBuf, Arc<Entry>>>` guards ONLY the
//!   map itself: lookup, insert, evict, introspection. It is held for
//!   microseconds and NEVER while opening a decoder or decoding a frame.
//! - **Entry lock** — each entry has its own `Mutex<Option<MediaDecoder>>`
//!   serializing all work on that one media: the first-use open and every
//!   `frame_at`. Two concurrent requests for the SAME media queue here (a
//!   `MediaDecoder` is stateful — seek position, buffered frames — so
//!   interleaving would corrupt the sequential fast path). Requests for
//!   DIFFERENT media hold different entry locks and decode fully in parallel.
//!
//! The open-on-miss race is handled by inserting an empty entry under the map
//! lock, then opening the decoder under the entry lock: a second thread
//! requesting the same missing path finds the entry and blocks on its lock
//! until the decoder is ready — exactly one open per path.
//!
//! # LRU
//!
//! LRU order is by request arrival: a monotonic `AtomicU64` tick is stamped on
//! the entry while the map lock is held, so eviction order is deterministic
//! and testable without timing games. Eviction only removes the map's
//! reference — an in-flight decode on an evicted entry finishes safely on its
//! own `Arc`, and the decoder is freed when the last reference drops.
//!
//! # Error recovery
//!
//! A failed open or a failed decode drops that entry from the pool (a decoder
//! that errored mid-stream may be in a drained/EOF state), so the next request
//! for that path starts from a fresh open instead of a poisoned decoder.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use anyhow::{anyhow, Context, Result};

use crate::{MediaDecoder, RationalTime, RgbFrame};

/// Default number of concurrently open decoders.
pub const DEFAULT_CAPACITY: usize = 8;

struct Entry {
    /// `None` until the first request opens the decoder (under this lock).
    slot: Mutex<Option<MediaDecoder>>,
    /// Tick of the most recent request for this media (stamped under the map
    /// lock). Smallest tick = least recently used.
    last_used: AtomicU64,
}

/// A pool of persistent decoders, one per media file, LRU-bounded.
pub struct DecoderPool {
    capacity: usize,
    entries: Mutex<HashMap<PathBuf, Arc<Entry>>>,
    clock: AtomicU64,
}

impl DecoderPool {
    /// Create a pool holding at most `capacity` open decoders (min 1).
    pub fn new(capacity: usize) -> Self {
        Self {
            capacity: capacity.max(1),
            entries: Mutex::new(HashMap::new()),
            clock: AtomicU64::new(0),
        }
    }

    pub fn capacity(&self) -> usize {
        self.capacity
    }

    /// Number of currently open (or opening) decoders.
    pub fn len(&self) -> usize {
        self.entries.lock().unwrap().len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Canonical paths of the media currently held open, unordered.
    pub fn open_paths(&self) -> Vec<PathBuf> {
        self.entries.lock().unwrap().keys().cloned().collect()
    }

    /// Whether `path` (canonicalized) currently has an open decoder.
    pub fn contains(&self, path: impl AsRef<Path>) -> bool {
        match std::fs::canonicalize(path.as_ref()) {
            Ok(canon) => self.entries.lock().unwrap().contains_key(&canon),
            Err(_) => false,
        }
    }

    /// Decode the frame of `path` displayed at `at`, scaled to `out_width`
    /// (aspect preserved, capped at source width) in tightly packed RGB24.
    ///
    /// Reuses the open decoder for `path` when present — consecutive forward
    /// requests hit [`MediaDecoder`]'s sequential fast path — opens on miss,
    /// and evicts the least-recently-used decoder when over capacity.
    pub fn frame_at(
        &self,
        path: impl AsRef<Path>,
        at: RationalTime,
        out_width: u32,
    ) -> Result<RgbFrame> {
        let canon = std::fs::canonicalize(path.as_ref())
            .with_context(|| format!("resolve {}", path.as_ref().display()))?;
        let tick = self.clock.fetch_add(1, Ordering::Relaxed) + 1;

        // Map lock: find or insert the entry; evict LRU if inserting over
        // capacity. Held only for the map manipulation itself.
        let entry = {
            let mut map = self.entries.lock().unwrap();
            if let Some(entry) = map.get(&canon) {
                entry.last_used.store(tick, Ordering::Relaxed);
                Arc::clone(entry)
            } else {
                while map.len() >= self.capacity {
                    let victim = map
                        .iter()
                        .min_by_key(|(_, e)| e.last_used.load(Ordering::Relaxed))
                        .map(|(k, _)| k.clone());
                    match victim {
                        Some(k) => map.remove(&k),
                        None => break,
                    };
                }
                let entry = Arc::new(Entry {
                    slot: Mutex::new(None),
                    last_used: AtomicU64::new(tick),
                });
                map.insert(canon.clone(), Arc::clone(&entry));
                entry
            }
        };

        // Entry lock: open on first use, then decode. Serializes same-media
        // requests; different media proceed in parallel.
        let mut slot = entry.slot.lock().unwrap();
        if slot.is_none() {
            let path_str = canon
                .to_str()
                .ok_or_else(|| anyhow!("non-UTF-8 media path: {}", canon.display()))?;
            match MediaDecoder::open(path_str) {
                Ok(decoder) => *slot = Some(decoder),
                Err(err) => {
                    drop(slot);
                    self.remove_if_same(&canon, &entry);
                    return Err(err);
                }
            }
        }
        let result = slot
            .as_mut()
            .expect("decoder opened above")
            .frame_at(at, out_width);
        if result.is_err() {
            // A decoder that errored may be drained/EOF — drop it so the next
            // request reopens cleanly.
            *slot = None;
            drop(slot);
            self.remove_if_same(&canon, &entry);
        }
        result
    }

    /// Convenience for float-seconds callers (the stdio service): converts to
    /// microsecond-precision rational time, matching the CLI's `-ss %.6f`.
    pub fn frame_at_secs(
        &self,
        path: impl AsRef<Path>,
        seconds: f64,
        out_width: u32,
    ) -> Result<RgbFrame> {
        anyhow::ensure!(
            seconds.is_finite() && seconds >= 0.0,
            "invalid time {seconds}"
        );
        let at = RationalTime {
            num: (seconds * 1_000_000.0).round() as i64,
            den: 1_000_000,
        };
        self.frame_at(path, at, out_width)
    }

    /// Remove `canon` from the map, but only if it still refers to `entry`
    /// (it may have been evicted and replaced by a newer entry meanwhile).
    fn remove_if_same(&self, canon: &Path, entry: &Arc<Entry>) {
        let mut map = self.entries.lock().unwrap();
        if map.get(canon).is_some_and(|e| Arc::ptr_eq(e, entry)) {
            map.remove(canon);
        }
    }
}

impl Default for DecoderPool {
    fn default() -> Self {
        Self::new(DEFAULT_CAPACITY)
    }
}
