//! Milestone 3, slice 1 — the non-decoder inputs a composition needs: still
//! RGBA images and `.cube` LUTs, and the caches that stop a scrub re-reading
//! them once per frame.
//!
//! # Why stills are read here and not through the `DecoderPool`
//!
//! libav *can* decode a PNG, but the pool's whole contract is
//! "frame at time T", and it hands back **RGB24 through swscale** — which
//! discards alpha. A shape layer's raster is nothing *but* alpha at its edges,
//! so routing it through the pool would silently flatten every rounded corner
//! and antialiased curve onto black. The `png` crate (already a dependency —
//! it is what `sangam-frame` writes PNGs with) gives back the authored RGBA
//! bytes with no colour conversion at all, which is both correct and exact.
//!
//! Only PNG is accepted. A JPEG still on the timeline has no alpha and belongs
//! on the ordinary `kind:"video"` path (libav decodes a single-frame image
//! file at t=0 like any other stream); anything else is refused so the caller
//! falls back to ffmpeg rather than being handed a guess.
//!
//! # Why the caches are process-wide
//!
//! A LUT or a shape raster is immutable content addressed by path. Every
//! caller of `compose_from_pool` wants the same parse, and threading a cache
//! handle through the public API would change a signature that milestone-1 and
//! milestone-2 clients already use. `ffmpeg::init()` sets the precedent: some
//! state is genuinely per process. Tests that need isolation build their own
//! [`Resources`] and call `compose_from_pool_with`.

use anyhow::{bail, ensure, Context, Result};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use crate::compose::RgbaImage;
use crate::effects::Lut3d;

/// Cache capacity, in entries, for each of the two caches. Small on purpose:
/// a composition references a handful of LUTs and rasters, and the point is to
/// survive a scrub, not to hold a library.
pub const DEFAULT_CACHE_CAPACITY: usize = 32;

/// A file's identity for cache purposes: path plus the two cheap stat fields
/// that change when it is rewritten. A shape raster is regenerated into a
/// fresh scratch dir per render, but a `.cube` a user re-imports can land on
/// the same path — so "same path" is not enough to mean "same bytes".
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct FileKey {
    path: PathBuf,
    len: u64,
    /// Modification time in nanoseconds since the epoch; 0 if the platform
    /// does not report one (in which case `len` alone guards the cache).
    mtime_ns: u128,
}

impl FileKey {
    fn of(path: &Path) -> Result<Self> {
        let canonical = path
            .canonicalize()
            .with_context(|| format!("resolve {}", path.display()))?;
        let meta = std::fs::metadata(&canonical)
            .with_context(|| format!("stat {}", canonical.display()))?;
        let mtime_ns = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_nanos());
        Ok(Self {
            path: canonical,
            len: meta.len(),
            mtime_ns,
        })
    }
}

/// A bounded map with request-arrival LRU eviction — the same deterministic
/// tick the `DecoderPool` uses, for the same reason: an eviction order that
/// depends on wall-clock time makes a test flaky for no benefit.
struct LruMap<V> {
    map: HashMap<FileKey, (u64, V)>,
    tick: u64,
    capacity: usize,
}

impl<V: Clone> LruMap<V> {
    fn new(capacity: usize) -> Self {
        Self {
            map: HashMap::new(),
            tick: 0,
            capacity: capacity.max(1),
        }
    }

    fn get(&mut self, key: &FileKey) -> Option<V> {
        self.tick += 1;
        let tick = self.tick;
        let entry = self.map.get_mut(key)?;
        entry.0 = tick;
        Some(entry.1.clone())
    }

    fn insert(&mut self, key: FileKey, value: V) {
        self.tick += 1;
        self.map.insert(key, (self.tick, value));
        while self.map.len() > self.capacity {
            let Some(oldest) = self
                .map
                .iter()
                .min_by_key(|(_, (t, _))| *t)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            self.map.remove(&oldest);
        }
    }
}

/// Parsed `.cube` LUTs and decoded still images, keyed by file identity.
pub struct Resources {
    luts: Mutex<LruMap<Arc<Lut3d>>>,
    stills: Mutex<LruMap<Arc<RgbaImage>>>,
}

impl Default for Resources {
    fn default() -> Self {
        Self::new(DEFAULT_CACHE_CAPACITY)
    }
}

impl Resources {
    pub fn new(capacity: usize) -> Self {
        Self {
            luts: Mutex::new(LruMap::new(capacity)),
            stills: Mutex::new(LruMap::new(capacity)),
        }
    }

    /// Parse (or reuse) the `.cube` at `path`.
    pub fn lut(&self, path: &Path) -> Result<Arc<Lut3d>> {
        let key = FileKey::of(path)?;
        if let Some(hit) = self.luts.lock().expect("lut cache poisoned").get(&key) {
            return Ok(hit);
        }
        let text = std::fs::read_to_string(&key.path)
            .with_context(|| format!("read LUT {}", key.path.display()))?;
        let lut = Arc::new(
            Lut3d::parse_cube(&text).with_context(|| format!("parse {}", key.path.display()))?,
        );
        self.luts
            .lock()
            .expect("lut cache poisoned")
            .insert(key, Arc::clone(&lut));
        Ok(lut)
    }

    /// Decode (or reuse) the still RGBA image at `path`.
    pub fn still(&self, path: &Path) -> Result<Arc<RgbaImage>> {
        let key = FileKey::of(path)?;
        if let Some(hit) = self.stills.lock().expect("still cache poisoned").get(&key) {
            return Ok(hit);
        }
        let img = Arc::new(load_png_rgba(&key.path)?);
        self.stills
            .lock()
            .expect("still cache poisoned")
            .insert(key, Arc::clone(&img));
        Ok(img)
    }
}

/// The process-wide caches `compose_from_pool` uses.
pub fn shared() -> &'static Resources {
    static RESOURCES: OnceLock<Resources> = OnceLock::new();
    RESOURCES.get_or_init(Resources::default)
}

/// Decode a PNG to straight-alpha 8-bit RGBA — the compositor's own pixel
/// format, so nothing is converted twice. Palette, grey, tRNS and 16-bit
/// variants are normalised by the decoder; anything the `png` crate cannot
/// express as 8-bit RGB(A) is refused rather than approximated.
pub fn load_png_rgba(path: &Path) -> Result<RgbaImage> {
    let file = std::fs::File::open(path).with_context(|| format!("open {}", path.display()))?;
    let mut decoder = png::Decoder::new(std::io::BufReader::new(file));
    // EXPAND turns palette/grey<8/tRNS into full samples; STRIP_16 brings
    // 16-bit down to 8. Together they leave exactly four possible layouts.
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder
        .read_info()
        .with_context(|| format!("read PNG header of {}", path.display()))?;
    let mut buf = vec![0u8; reader.output_buffer_size()];
    let info = reader
        .next_frame(&mut buf)
        .with_context(|| format!("decode PNG {}", path.display()))?;
    ensure!(
        info.bit_depth == png::BitDepth::Eight,
        "{} decodes at {:?} bits, not 8",
        path.display(),
        info.bit_depth
    );
    let (w, h) = (info.width, info.height);
    ensure!(w > 0 && h > 0, "{} has no pixels", path.display());
    let count = (w as usize) * (h as usize);
    let mut data = Vec::with_capacity(count * 4);
    match info.color_type {
        png::ColorType::Rgba => data.extend_from_slice(&buf[..count * 4]),
        png::ColorType::Rgb => {
            for px in buf[..count * 3].chunks_exact(3) {
                data.extend_from_slice(&[px[0], px[1], px[2], 255]);
            }
        }
        png::ColorType::GrayscaleAlpha => {
            for px in buf[..count * 2].chunks_exact(2) {
                data.extend_from_slice(&[px[0], px[0], px[0], px[1]]);
            }
        }
        png::ColorType::Grayscale => {
            for &v in &buf[..count] {
                data.extend_from_slice(&[v, v, v, 255]);
            }
        }
        other => bail!("{} has unsupported PNG colour type {other:?}", path.display()),
    }
    Ok(RgbaImage {
        width: w,
        height: h,
        data,
    })
}
