//! Milestone 3, slice 1 — the per-layer effect graph.
//!
//! # Why this exists
//!
//! Until now `tryRustFrame` (engine/src/render/ffmpeg.ts) bailed to the
//! spawn-per-frame ffmpeg path for **any** clip carrying an effect, because
//! this compositor had no way to express one. That is most real timelines: a
//! graded clip, a LUT, a title. This module closes the largest part of that
//! gap by reproducing the *arithmetic ffmpeg itself performs* for the effect
//! types it claims, and refusing — loudly — the ones it does not.
//!
//! # The one rule: an unknown effect is an ERROR
//!
//! A compositor that silently skipped an effect it did not recognise would
//! hand back a picture that is wrong with no way for the caller to know. That
//! is the worst failure mode this project has (Doc 02: Claude verifies by
//! LOOKING — a plausible wrong frame is worse than an error). So:
//!
//! - an unknown effect **type** is an error, exactly like an unknown blend
//!   mode already is;
//! - an unknown **parameter of a known type** is *also* an error. This is the
//!   deliberate exception to the crate's "ignore unknown object fields"
//!   forward-compatibility rule, and the reasoning is that `params` is not a
//!   protocol envelope — it is the effect's whole definition. A `color.basic`
//!   carrying a `gamma` this build cannot render is the same silent-wrong-
//!   picture failure one level down. The envelope (layer/compose objects) keeps
//!   ignoring unknown fields; parameter maps do not.
//!
//! Both refusals are a *correct outcome*: the caller falls back to ffmpeg and
//! gets a right picture slowly instead of a wrong one quickly.
//!
//! # Where these run in the layer pipeline
//!
//! Between the rect crop and the fit scale, which is exactly where the TS
//! filter chain puts them:
//!
//! ```text
//!   setpts → crop → FX → scale(fit) → mask → overlay|blend
//! ```
//!
//! (see `clipSteps` in engine/src/render/ffmpeg.ts — `cropBeforeFit` then the
//! per-effect steps, and only then `fitFilter`). Effects therefore run at
//! SOURCE resolution, before any resampling, in both paths. Applying them
//! after the fit would be cheaper on a downscale and is *not* equivalent
//! (grading a resampled pixel ≠ resampling a graded one), so it is not done.
//!
//! # Fidelity
//!
//! Every operation below is a port of the C in the ffmpeg filter the TS
//! renderer emits, named at its implementation, integer truncation and
//! rounding mode included — `libavfilter/vf_colortemperature.c`,
//! `vf_colorbalance.c`, `vf_exposure.c`, `vf_eq.c`, `vf_lut3d.c` (FFmpeg
//! n6.1.1, the system libav this crate links). Where the *structure* of the
//! two pipelines differs — most importantly `eq`, which is a YUV filter — the
//! difference is reproduced rather than approximated, and what remains is
//! stated in engine-rs/README.md.

// Every floating-point literal below is transcribed VERBATIM from the C in the
// ffmpeg filter it reproduces, so a reader can diff the two side by side. Some
// carry more digits than an f32 can hold — as they do in ffmpeg's own source.
#![allow(clippy::excessive_precision)]

use anyhow::{bail, ensure, Result};
use serde::Deserialize;
use serde_json::{Map, Value};
use std::path::Path;
use std::sync::Arc;

use crate::compose::RgbaImage;

/// Effect types this compositor renders. Anything else is an error, and the
/// caller (the TS renderer) falls back to the ffmpeg graph.
pub const SUPPORTED_EFFECTS: &[&str] = &["color.basic", "color.lut"];

/* -------------------------------------------------------------------------- */
/* Wire shape                                                                 */
/* -------------------------------------------------------------------------- */

/// One effect on a layer, as it arrives on the `compose` request. Shaped like
/// the `.sangam` `Effect` (minus `id`, which the compositor has no use for):
/// `{"type":"color.basic","params":{…}}`.
#[derive(Clone, Debug, Deserialize)]
pub struct EffectSpec {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub params: Map<String, Value>,
}

/// A parsed, renderable effect.
#[derive(Clone, Debug)]
pub enum Effect {
    ColorBasic(ColorBasic),
    /// Shared, because one `.cube` is typically on many clips and many frames;
    /// parsing it per frame would cost more than the grade.
    ColorLut(Arc<Lut3d>),
}

impl Effect {
    /// Parse one wire effect. `load_lut` resolves a `.cube` path to a parsed
    /// LUT (the caller owns caching); it is a callback so this module stays
    /// filesystem-free and unit-testable.
    pub fn parse(
        spec: &EffectSpec,
        load_lut: &dyn Fn(&Path) -> Result<Arc<Lut3d>>,
    ) -> Result<Self> {
        match spec.kind.as_str() {
            "color.basic" => Ok(Self::ColorBasic(ColorBasic::parse(&spec.params)?)),
            "color.lut" => {
                reject_unknown_params("color.lut", &spec.params, &["path"])?;
                let path = match spec.params.get("path").and_then(Value::as_str) {
                    Some(p) if !p.is_empty() => p,
                    // The TS builder emits NO filter for an empty path, so the
                    // effect is a no-op there; be identical, not stricter.
                    _ => return Ok(Self::ColorLut(Arc::new(Lut3d::identity()))),
                };
                Ok(Self::ColorLut(load_lut(Path::new(path))?))
            }
            other => bail!(
                "unsupported effect type \"{other}\" (this compositor renders: {})",
                SUPPORTED_EFFECTS.join(", ")
            ),
        }
    }

    /// Apply in place. Alpha is never touched by a colour effect — the same
    /// invariant every filter here has (`vf_colorbalance` and `vf_lut3d` copy
    /// the alpha plane through; `eq` has no alpha plane to touch).
    pub fn apply(&self, img: &mut RgbaImage) {
        match self {
            Self::ColorBasic(b) => b.apply(img),
            Self::ColorLut(l) => l.apply(img),
        }
    }
}

/// Reject any param key this build does not render (see the module header for
/// why this is not "ignore unknown fields").
fn reject_unknown_params(kind: &str, params: &Map<String, Value>, known: &[&str]) -> Result<()> {
    for key in params.keys() {
        ensure!(
            known.contains(&key.as_str()),
            "effect {kind} carries parameter \"{key}\", which this compositor does not render \
             (it renders: {})",
            known.join(", ")
        );
    }
    Ok(())
}

/// `num()` in engine/src/render/effects.ts: a param that is absent or not a
/// finite number reads as 0.
fn num(params: &Map<String, Value>, key: &str) -> f64 {
    match params.get(key).and_then(Value::as_f64) {
        Some(v) if v.is_finite() => v,
        _ => 0.0,
    }
}

fn clamp(v: f64, lo: f64, hi: f64) -> f64 {
    v.clamp(lo, hi)
}

/* -------------------------------------------------------------------------- */
/* color.basic — Lumetri "Basic Correction"                                   */
/* -------------------------------------------------------------------------- */

/// The five sliders of `color.basic`, already clamped to the ranges
/// `colorBasicFilters()` clamps them to.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct ColorBasic {
    /// −100..100, Premiere sense: POSITIVE IS WARM.
    pub temperature: f64,
    /// −100..100, positive = magenta.
    pub tint: f64,
    /// Stops.
    pub exposure: f64,
    /// −100..100.
    pub contrast: f64,
    /// −100..100 (−100 = greyscale).
    pub saturation: f64,
}

const COLOR_BASIC_PARAMS: &[&str] = &[
    "temperature",
    "tint",
    "exposure",
    "contrast",
    "saturation",
];

/// `vf_exposure.c` declares `exposure` as −3..3. A document outside that range
/// makes the ffmpeg path fail outright (AVOption range check), so rendering it
/// here would be the one thing worse than falling back: the two paths would
/// disagree about whether the frame exists at all.
const FFMPEG_EXPOSURE_LIMIT: f64 = 3.0;

impl ColorBasic {
    pub fn parse(params: &Map<String, Value>) -> Result<Self> {
        reject_unknown_params("color.basic", params, COLOR_BASIC_PARAMS)?;
        let exposure = clamp(num(params, "exposure"), -5.0, 5.0);
        ensure!(
            exposure.abs() <= FFMPEG_EXPOSURE_LIMIT,
            "color.basic exposure {exposure} is outside ffmpeg's -3..3 range; \
             the ffmpeg path rejects it too, so this render must not succeed where that one fails"
        );
        Ok(Self {
            temperature: clamp(num(params, "temperature"), -100.0, 100.0),
            tint: clamp(num(params, "tint"), -100.0, 100.0),
            exposure,
            contrast: clamp(num(params, "contrast"), -100.0, 100.0),
            saturation: clamp(num(params, "saturation"), -100.0, 100.0),
        })
    }

    /// The kelvin `colorBasicFilters()` asks `colortemperature` for.
    /// `Math.round(6500 - t*35)` — JS rounds halves toward +∞.
    pub fn kelvin(self) -> f32 {
        (6500.0 - self.temperature * 35.0 + 0.5).floor() as f32
    }

    /// `colorbalance=gm=…`, at the 4-decimal precision the TS builder prints
    /// (ffmpeg parses that string, so the extra digits genuinely do not exist).
    pub fn gm(self) -> f32 {
        round4(-self.tint / 100.0 * 0.3) as f32
    }

    /// `eq=contrast=…`, 4 decimals as printed.
    pub fn eq_contrast(self) -> f32 {
        round4(1.0 + self.contrast / 100.0) as f32
    }

    /// `eq=saturation=…`, 4 decimals as printed.
    pub fn eq_saturation(self) -> f32 {
        round4(clamp(1.0 + self.saturation / 100.0, 0.0, 3.0)) as f32
    }

    /// Filters in the exact order — and under the exact "only when non-neutral"
    /// conditions — `colorBasicFilters()` emits them. Order matters: these do
    /// not commute.
    pub fn apply(&self, img: &mut RgbaImage) {
        if self.temperature != 0.0 {
            color_temperature(img, self.kelvin());
        }
        if self.tint != 0.0 {
            color_balance_midtone_green(img, self.gm());
        }
        if self.exposure != 0.0 {
            exposure(img, round4(self.exposure) as f32);
        }
        if self.contrast != 0.0 || self.saturation != 0.0 {
            // A param the TS builder omits takes the filter's own default of
            // 1.0, and `eq` short-circuits a plane whose contrast is exactly
            // 1.0 to a memcpy — so an omitted slider is bit-exact, not "close".
            let c = if self.contrast != 0.0 {
                self.eq_contrast()
            } else {
                1.0
            };
            let s = if self.saturation != 0.0 {
                self.eq_saturation()
            } else {
                1.0
            };
            eq(img, c, s);
        }
    }
}

/// `Number.prototype.toFixed(4)` — the value ffmpeg actually receives.
fn round4(v: f64) -> f64 {
    (v * 10_000.0).round() / 10_000.0
}

/* --- colortemperature ----------------------------------------------------- */

fn saturate(v: f32) -> f32 {
    v.clamp(0.0, 1.0)
}

/// `kelvin2rgb()` in libavfilter/vf_colortemperature.c, f32 for f32 (every
/// literal there carries an `f` suffix, so the whole curve is single
/// precision — computing it in f64 would drift in the last level).
pub fn kelvin2rgb(k: f32) -> [f32; 3] {
    let kelvin = k / 100.0;
    let (r, g) = if kelvin <= 66.0 {
        (
            1.0f32,
            saturate(0.39008157876901960784_f32 * kelvin.ln() - 0.63184144378862745098_f32),
        )
    } else {
        let t = (kelvin - 60.0).max(0.0);
        (
            saturate(1.29293618606274509804_f32 * t.powf(-0.1332047592_f32)),
            saturate(1.12989086089529411765_f32 * t.powf(-0.0755148492_f32)),
        )
    };
    let b = if kelvin >= 66.0 {
        1.0
    } else if kelvin <= 19.0 {
        0.0
    } else {
        saturate(0.54320678911019607843_f32 * (kelvin - 10.0).ln() - 1.19625408914_f32)
    };
    [r, g, b]
}

/// `temperature_slice8()` with the filter's defaults (`mix=1`, `pl=0`), which
/// is all `colorBasicFilters()` ever asks for. The `PROCESS()` macro then
/// collapses to a per-channel gain: the lightness terms `l0/l1` are computed
/// but the final `lerpf(n, n*l, preserve=0)` discards them.
///
/// `av_clip_uint8(ng)` takes an `int`, so the float→int conversion TRUNCATES
/// toward zero before the clip. That is a whole level of difference on most
/// pixels and is reproduced, not rounded.
fn color_temperature(img: &mut RgbaImage, kelvin: f32) {
    let color = kelvin2rgb(kelvin);
    // 256 values per channel × 3 channels: the gain is pointwise, so a table
    // costs 768 multiplies instead of width·height·3.
    let table: Vec<[u8; 3]> = (0..256)
        .map(|v| {
            let v = v as f32;
            [
                ((v * color[0]) as i32).clamp(0, 255) as u8,
                ((v * color[1]) as i32).clamp(0, 255) as u8,
                ((v * color[2]) as i32).clamp(0, 255) as u8,
            ]
        })
        .collect();
    for px in img.data.chunks_exact_mut(4) {
        px[0] = table[px[0] as usize][0];
        px[1] = table[px[1] as usize][1];
        px[2] = table[px[2] as usize][2];
    }
}

/* --- colorbalance --------------------------------------------------------- */

/// `get_component()` in libavfilter/vf_colorbalance.c. `l` is the *sum* of the
/// channel max and min (0..2), not their mean — reproduced as written.
pub fn get_component(v: f32, l: f32, s: f32, m: f32, h: f32) -> f32 {
    const A: f32 = 4.0;
    const B: f32 = 0.333;
    const SCALE: f32 = 0.7;
    let s = s * ((B - l) * A + 0.5).clamp(0.0, 1.0) * SCALE;
    let m = m * ((l - B) * A + 0.5).clamp(0.0, 1.0) * ((1.0 - l - B) * A + 0.5).clamp(0.0, 1.0) * SCALE;
    let h = h * ((l + B - 1.0) * A + 0.5).clamp(0.0, 1.0) * SCALE;
    (v + s + m + h).clamp(0.0, 1.0)
}

/// `lrintf` — round half to EVEN (the default FP rounding mode), which is what
/// `color_balance8_p` writes back through. `f32::round` rounds half away from
/// zero and would be off by one on exact halves.
pub fn lrintf(v: f32) -> i32 {
    let f = v.floor();
    let d = v - f;
    let f = f as i32;
    match d.partial_cmp(&0.5) {
        Some(std::cmp::Ordering::Greater) => f + 1,
        Some(std::cmp::Ordering::Less) => f,
        // Exactly halfway: round to even, the C default rounding mode.
        _ => f + i32::from(f % 2 != 0),
    }
}

/// `colorbalance=gm=…` with every other knob at 0 and `pl=0`: only the GREEN
/// channel's midtone term is non-zero, but the red and blue channels still go
/// through the /255 → ×255 round trip (which `lrintf` makes exact).
fn color_balance_midtone_green(img: &mut RgbaImage, gm: f32) {
    for px in img.data.chunks_exact_mut(4) {
        let r = f32::from(px[0]) / 255.0;
        let g = f32::from(px[1]) / 255.0;
        let b = f32::from(px[2]) / 255.0;
        let l = r.max(g).max(b) + r.min(g).min(b);
        let g = get_component(g, l, 0.0, gm, 0.0);
        px[1] = lrintf(g * 255.0).clamp(0, 255) as u8;
    }
}

/* --- exposure ------------------------------------------------------------- */

/// `vf_exposure.c` runs in GBRPF32 (0..1 float): `out = (in − black) · scale`,
/// `scale = 1/|2^−exposure − black|`, `black = 0` here. The surrounding
/// swscale conversions are what turn that back into 8 bits, hence the
/// round-to-nearest on the way out.
fn exposure(img: &mut RgbaImage, stops: f32) {
    let diff = (2.0f32).powf(-stops).abs();
    let scale = 1.0 / if diff > 0.0 { diff } else { 1.0 / 1024.0 };
    let table: Vec<u8> = (0..256)
        .map(|v| lrintf(v as f32 / 255.0 * scale * 255.0).clamp(0, 255) as u8)
        .collect();
    for px in img.data.chunks_exact_mut(4) {
        px[0] = table[px[0] as usize];
        px[1] = table[px[1] as usize];
        px[2] = table[px[2] as usize];
    }
}

/* --- eq ------------------------------------------------------------------- */

/// `create_lut()` in libavfilter/vf_eq.c, with `brightness=0`, `gamma=1` and
/// `gamma_weight=1` (the defaults the TS builder leaves alone), which reduces
/// the gamma term to the identity. `param->lut[i] = 256.0 * v` assigns a
/// double to a `uint8_t` — a TRUNCATION, and the reason a mid-grey does not
/// come back exactly where a naive `round(255·v)` would put it.
pub fn eq_lut(contrast: f32) -> [u8; 256] {
    let mut lut = [0u8; 256];
    for (i, out) in lut.iter_mut().enumerate() {
        let v = f64::from(contrast) * (i as f64 / 255.0 - 0.5) + 0.5;
        *out = if v <= 0.0 {
            0
        } else if v >= 1.0 {
            255
        } else {
            (256.0 * v) as u8
        };
    }
    lut
}

/// BT.601 limited-range YCbCr, the matrix swscale uses for an SD stream with
/// unspecified colour metadata (which is every file `ffprobe` reports as
/// `yuv420p` with no `colorspace` tag — our whole test corpus, and most
/// creator footage).
fn rgb_to_ycbcr(r: f32, g: f32, b: f32) -> (f32, f32, f32) {
    let y = 16.0 + (65.481 * r + 128.553 * g + 24.966 * b) / 255.0;
    let cb = 128.0 + (-37.797 * r - 74.203 * g + 112.0 * b) / 255.0;
    let cr = 128.0 + (112.0 * r - 93.786 * g - 18.214 * b) / 255.0;
    (y, cb, cr)
}

fn ycbcr_to_rgb(y: f32, cb: f32, cr: f32) -> (f32, f32, f32) {
    let yy = 1.164_383 * (y - 16.0);
    let (cb, cr) = (cb - 128.0, cr - 128.0);
    (
        yy + 1.596_027 * cr,
        yy - 0.391_762 * cb - 0.812_968 * cr,
        yy + 2.017_232 * cb,
    )
}

/// `eq=contrast=C:saturation=S`.
///
/// **`eq` is a YUV filter** — `libavfilter/vf_eq.c` declares only YUV pixel
/// formats, so in the TS graph ffmpeg inserts a conversion and applies the
/// contrast LUT to the LUMA plane and the saturation LUT to the two CHROMA
/// planes. Doing the same thing per-channel in RGB is a different picture
/// entirely (RGB contrast desaturates highlights; luma contrast does not), so
/// this reproduces the structure: convert, LUT, convert back.
///
/// Two honest divergences, both in engine-rs/README.md: ffmpeg's chroma planes
/// are 4:2:0 subsampled and these are full resolution, and the RGB↔YUV round
/// trip here is one the ffmpeg path does not always pay.
fn eq(img: &mut RgbaImage, contrast: f32, saturation: f32) {
    // The filter's own no-op check: a plane whose contrast is exactly 1.0 is
    // memcpy'd, never LUT'd.
    let luma = (contrast != 1.0).then(|| eq_lut(contrast));
    let chroma = (saturation != 1.0).then(|| eq_lut(saturation));
    if luma.is_none() && chroma.is_none() {
        return;
    }
    for px in img.data.chunks_exact_mut(4) {
        let (y, cb, cr) = rgb_to_ycbcr(f32::from(px[0]), f32::from(px[1]), f32::from(px[2]));
        let q = |v: f32| lrintf(v).clamp(0, 255) as usize;
        let (mut y, mut cb, mut cr) = (q(y), q(cb), q(cr));
        if let Some(l) = &luma {
            y = usize::from(l[y]);
        }
        if let Some(c) = &chroma {
            cb = usize::from(c[cb]);
            cr = usize::from(c[cr]);
        }
        let (r, g, b) = ycbcr_to_rgb(y as f32, cb as f32, cr as f32);
        px[0] = lrintf(r).clamp(0, 255) as u8;
        px[1] = lrintf(g).clamp(0, 255) as u8;
        px[2] = lrintf(b).clamp(0, 255) as u8;
    }
}

/* -------------------------------------------------------------------------- */
/* color.lut — a .cube through lut3d, tetrahedral                             */
/* -------------------------------------------------------------------------- */

/// ffmpeg's own ceiling (`MAX_LEVEL` in vf_lut3d.c). A 256³ table is 200 MB of
/// f32 — refusing beyond it is refusing what ffmpeg refuses.
const MAX_LUT_LEVEL: usize = 256;

/// A parsed `.cube` 3D LUT, laid out exactly as `LUT3DContext` lays it out:
/// `lut[r*size² + g*size + b]`, which is what makes the tetrahedral port a
/// transcription rather than a translation.
#[derive(Clone, Debug)]
pub struct Lut3d {
    size: usize,
    lut: Vec<[f32; 3]>,
    /// `av_clipf(1/(max−min), 0, 1)` per channel, from DOMAIN_MIN/DOMAIN_MAX.
    /// Note ffmpeg never SUBTRACTS `min` — it only scales. Reproduced as-is:
    /// matching the reference matters more than fixing it here, and fixing it
    /// belongs upstream.
    scale: [f32; 3],
}

impl Lut3d {
    /// The 2³ identity — what an empty `path` renders as, since the TS builder
    /// emits no filter at all in that case.
    pub fn identity() -> Self {
        let mut lut = Vec::with_capacity(8);
        for r in 0..2 {
            for g in 0..2 {
                for b in 0..2 {
                    lut.push([r as f32, g as f32, b as f32]);
                }
            }
        }
        Self {
            size: 2,
            lut,
            scale: [1.0, 1.0, 1.0],
        }
    }

    pub fn size(&self) -> usize {
        self.size
    }

    /// `parse_cube()` in vf_lut3d.c. Entries arrive red-fastest, blue-slowest
    /// (the .cube convention), and land at `r*size² + g*size + b`.
    pub fn parse_cube(text: &str) -> Result<Self> {
        let mut min = [0.0f32; 3];
        let mut max = [1.0f32; 3];
        let mut size: Option<usize> = None;
        let mut lut: Vec<[f32; 3]> = Vec::new();

        for raw in text.lines() {
            let line = raw.trim();
            if line.is_empty() || line.starts_with('#') || line.starts_with("TITLE") {
                continue;
            }
            if let Some(rest) = line.strip_prefix("DOMAIN_MIN") {
                min = parse_triple(rest).unwrap_or(min);
                continue;
            }
            if let Some(rest) = line.strip_prefix("DOMAIN_MAX") {
                max = parse_triple(rest).unwrap_or(max);
                continue;
            }
            if line.starts_with("LUT_1D_SIZE") {
                bail!("this .cube is a 1D LUT; the compositor implements lut3d only");
            }
            if let Some(rest) = line.strip_prefix("LUT_3D_SIZE") {
                let n: usize = rest
                    .trim()
                    .parse()
                    .map_err(|_| anyhow::anyhow!("bad LUT_3D_SIZE \"{}\"", rest.trim()))?;
                ensure!(
                    (2..=MAX_LUT_LEVEL).contains(&n),
                    "LUT_3D_SIZE {n} is outside 2..{MAX_LUT_LEVEL}"
                );
                size = Some(n);
                lut.reserve(n * n * n);
                continue;
            }
            // Anything else must be a data triple; a .cube with a keyword we
            // do not know is refused rather than silently mis-indexed.
            let Some(v) = parse_triple(line) else {
                bail!("unrecognised .cube line \"{line}\"");
            };
            ensure!(size.is_some(), ".cube data appears before LUT_3D_SIZE");
            lut.push(v);
        }

        let size = size.ok_or_else(|| anyhow::anyhow!(".cube has no LUT_3D_SIZE"))?;
        ensure!(
            lut.len() == size * size * size,
            ".cube declares LUT_3D_SIZE {size} ({} entries) but carries {}",
            size * size * size,
            lut.len()
        );

        // File order is r fastest; the working layout is r*size²+g*size+b.
        let size2 = size * size;
        let mut table = vec![[0.0f32; 3]; lut.len()];
        for (n, v) in lut.iter().enumerate() {
            let r = n % size;
            let g = (n / size) % size;
            let b = n / size2;
            table[r * size2 + g * size + b] = *v;
        }
        Ok(Self {
            size,
            lut: table,
            scale: [
                (1.0 / (max[0] - min[0])).clamp(0.0, 1.0),
                (1.0 / (max[1] - min[1])).clamp(0.0, 1.0),
                (1.0 / (max[2] - min[2])).clamp(0.0, 1.0),
            ],
        })
    }

    #[inline]
    fn at(&self, r: usize, g: usize, b: usize) -> [f32; 3] {
        self.lut[r * self.size * self.size + g * self.size + b]
    }

    /// `interp_tetrahedral()` in vf_lut3d.c, branch for branch. Inputs are
    /// already scaled into 0..size−1.
    pub fn interp_tetrahedral(&self, s: [f32; 3]) -> [f32; 3] {
        let last = self.size - 1;
        let prev = [s[0] as usize, s[1] as usize, s[2] as usize];
        let next = [
            (prev[0] + 1).min(last),
            (prev[1] + 1).min(last),
            (prev[2] + 1).min(last),
        ];
        let d = [
            s[0] - prev[0] as f32,
            s[1] - prev[1] as f32,
            s[2] - prev[2] as f32,
        ];
        let c000 = self.at(prev[0], prev[1], prev[2]);
        let c111 = self.at(next[0], next[1], next[2]);
        let mix = |w: [f32; 4], a: [f32; 3], b: [f32; 3], c: [f32; 3], e: [f32; 3]| -> [f32; 3] {
            [
                w[0] * a[0] + w[1] * b[0] + w[2] * c[0] + w[3] * e[0],
                w[0] * a[1] + w[1] * b[1] + w[2] * c[1] + w[3] * e[1],
                w[0] * a[2] + w[1] * b[2] + w[2] * c[2] + w[3] * e[2],
            ]
        };
        let (dr, dg, db) = (d[0], d[1], d[2]);
        if dr > dg {
            if dg > db {
                let c100 = self.at(next[0], prev[1], prev[2]);
                let c110 = self.at(next[0], next[1], prev[2]);
                mix([1.0 - dr, dr - dg, dg - db, db], c000, c100, c110, c111)
            } else if dr > db {
                let c100 = self.at(next[0], prev[1], prev[2]);
                let c101 = self.at(next[0], prev[1], next[2]);
                mix([1.0 - dr, dr - db, db - dg, dg], c000, c100, c101, c111)
            } else {
                let c001 = self.at(prev[0], prev[1], next[2]);
                let c101 = self.at(next[0], prev[1], next[2]);
                mix([1.0 - db, db - dr, dr - dg, dg], c000, c001, c101, c111)
            }
        } else if db > dg {
            let c001 = self.at(prev[0], prev[1], next[2]);
            let c011 = self.at(prev[0], next[1], next[2]);
            mix([1.0 - db, db - dg, dg - dr, dr], c000, c001, c011, c111)
        } else if db > dr {
            let c010 = self.at(prev[0], next[1], prev[2]);
            let c011 = self.at(prev[0], next[1], next[2]);
            mix([1.0 - dg, dg - db, db - dr, dr], c000, c010, c011, c111)
        } else {
            let c010 = self.at(prev[0], next[1], prev[2]);
            let c110 = self.at(next[0], next[1], prev[2]);
            mix([1.0 - dg, dg - dr, dr - db, db], c000, c010, c110, c111)
        }
    }

    /// `DEFINE_INTERP_FUNC_PLANAR(tetrahedral, 8, 8)`: scale into the table,
    /// interpolate, and write back with `av_clip_uintp2(v*255, 8)` — another
    /// float→int TRUNCATION, not a round.
    pub fn apply(&self, img: &mut RgbaImage) {
        let lut_max = (self.size - 1) as f32;
        let scale = [
            self.scale[0] * lut_max,
            self.scale[1] * lut_max,
            self.scale[2] * lut_max,
        ];
        // 8-bit input has 2^24 possible colours but a frame has far fewer;
        // still, memoising would cost more than the interpolation. Straight.
        for px in img.data.chunks_exact_mut(4) {
            let s = [
                (f32::from(px[0]) / 255.0 * scale[0]).clamp(0.0, lut_max),
                (f32::from(px[1]) / 255.0 * scale[1]).clamp(0.0, lut_max),
                (f32::from(px[2]) / 255.0 * scale[2]).clamp(0.0, lut_max),
            ];
            let v = self.interp_tetrahedral(s);
            px[0] = ((v[0] * 255.0) as i32).clamp(0, 255) as u8;
            px[1] = ((v[1] * 255.0) as i32).clamp(0, 255) as u8;
            px[2] = ((v[2] * 255.0) as i32).clamp(0, 255) as u8;
        }
    }
}

fn parse_triple(s: &str) -> Option<[f32; 3]> {
    let mut it = s.split_whitespace();
    let a = it.next()?.parse::<f32>().ok()?;
    let b = it.next()?.parse::<f32>().ok()?;
    let c = it.next()?.parse::<f32>().ok()?;
    if it.next().is_some() {
        return None;
    }
    Some([a, b, c])
}
