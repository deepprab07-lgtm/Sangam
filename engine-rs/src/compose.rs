//! Milestone 2 — the compositor: turn an ordered stack of decoded source
//! frames into one output frame, matching what the TypeScript renderer's
//! ffmpeg filter graph produces for the same composition.
//!
//! # Why this exists
//!
//! `engine/src/render/ffmpeg.ts` composes a frame by spawning ffmpeg with a
//! `filter_complex` that, per visible clip, does:
//!
//! ```text
//!   setpts → crop → fx → scale(fit) → rounded-mask/feather → overlay|blend
//! ```
//!
//! onto a black canvas, and finally scales the composite to the requested
//! size. That is ~110 ms per frame of process spawn + container probe. This
//! module does the same arithmetic in-process on frames the [`DecoderPool`]
//! already has open (~2 ms/frame), which is the whole point of the
//! "performance release".
//!
//! # Evaluation order (per layer, bottom-up; the contract)
//!
//! 1. **Decode** the source frame at the layer's source time (pool), or read
//!    the still RGBA image the layer names (milestone 3).
//! 2. **Rect crop** — `left/top/right/bottom` as fractions of the SOURCE
//!    frame, exactly like `crop=iw*W:ih*H:iw*L:ih*T`.
//! 3. **Effects** (milestone 3) — the layer's ordered effect list, applied at
//!    SOURCE resolution between the crop and the fit, which is where
//!    `clipSteps()` puts the per-effect filters in the TS graph. Alpha is
//!    never touched by a colour effect. See src/effects.rs.
//! 4. **Fit** — scale to fit inside the output frame preserving aspect, the
//!    integer arithmetic of `scale=W:H:force_original_aspect_ratio=decrease`;
//!    or nothing at all, when the layer asks for `fit: "none"` (a still
//!    authored at its final pixel size, e.g. a shape-layer raster).
//! 5. **Rounded corners + feather** — the alpha mask of `roundedMaskSteps()`:
//!    radius/feather are in OUTPUT pixels because they are applied after the
//!    fit; feather grows the layer by a transparent margin first so the
//!    roll-off works on straight edges too.
//! 6. **Transform** — scale %, rotation °, x/y offset in output pixels, all
//!    about the layer centre, resolved in ONE inverse-mapped bilinear
//!    resample so a scaled+rotated layer is not resampled twice.
//! 7. **Opacity** — multiplies the layer alpha.
//! 8. **Blend** — the layer is combined with everything below it using its
//!    blend mode, then composited with straight (non-premultiplied) alpha:
//!    `out = base·(1−a) + blend(layer, base)·a`.
//!
//! (Milestone 2 numbered these 1–7; effects are the new step 3 and everything
//! after it shifted by one. The ORDER is unchanged — nothing that already
//! rendered renders differently.)
//!
//! Divergence from the current ffmpeg graph, deliberate and flagged for
//! milestone 3 (see engine-rs/README.md):
//!
//! - ffmpeg.ts applies the `transform` effect's scale/rotation BEFORE the fit
//!   scale, which makes `scale` a near no-op (fitting undoes it). Here the
//!   transform happens AFTER the fit, the After Effects semantic, so scale
//!   actually scales. The TS side never sends `transform` to this service
//!   today (it falls back to ffmpeg for any fx), so nothing regresses.
//! - ffmpeg.ts wires `[composite][layer]blend=…`, making the composite
//!   ffmpeg's *top* input and the new layer its *bottom* — inverted for the
//!   asymmetric modes (overlay et al.). Here the layer is the top, as
//!   Photoshop/AE define it.
//!
//! # Colour
//!
//! Compositing is done on straight-alpha 8-bit RGBA (sources arrive as RGB24
//! from swscale, alpha 255). The ffmpeg path composites in YUV and converts
//! once at the end, so the two agree to within colour-conversion rounding —
//! parity is therefore measured as mean absolute channel error, not bytes
//! (tests/compose.rs states the tolerance and where it comes from).

use anyhow::{bail, ensure, Result};
use serde::Deserialize;
use std::path::Path;

use crate::effects::{Effect, EffectSpec};
use crate::resources::Resources;
use crate::{DecoderPool, RgbFrame};

/* -------------------------------------------------------------------------- */
/* Images                                                                     */
/* -------------------------------------------------------------------------- */

/// Straight-alpha 8-bit RGBA, tightly packed, row-major.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RgbaImage {
    pub width: u32,
    pub height: u32,
    /// `width * height * 4` bytes, R,G,B,A.
    pub data: Vec<u8>,
}

impl RgbaImage {
    /// A fully transparent image.
    pub fn transparent(width: u32, height: u32) -> Self {
        Self {
            width,
            height,
            data: vec![0; (width as usize) * (height as usize) * 4],
        }
    }

    /// An image filled with one colour.
    pub fn filled(width: u32, height: u32, px: [u8; 4]) -> Self {
        let mut data = Vec::with_capacity((width as usize) * (height as usize) * 4);
        for _ in 0..(width as usize) * (height as usize) {
            data.extend_from_slice(&px);
        }
        Self {
            width,
            height,
            data,
        }
    }

    /// Adopt a decoded RGB24 frame, opaque.
    pub fn from_rgb(frame: &RgbFrame) -> Self {
        let count = (frame.width as usize) * (frame.height as usize);
        let mut data = Vec::with_capacity(count * 4);
        for i in 0..count {
            data.extend_from_slice(&frame.data[i * 3..i * 3 + 3]);
            data.push(255);
        }
        Self {
            width: frame.width,
            height: frame.height,
            data,
        }
    }

    /// Drop alpha into a tightly packed RGB24 frame (the wire format).
    pub fn into_rgb(self) -> RgbFrame {
        let count = (self.width as usize) * (self.height as usize);
        let mut data = Vec::with_capacity(count * 3);
        for i in 0..count {
            data.extend_from_slice(&self.data[i * 4..i * 4 + 3]);
        }
        RgbFrame {
            width: self.width,
            height: self.height,
            data,
        }
    }

    #[inline]
    fn offset(&self, x: u32, y: u32) -> usize {
        ((y as usize) * (self.width as usize) + (x as usize)) * 4
    }

    /// Pixel at `(x, y)`; panics out of bounds (internal callers clamp).
    #[inline]
    pub fn pixel(&self, x: u32, y: u32) -> [u8; 4] {
        let o = self.offset(x, y);
        [
            self.data[o],
            self.data[o + 1],
            self.data[o + 2],
            self.data[o + 3],
        ]
    }

    /// Pixel at a byte offset (hot loops hoist the offset arithmetic).
    #[inline]
    fn pixel_at(&self, o: usize) -> [u8; 4] {
        [
            self.data[o],
            self.data[o + 1],
            self.data[o + 2],
            self.data[o + 3],
        ]
    }

    #[inline]
    pub fn set_pixel(&mut self, x: u32, y: u32, px: [u8; 4]) {
        let o = self.offset(x, y);
        self.data[o..o + 4].copy_from_slice(&px);
    }

    #[inline]
    pub fn alpha(&self, x: u32, y: u32) -> u8 {
        self.data[self.offset(x, y) + 3]
    }
}

/* -------------------------------------------------------------------------- */
/* Blend modes                                                                */
/* -------------------------------------------------------------------------- */

/// Blend modes, named as the `.sangam` document names them (Doc 01 §4.10).
///
/// The math mirrors ffmpeg's `blend` filter (libavfilter/vf_blend.c,
/// `DEFINE_BLEND8`) on 0-255 channels, **including its integer truncation**,
/// so a mode computed here and the same mode computed by the export path
/// agree. `A` is the top layer (the new layer), `B` the bottom (everything
/// composited below it).
///
/// | mode | ffmpeg `all_mode` | formula (A = layer, B = base) |
/// |---|---|---|
/// | `normal` | — (uses `overlay`) | `A` |
/// | `multiply` | `multiply` | `A·B/255` |
/// | `screen` | `screen` | `255 − (255−A)(255−B)/255` |
/// | `overlay` | `overlay` | `A < 128 ? 2·(A·B/255) : 255 − 2·((255−A)(255−B)/255)` |
/// | `darken` | `darken` | `min(A, B)` |
/// | `lighten` | `lighten` | `max(A, B)` |
/// | `difference` | `difference` | `abs(A − B)` |
/// | `add` | `addition` | `min(255, A + B)` |
/// | `exclusion` | `exclusion` | `A + B − 2·A·B/255` |
/// | `subtract` | `subtract` | `max(0, A − B)` |
///
/// To add a mode: add a variant, its arm in [`blend_channel`], its name in
/// [`BlendMode::parse`], and a hand-computed case in tests/compose.rs. Modes
/// not listed here fall back to `normal` on the wire only if the caller asks
/// for that explicitly — an unknown name is an error, never a silent normal.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum BlendMode {
    #[default]
    Normal,
    Multiply,
    Screen,
    Overlay,
    Darken,
    Lighten,
    Difference,
    Add,
    Exclusion,
    Subtract,
}

impl BlendMode {
    /// Every mode this build implements, in table order — what the
    /// `capabilities` request reports, so a client never has to guess.
    pub const ALL: [Self; 10] = [
        Self::Normal,
        Self::Multiply,
        Self::Screen,
        Self::Overlay,
        Self::Darken,
        Self::Lighten,
        Self::Difference,
        Self::Add,
        Self::Exclusion,
        Self::Subtract,
    ];

    /// Parse a wire name. Accepts the document's names and ffmpeg's aliases
    /// (`addition` for `add`) so either vocabulary works.
    pub fn parse(name: &str) -> Option<Self> {
        Some(match name {
            "normal" => Self::Normal,
            "multiply" => Self::Multiply,
            "screen" => Self::Screen,
            "overlay" => Self::Overlay,
            "darken" => Self::Darken,
            "lighten" => Self::Lighten,
            "difference" => Self::Difference,
            "add" | "addition" => Self::Add,
            "exclusion" => Self::Exclusion,
            "subtract" => Self::Subtract,
            _ => return None,
        })
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Normal => "normal",
            Self::Multiply => "multiply",
            Self::Screen => "screen",
            Self::Overlay => "overlay",
            Self::Darken => "darken",
            Self::Lighten => "lighten",
            Self::Difference => "difference",
            Self::Add => "add",
            Self::Exclusion => "exclusion",
            Self::Subtract => "subtract",
        }
    }
}

/// One channel of a blend, ffmpeg `vf_blend` arithmetic. `a` = top (layer),
/// `b` = bottom (base). Integer division truncates exactly as the C macros do.
#[inline]
pub fn blend_channel(mode: BlendMode, a: u8, b: u8) -> u8 {
    let (a, b) = (i32::from(a), i32::from(b));
    let v = match mode {
        BlendMode::Normal => a,
        BlendMode::Multiply => (a * b) / 255,
        BlendMode::Screen => 255 - ((255 - a) * (255 - b)) / 255,
        BlendMode::Overlay => {
            if a < 128 {
                2 * ((a * b) / 255)
            } else {
                255 - 2 * (((255 - a) * (255 - b)) / 255)
            }
        }
        BlendMode::Darken => a.min(b),
        BlendMode::Lighten => a.max(b),
        BlendMode::Difference => (a - b).abs(),
        BlendMode::Add => (a + b).min(255),
        BlendMode::Exclusion => a + b - 2 * a * b / 255,
        BlendMode::Subtract => (a - b).max(0),
    };
    v.clamp(0, 255) as u8
}

/* -------------------------------------------------------------------------- */
/* Layer description                                                          */
/* -------------------------------------------------------------------------- */

/// Rect crop + rounded-corner mask, mirroring `CropParams` in the format.
/// `left/top/right/bottom` are fractions of the SOURCE frame; `radius` and
/// `feather` are in OUTPUT pixels (they are applied after the fit scale).
#[derive(Clone, Copy, Debug, Default, PartialEq, Deserialize)]
pub struct Crop {
    #[serde(default)]
    pub left: f64,
    #[serde(default)]
    pub top: f64,
    #[serde(default)]
    pub right: f64,
    #[serde(default)]
    pub bottom: f64,
    #[serde(default)]
    pub radius: f64,
    #[serde(default)]
    pub feather: f64,
}

impl Crop {
    fn is_rect_identity(&self) -> bool {
        self.left <= 0.0 && self.top <= 0.0 && self.right <= 0.0 && self.bottom <= 0.0
    }
}

/// The `transform` effect: placement of the fitted layer in output pixels.
#[derive(Clone, Copy, Debug, PartialEq, Deserialize)]
pub struct Transform {
    /// Horizontal offset from centre, output pixels.
    #[serde(default)]
    pub x: f64,
    /// Vertical offset from centre, output pixels.
    #[serde(default)]
    pub y: f64,
    /// Percent, 100 = fitted size.
    #[serde(default = "one_hundred")]
    pub scale: f64,
    /// Degrees, clockwise (ffmpeg `rotate` convention).
    #[serde(default)]
    pub rotation: f64,
    /// Percent, 100 = opaque.
    #[serde(default = "one_hundred")]
    pub opacity: f64,
}

fn one_hundred() -> f64 {
    100.0
}

impl Default for Transform {
    fn default() -> Self {
        Self {
            x: 0.0,
            y: 0.0,
            scale: 100.0,
            rotation: 0.0,
            opacity: 100.0,
        }
    }
}

impl Transform {
    fn is_identity_geometry(&self) -> bool {
        (self.scale - 100.0).abs() < 1e-9 && self.rotation.abs() < 1e-9
    }
}

/// How step 3 sizes the layer.
///
/// `Contain` is the timeline semantic every clip has had since milestone 2:
/// footage is fitted inside the frame preserving aspect, and the canvas
/// letterboxes. `None` exists for a layer whose pixels are ALREADY the size
/// they should appear at — a shape-layer or title raster, which the TS side
/// composites at its natural size onto a sequence-sized canvas rather than
/// scaling it to fill. Fitting one of those would blow a 320×200 badge up to
/// the whole frame, so the distinction has to be on the wire; it cannot be
/// inferred from the source dimensions.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Fit {
    #[default]
    Contain,
    None,
}

impl Fit {
    pub fn parse(name: &str) -> Option<Self> {
        match name {
            "contain" => Some(Self::Contain),
            "none" => Some(Self::None),
            _ => None,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Contain => "contain",
            Self::None => "none",
        }
    }
}

/// One layer of a composition: an already-decoded source frame plus how it is
/// placed. Decoding is the caller's job so the compositor stays testable
/// without media (and so a GPU implementation can take textures instead).
#[derive(Clone, Debug)]
pub struct Layer {
    pub source: RgbaImage,
    pub crop: Option<Crop>,
    /// Applied in order, between the crop and the fit (step 2b).
    pub effects: Vec<Effect>,
    pub fit: Fit,
    pub transform: Transform,
    pub blend: BlendMode,
}

impl Layer {
    pub fn new(source: RgbaImage) -> Self {
        Self {
            source,
            crop: None,
            effects: Vec::new(),
            fit: Fit::Contain,
            transform: Transform::default(),
            blend: BlendMode::Normal,
        }
    }
}

/* -------------------------------------------------------------------------- */
/* Compositor                                                                 */
/* -------------------------------------------------------------------------- */

/// The seam milestone 3 slots a wgpu implementation into: same inputs, same
/// output bytes (within the golden tolerance), different machine underneath.
pub trait Compositor {
    /// Compose `layers` (bottom-up) into one RGB24 frame of `width`×`height`.
    fn compose(&self, width: u32, height: u32, layers: &[Layer]) -> Result<RgbFrame>;
}

/// The CPU reference compositor: scalar, deterministic, no GPU required.
#[derive(Clone, Copy, Debug, Default)]
pub struct CpuCompositor;

impl Compositor for CpuCompositor {
    fn compose(&self, width: u32, height: u32, layers: &[Layer]) -> Result<RgbFrame> {
        ensure!(width > 0 && height > 0, "compose size must be positive");
        ensure!(!layers.is_empty(), "compose needs at least one layer");
        // The ffmpeg path composites onto `color=c=black` — opaque black.
        let mut canvas = RgbaImage::filled(width, height, [0, 0, 0, 255]);
        for layer in layers {
            let prepared = prepare_layer(layer, width, height)?;
            draw_layer(&mut canvas, &prepared, layer);
        }
        Ok(canvas.into_rgb())
    }
}

/// Milestone 3 seam: `--features gpu` will carry the wgpu implementation.
/// Deliberately NOT implemented yet (and no wgpu dependency is added) — this
/// exists so the swap is a type substitution, not a refactor.
#[cfg(feature = "gpu")]
pub mod gpu {
    use super::{Compositor, Layer};
    use crate::RgbFrame;
    use anyhow::{bail, Result};

    /// wgpu compositor — milestone 3.
    #[derive(Clone, Copy, Debug, Default)]
    pub struct GpuCompositor;

    impl Compositor for GpuCompositor {
        fn compose(&self, _width: u32, _height: u32, _layers: &[Layer]) -> Result<RgbFrame> {
            bail!("gpu compositor is a milestone-3 seam and is not implemented yet")
        }
    }
}

/* -------------------------------------------------------------------------- */
/* Geometry helpers                                                           */
/* -------------------------------------------------------------------------- */

/// `av_rescale(a, b, c)` for non-negative inputs: `a * b / c` rounded to
/// nearest (ties away from zero), which is what libavfilter's scale eval uses.
fn rescale_round(a: i64, b: i64, c: i64) -> i64 {
    if c == 0 {
        return 0;
    }
    (a * b + c / 2) / c
}

/// Output size of `scale=box_w:box_h:force_original_aspect_ratio=decrease`
/// for a `src_w`×`src_h` input — libavfilter's `ff_scale_adjust_dimensions`
/// arithmetic, integer for integer, so the fitted layer lands on the same
/// pixel grid as the ffmpeg path.
pub fn fit_dimensions(src_w: u32, src_h: u32, box_w: u32, box_h: u32) -> (u32, u32) {
    if src_w == 0 || src_h == 0 {
        return (box_w.max(1), box_h.max(1));
    }
    let tmp_w = rescale_round(i64::from(box_h), i64::from(src_w), i64::from(src_h));
    let tmp_h = rescale_round(i64::from(box_w), i64::from(src_h), i64::from(src_w));
    let w = tmp_w.min(i64::from(box_w)).max(1) as u32;
    let h = tmp_h.min(i64::from(box_h)).max(1) as u32;
    (w, h)
}

/// The integer crop rect for `crop=iw*W:ih*H:iw*L:ih*T`, clamped inside the
/// source. Fractional pixels TRUNCATE, which is what vf_crop's expression
/// evaluation does.
///
/// One documented divergence: ffmpeg additionally aligns the rect to the
/// chroma subsampling of the working format (`&= ~1` in yuv420p), so a crop
/// landing on an odd pixel can differ by one source pixel from this rect. It
/// is a property of composing in YUV, not of the crop, and it disappears once
/// the pipeline is RGB end to end — the parity tolerance absorbs it meanwhile.
pub fn crop_rect(src_w: u32, src_h: u32, crop: &Crop) -> (u32, u32, u32, u32) {
    if src_w == 0 || src_h == 0 {
        return (0, 0, src_w, src_h);
    }
    let w_frac = (1.0 - crop.left - crop.right).max(0.01);
    let h_frac = (1.0 - crop.top - crop.bottom).max(0.01);
    let x = (((src_w as f64) * crop.left.max(0.0)) as u32).min(src_w - 1);
    let y = (((src_h as f64) * crop.top.max(0.0)) as u32).min(src_h - 1);
    let w = ((((src_w as f64) * w_frac) as u32).max(1)).min(src_w - x);
    let h = ((((src_h as f64) * h_frac) as u32).max(1)).min(src_h - y);
    (x, y, w, h)
}

fn crop_image(src: &RgbaImage, rect: (u32, u32, u32, u32)) -> RgbaImage {
    let (x, y, w, h) = rect;
    let mut out = RgbaImage::transparent(w, h);
    for row in 0..h {
        let so = src.offset(x, y + row);
        let doff = out.offset(0, row);
        out.data[doff..doff + (w as usize) * 4]
            .copy_from_slice(&src.data[so..so + (w as usize) * 4]);
    }
    out
}

/// Bilinear resample to an exact size. Sampling is centre-aligned
/// (`src = (dst + 0.5)·ratio − 0.5`, the swscale convention) and interpolation
/// runs on premultiplied alpha so a masked edge cannot bleed colour.
pub fn resample_bilinear(src: &RgbaImage, dst_w: u32, dst_h: u32) -> RgbaImage {
    if src.width == dst_w && src.height == dst_h {
        return src.clone();
    }
    let mut out = RgbaImage::transparent(dst_w, dst_h);
    let ratio_x = f64::from(src.width) / f64::from(dst_w);
    let ratio_y = f64::from(src.height) / f64::from(dst_h);
    // Column weights are the same for every row — compute them once.
    let cols: Vec<(u32, u32, f64)> = (0..dst_w)
        .map(|dx| {
            let sx = ((f64::from(dx) + 0.5) * ratio_x - 0.5).clamp(0.0, f64::from(src.width) - 1.0);
            let x0 = sx.floor() as u32;
            (x0, (x0 + 1).min(src.width - 1), sx - f64::from(x0))
        })
        .collect();
    for dy in 0..dst_h {
        let sy = ((f64::from(dy) + 0.5) * ratio_y - 0.5).clamp(0.0, f64::from(src.height) - 1.0);
        let y0 = sy.floor() as u32;
        let y1 = (y0 + 1).min(src.height - 1);
        let fy = sy - f64::from(y0);
        let (row0, row1) = (src.offset(0, y0), src.offset(0, y1));
        for (dx, &(x0, x1, fx)) in cols.iter().enumerate() {
            let (o00, o01) = (row0 + x0 as usize * 4, row0 + x1 as usize * 4);
            let (o10, o11) = (row1 + x0 as usize * 4, row1 + x1 as usize * 4);
            let p = [
                src.pixel_at(o00),
                src.pixel_at(o01),
                src.pixel_at(o10),
                src.pixel_at(o11),
            ];
            let w = [
                (1.0 - fx) * (1.0 - fy),
                fx * (1.0 - fy),
                (1.0 - fx) * fy,
                fx * fy,
            ];
            out.set_pixel(dx as u32, dy, mix_premultiplied(&p, &w));
        }
    }
    out
}

/// Bilinear sample treating everything outside the image as transparent —
/// the behaviour a rotated/scaled layer needs at its edges.
fn sample_bilinear_transparent(src: &RgbaImage, x: f64, y: f64) -> [u8; 4] {
    if x < -1.0 || y < -1.0 || x > f64::from(src.width) || y > f64::from(src.height) {
        return [0, 0, 0, 0];
    }
    let x0 = x.floor();
    let y0 = y.floor();
    let fx = x - x0;
    let fy = y - y0;
    let fetch = |ix: f64, iy: f64| -> [u8; 4] {
        if ix < 0.0 || iy < 0.0 || ix >= f64::from(src.width) || iy >= f64::from(src.height) {
            [0, 0, 0, 0]
        } else {
            src.pixel(ix as u32, iy as u32)
        }
    };
    let p = [
        fetch(x0, y0),
        fetch(x0 + 1.0, y0),
        fetch(x0, y0 + 1.0),
        fetch(x0 + 1.0, y0 + 1.0),
    ];
    let w = [
        (1.0 - fx) * (1.0 - fy),
        fx * (1.0 - fy),
        (1.0 - fx) * fy,
        fx * fy,
    ];
    mix_premultiplied(&p, &w)
}

/// Weighted mix of straight-alpha pixels, done in premultiplied space.
fn mix_premultiplied(px: &[[u8; 4]; 4], w: &[f64; 4]) -> [u8; 4] {
    // Fast path: fully opaque neighbourhood (the common case — sources are
    // opaque until a mask runs) needs no premultiply/unpremultiply round trip.
    if px[0][3] == 255 && px[1][3] == 255 && px[2][3] == 255 && px[3][3] == 255 {
        let mut out = [0u8; 4];
        for (c, o) in out.iter_mut().enumerate().take(3) {
            let v = f64::from(px[0][c]) * w[0]
                + f64::from(px[1][c]) * w[1]
                + f64::from(px[2][c]) * w[2]
                + f64::from(px[3][c]) * w[3];
            *o = v.round().clamp(0.0, 255.0) as u8;
        }
        out[3] = 255;
        return out;
    }
    let mut acc = [0.0f64; 4];
    for i in 0..4 {
        let a = f64::from(px[i][3]) / 255.0;
        acc[0] += f64::from(px[i][0]) * a * w[i];
        acc[1] += f64::from(px[i][1]) * a * w[i];
        acc[2] += f64::from(px[i][2]) * a * w[i];
        acc[3] += f64::from(px[i][3]) * w[i];
    }
    if acc[3] <= 0.0 {
        return [0, 0, 0, 0];
    }
    let a = acc[3] / 255.0;
    [
        (acc[0] / a).round().clamp(0.0, 255.0) as u8,
        (acc[1] / a).round().clamp(0.0, 255.0) as u8,
        (acc[2] / a).round().clamp(0.0, 255.0) as u8,
        acc[3].round().clamp(0.0, 255.0) as u8,
    ]
}

/* -------------------------------------------------------------------------- */
/* Masking                                                                    */
/* -------------------------------------------------------------------------- */

/// Zero the alpha outside a rounded rectangle, the exact test the `geq`
/// expression in `roundedMaskSteps()` performs:
///
/// ```text
/// r = min(radius, min(W,H)/2)
/// keep  hypot(max(|X+0.5−W/2| − (W/2−r), 0), max(|Y+0.5−H/2| − (H/2−r), 0)) ≤ r
/// ```
///
/// It is a hard (aliased) mask in both paths — matching ffmpeg matters more
/// than smooth corners here; `feather` is how a soft edge is asked for.
pub fn apply_rounded_mask(img: &mut RgbaImage, radius: f64) {
    if radius <= 0.0 {
        return;
    }
    let w = f64::from(img.width);
    let h = f64::from(img.height);
    let r = radius.min(w.min(h) / 2.0);
    let inner_x = w / 2.0 - r;
    let inner_y = h / 2.0 - r;
    for y in 0..img.height {
        let dy = ((f64::from(y) + 0.5 - h / 2.0).abs() - inner_y).max(0.0);
        for x in 0..img.width {
            let dx = ((f64::from(x) + 0.5 - w / 2.0).abs() - inner_x).max(0.0);
            if dx.hypot(dy) > r {
                let o = img.offset(x, y);
                img.data[o + 3] = 0;
            }
        }
    }
}

/// Grow the image by a transparent margin on every side (the `pad=…:black@0`
/// step that lets a feather roll off across straight edges).
pub fn pad_transparent(img: &RgbaImage, margin: u32) -> RgbaImage {
    if margin == 0 {
        return img.clone();
    }
    let mut out = RgbaImage::transparent(img.width + margin * 2, img.height + margin * 2);
    for y in 0..img.height {
        let so = img.offset(0, y);
        let doff = out.offset(margin, y + margin);
        out.data[doff..doff + (img.width as usize) * 4]
            .copy_from_slice(&img.data[so..so + (img.width as usize) * 4]);
    }
    out
}

/// Separable Gaussian blur of the ALPHA plane only (`gblur=sigma=σ:planes=8`).
/// ffmpeg uses a recursive IIR approximation; this is a truncated FIR kernel
/// at radius 3σ — visually identical, numerically within a couple of levels,
/// which is why feather is excluded from the tight parity gate.
pub fn blur_alpha(img: &mut RgbaImage, sigma: f64) {
    if sigma <= 0.0 {
        return;
    }
    let radius = (sigma * 3.0).ceil().max(1.0) as i32;
    let mut kernel = Vec::with_capacity((radius * 2 + 1) as usize);
    let denom = 2.0 * sigma * sigma;
    let mut sum = 0.0;
    for i in -radius..=radius {
        let v = (-(f64::from(i) * f64::from(i)) / denom).exp();
        kernel.push(v);
        sum += v;
    }
    for k in &mut kernel {
        *k /= sum;
    }

    let (w, h) = (img.width as i32, img.height as i32);
    let alpha_at = |data: &[f64], x: i32, y: i32| -> f64 {
        let cx = x.clamp(0, w - 1);
        let cy = y.clamp(0, h - 1);
        data[(cy * w + cx) as usize]
    };

    let mut plane: Vec<f64> = (0..h)
        .flat_map(|y| (0..w).map(move |x| (x, y)))
        .map(|(x, y)| f64::from(img.alpha(x as u32, y as u32)))
        .collect();

    // Horizontal, then vertical.
    let mut tmp = vec![0.0f64; plane.len()];
    for y in 0..h {
        for x in 0..w {
            let mut acc = 0.0;
            for (i, k) in kernel.iter().enumerate() {
                acc += k * alpha_at(&plane, x + i as i32 - radius, y);
            }
            tmp[(y * w + x) as usize] = acc;
        }
    }
    for y in 0..h {
        for x in 0..w {
            let mut acc = 0.0;
            for (i, k) in kernel.iter().enumerate() {
                acc += k * alpha_at(&tmp, x, y + i as i32 - radius);
            }
            plane[(y * w + x) as usize] = acc;
        }
    }
    for y in 0..h {
        for x in 0..w {
            let o = img.offset(x as u32, y as u32);
            img.data[o + 3] = plane[(y * w + x) as usize].round().clamp(0.0, 255.0) as u8;
        }
    }
}

/* -------------------------------------------------------------------------- */
/* Layer pipeline                                                             */
/* -------------------------------------------------------------------------- */

/// Steps 2–5 + 7 of the evaluation order: crop, effects, fit, mask, opacity.
/// The result is the layer as it would sit centred on the canvas; step 6
/// (transform) happens in [`draw_layer`] so scale/rotation resample once.
fn prepare_layer(layer: &Layer, out_w: u32, out_h: u32) -> Result<RgbaImage> {
    ensure!(
        layer.source.width > 0 && layer.source.height > 0,
        "layer source is empty"
    );

    // 2. rect crop
    let mut cropped = match layer.crop {
        Some(crop) if !crop.is_rect_identity() => {
            let rect = crop_rect(layer.source.width, layer.source.height, &crop);
            crop_image(&layer.source, rect)
        }
        _ => layer.source.clone(),
    };

    // 3. effects, at source resolution, in list order (the TS chain applies
    // them here too — after cropBeforeFit, before fitFilter).
    for effect in &layer.effects {
        effect.apply(&mut cropped);
    }

    // 4. fit
    let mut fitted = match layer.fit {
        Fit::Contain => {
            let (fw, fh) = fit_dimensions(cropped.width, cropped.height, out_w, out_h);
            resample_bilinear(&cropped, fw, fh)
        }
        Fit::None => cropped,
    };

    // 5. rounded corners + feather (output pixels)
    if let Some(crop) = layer.crop {
        apply_rounded_mask(&mut fitted, crop.radius);
        if crop.feather > 0.0 {
            let margin = (crop.feather * 2.0).ceil() as u32;
            let mut padded = pad_transparent(&fitted, margin);
            blur_alpha(&mut padded, crop.feather);
            fitted = padded;
        }
    }

    // 7. opacity
    let opacity = layer.transform.opacity.clamp(0.0, 100.0) / 100.0;
    if opacity < 1.0 {
        for i in 0..(fitted.width as usize) * (fitted.height as usize) {
            let a = f64::from(fitted.data[i * 4 + 3]) * opacity;
            fitted.data[i * 4 + 3] = a.round().clamp(0.0, 255.0) as u8;
        }
    }
    Ok(fitted)
}

/// Steps 6 + 8: place `prepared` on the canvas under the layer's transform
/// and blend mode.
fn draw_layer(canvas: &mut RgbaImage, prepared: &RgbaImage, layer: &Layer) {
    let t = &layer.transform;
    if t.is_identity_geometry() {
        // Fast path: integer placement, no resample. `(int)((W-w)/2 + off)`
        // truncates toward zero exactly like overlay's expression evaluation.
        let ox = ((f64::from(canvas.width) - f64::from(prepared.width)) / 2.0 + t.x) as i64;
        let oy = ((f64::from(canvas.height) - f64::from(prepared.height)) / 2.0 + t.y) as i64;
        for y in 0..prepared.height {
            let cy = oy + i64::from(y);
            if cy < 0 || cy >= i64::from(canvas.height) {
                continue;
            }
            for x in 0..prepared.width {
                let cx = ox + i64::from(x);
                if cx < 0 || cx >= i64::from(canvas.width) {
                    continue;
                }
                let src = prepared.pixel(x, y);
                if src[3] == 0 {
                    continue;
                }
                composite_pixel(canvas, cx as u32, cy as u32, src, layer.blend);
            }
        }
        return;
    }

    // General path: inverse-map every candidate output pixel back into the
    // prepared layer, so scale + rotation cost exactly one bilinear resample.
    let scale = (t.scale / 100.0).max(1e-6);
    let theta = t.rotation.to_radians();
    let (sin, cos) = theta.sin_cos();
    let cx = f64::from(canvas.width) / 2.0 + t.x;
    let cy = f64::from(canvas.height) / 2.0 + t.y;
    let hw = f64::from(prepared.width) / 2.0;
    let hh = f64::from(prepared.height) / 2.0;

    // Bounding box of the transformed layer rect (y down ⇒ +θ is clockwise).
    let mut min_x = f64::MAX;
    let mut min_y = f64::MAX;
    let mut max_x = f64::MIN;
    let mut max_y = f64::MIN;
    for (qx, qy) in [(-hw, -hh), (hw, -hh), (-hw, hh), (hw, hh)] {
        let px = cx + scale * (qx * cos - qy * sin);
        let py = cy + scale * (qx * sin + qy * cos);
        min_x = min_x.min(px);
        min_y = min_y.min(py);
        max_x = max_x.max(px);
        max_y = max_y.max(py);
    }
    let x0 = min_x.floor().max(0.0) as u32;
    let y0 = min_y.floor().max(0.0) as u32;
    let x1 = (max_x.ceil().max(0.0) as u32).min(canvas.width);
    let y1 = (max_y.ceil().max(0.0) as u32).min(canvas.height);

    for py in y0..y1 {
        let dy = f64::from(py) + 0.5 - cy;
        for px in x0..x1 {
            let dx = f64::from(px) + 0.5 - cx;
            // Inverse rotate, inverse scale, back to layer pixel coordinates.
            let qx = (dx * cos + dy * sin) / scale + hw - 0.5;
            let qy = (-dx * sin + dy * cos) / scale + hh - 0.5;
            let src = sample_bilinear_transparent(prepared, qx, qy);
            if src[3] == 0 {
                continue;
            }
            composite_pixel(canvas, px, py, src, layer.blend);
        }
    }
}

/// `out = base·(1−a) + blend(layer, base)·a`, straight alpha, per channel.
#[inline]
fn composite_pixel(canvas: &mut RgbaImage, x: u32, y: u32, src: [u8; 4], mode: BlendMode) {
    // Fast path: opaque source-over is a copy (the bulk of every composite).
    if src[3] == 255 && mode == BlendMode::Normal {
        canvas.set_pixel(x, y, src);
        return;
    }
    let dst = canvas.pixel(x, y);
    let a = f64::from(src[3]) / 255.0;
    let mut out = [0u8; 4];
    for c in 0..3 {
        let blended = f64::from(blend_channel(mode, src[c], dst[c]));
        out[c] = (f64::from(dst[c]) * (1.0 - a) + blended * a)
            .round()
            .clamp(0.0, 255.0) as u8;
    }
    // Canvas alpha: standard source-over union (the canvas starts opaque, so
    // this only matters if a caller composes onto a transparent base).
    let da = f64::from(dst[3]) / 255.0;
    out[3] = ((a + da * (1.0 - a)) * 255.0).round().clamp(0.0, 255.0) as u8;
    canvas.set_pixel(x, y, out);
}

/* -------------------------------------------------------------------------- */
/* Wire format (the `compose` request of the sangam-frames protocol)          */
/* -------------------------------------------------------------------------- */

/// One layer of a `compose` request. Unknown OBJECT fields are ignored on
/// purpose (forward compatibility: an older service must not fail a newer
/// client's request outright). Unknown *values* of a known field — a blend
/// mode, a layer kind, a fit, an effect type — are errors, because those
/// change the picture, and a silently different picture is the failure mode
/// this whole service exists to avoid. A client that needs to know what this
/// build understands asks for it: see the `capabilities` request.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct LayerSpec {
    /// Media path, or the path of a still image when `kind` is `"still"`.
    /// Canonicalized server-side for pool/cache keying.
    pub path: String,
    /// Source time in seconds. Meaningless for a still (which has no time
    /// axis) and therefore optional; a still ignores whatever is sent.
    #[serde(default)]
    pub at: f64,
    /// `"video"` (default) or `"still"`.
    #[serde(default)]
    pub kind: Option<String>,
    /// `"contain"` (default) or `"none"`.
    #[serde(default)]
    pub fit: Option<String>,
    #[serde(default)]
    pub crop: Option<Crop>,
    /// Ordered effects, applied between the crop and the fit.
    #[serde(default)]
    pub effects: Vec<EffectSpec>,
    #[serde(default)]
    pub transform: Option<Transform>,
    /// Blend mode name; omitted or `"normal"` = plain source-over.
    #[serde(default)]
    pub blend: Option<String>,
}

/// Where a layer's pixels come from.
///
/// A still rides the same `path` field as a video — one address for one file —
/// but announces itself with `kind` instead of being sniffed from the
/// extension. Sniffing was rejected twice over: `.png` is a legitimate video
/// source (an image sequence), and a caller that MEANT a still and got a
/// decode would find out as a wrong picture rather than an error.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum LayerKind {
    #[default]
    Video,
    Still,
}

impl LayerKind {
    pub fn parse(name: &str) -> Option<Self> {
        match name {
            "video" => Some(Self::Video),
            "still" => Some(Self::Still),
            _ => None,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Video => "video",
            Self::Still => "still",
        }
    }
}

/// A `compose` request body: output size plus layers, BOTTOM-UP.
#[derive(Clone, Debug, Deserialize)]
pub struct ComposeSpec {
    pub width: u32,
    pub height: u32,
    pub layers: Vec<LayerSpec>,
}

/// Decode every layer of `spec` through `pool` and compose it, using the
/// process-wide LUT/still caches.
///
/// Sources are decoded at full source resolution and downscaled here; a
/// decode-time downscale hint (letting swscale do the first reduction) is a
/// milestone-3 optimisation, not a correctness matter.
pub fn compose_from_pool(
    pool: &DecoderPool,
    spec: &ComposeSpec,
    compositor: &dyn Compositor,
) -> Result<RgbFrame> {
    compose_from_pool_with(pool, spec, compositor, crate::resources::shared())
}

/// As [`compose_from_pool`], with an explicit resource cache (tests that want
/// isolation, and any future caller that owns its own lifetime).
pub fn compose_from_pool_with(
    pool: &DecoderPool,
    spec: &ComposeSpec,
    compositor: &dyn Compositor,
    resources: &Resources,
) -> Result<RgbFrame> {
    ensure!(
        spec.width > 0 && spec.height > 0,
        "compose size must be positive"
    );
    ensure!(!spec.layers.is_empty(), "compose needs at least one layer");
    let mut layers = Vec::with_capacity(spec.layers.len());
    for spec_layer in &spec.layers {
        layers.push(resolve_layer(pool, spec_layer, resources)?);
    }
    compositor.compose(spec.width, spec.height, &layers)
}

/// One wire layer → one renderable [`Layer`]: read the pixels, parse every
/// enumerated field, and fail on anything this build cannot render faithfully.
fn resolve_layer(pool: &DecoderPool, spec: &LayerSpec, resources: &Resources) -> Result<Layer> {
    let kind = match spec.kind.as_deref() {
        None => LayerKind::Video,
        Some(name) => LayerKind::parse(name)
            .ok_or_else(|| anyhow::anyhow!("unknown layer kind \"{name}\" (video, still)"))?,
    };
    let fit = match spec.fit.as_deref() {
        None => Fit::Contain,
        Some(name) => Fit::parse(name)
            .ok_or_else(|| anyhow::anyhow!("unknown fit \"{name}\" (contain, none)"))?,
    };
    let blend = match spec.blend.as_deref() {
        None => BlendMode::Normal,
        Some(name) => {
            BlendMode::parse(name).ok_or_else(|| anyhow::anyhow!("unknown blend mode \"{name}\""))?
        }
    };

    let source = match kind {
        LayerKind::Video => RgbaImage::from_rgb(&pool.frame_at_secs(&spec.path, spec.at, u32::MAX)?),
        LayerKind::Still => {
            let path = Path::new(&spec.path);
            let is_png = path
                .extension()
                .is_some_and(|e| e.eq_ignore_ascii_case("png"));
            if !is_png {
                bail!(
                    "still layer {} is not a .png; only PNG stills carry the straight alpha this \
                     compositor needs (put an opaque still on the video path instead)",
                    spec.path
                );
            }
            // Cheap clone of a cached decode: shape rasters are small and a
            // scrub asks for the same one every frame.
            (*resources.still(path)?).clone()
        }
    };

    let mut effects = Vec::with_capacity(spec.effects.len());
    for effect in &spec.effects {
        effects.push(Effect::parse(effect, &|p| resources.lut(p))?);
    }

    Ok(Layer {
        source,
        crop: spec.crop,
        effects,
        fit,
        transform: spec.transform.unwrap_or_default(),
        blend,
    })
}
