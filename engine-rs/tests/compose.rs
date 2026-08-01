//! Milestone 2: the CPU compositor.
//!
//! Three layers of evidence, cheapest first:
//!
//! 1. **Arithmetic** — blend modes against hand-computed values taken from
//!    ffmpeg's `vf_blend` macros, and the fit/crop integer rules against
//!    libavfilter's `ff_scale_adjust_dimensions`.
//! 2. **Geometry** — crop, rounded mask, feather, transform and alpha on
//!    synthetic images where every expected pixel is known by construction.
//! 3. **Parity** — a real two-layer composition (rect crop + rounded corners)
//!    rendered by BOTH this compositor and the ffmpeg filter graph the TS
//!    renderer emits, compared with a mean-absolute-error gate.
//!
//! Run with `cargo test --release` (debug decode is far too slow).

mod common;

use anyhow::{Context, Result};
use common::{media_a, media_c};
use sangam_engine::compose::{
    blend_channel, crop_rect, fit_dimensions, BlendMode, Compositor, CpuCompositor, Crop, Layer,
    RgbaImage, Transform,
};
use sangam_engine::RgbFrame;
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

/* -------------------------------------------------------------------------- */
/* 1. Arithmetic                                                              */
/* -------------------------------------------------------------------------- */

#[test]
fn blend_math_matches_hand_computed_ffmpeg_values() {
    use BlendMode::*;
    // (mode, A = top/layer, B = bottom/base, expected)
    // Values computed by hand from libavfilter/vf_blend.c's DEFINE_BLEND8
    // expressions, integer truncation included.
    let cases: &[(BlendMode, u8, u8, u8)] = &[
        (Normal, 200, 10, 200),
        // 200*100/255 = 78.43 → 78 (truncated)
        (Multiply, 200, 100, 78),
        (Multiply, 255, 137, 137),
        (Multiply, 0, 255, 0),
        // 255 - (55*155)/255 = 255 - 33.4→33 = 222
        (Screen, 200, 100, 222),
        (Screen, 0, 0, 0),
        (Screen, 255, 0, 255),
        // A=100 < 128 → 2*((100*200)/255) = 2*78 = 156
        (Overlay, 100, 200, 156),
        // A=200 ≥ 128 → 255 - 2*((55*155)/255) = 255 - 2*33 = 189
        (Overlay, 200, 100, 189),
        (Darken, 200, 100, 100),
        (Darken, 10, 240, 10),
        (Lighten, 200, 100, 200),
        (Lighten, 10, 240, 240),
        (Difference, 200, 100, 100),
        (Difference, 30, 200, 170),
        (Add, 200, 100, 255),
        (Add, 100, 100, 200),
        // 200 + 100 - 2*200*100/255 = 300 - 40000/255(=156) = 144
        (Exclusion, 200, 100, 144),
        (Subtract, 200, 100, 100),
        (Subtract, 100, 200, 0),
    ];
    for &(mode, a, b, want) in cases {
        assert_eq!(
            blend_channel(mode, a, b),
            want,
            "{} blend of A={a} B={b}",
            mode.name()
        );
    }

    // Every mode must round-trip through its wire name (the table in
    // src/compose.rs is the contract the .sangam blend catalog maps onto).
    for mode in [
        Normal, Multiply, Screen, Overlay, Darken, Lighten, Difference, Add, Exclusion, Subtract,
    ] {
        assert_eq!(BlendMode::parse(mode.name()), Some(mode));
    }
    assert_eq!(BlendMode::parse("addition"), Some(Add)); // ffmpeg alias
    assert_eq!(BlendMode::parse("no_such_mode"), None);
}

#[test]
fn fit_dimensions_matches_scale_force_original_aspect_ratio_decrease() {
    // Identity.
    assert_eq!(fit_dimensions(640, 360, 640, 360), (640, 360));
    // 16:9 source into a 1:1 box → width-limited.
    assert_eq!(fit_dimensions(640, 360, 360, 360), (360, 203));
    // 4:3 source into 16:9 → height-limited (480x360 pillarboxed).
    assert_eq!(fit_dimensions(320, 240, 640, 360), (480, 360));
    // Upscale is allowed by the filter (it only forbids breaking aspect).
    assert_eq!(fit_dimensions(256, 144, 640, 360), (640, 360));
    // Degenerate inputs never produce a zero dimension.
    assert_eq!(fit_dimensions(1, 10_000, 640, 360), (1, 360));
}

#[test]
fn crop_rect_is_the_source_fraction_rect() {
    let crop = Crop {
        left: 0.1,
        top: 0.1,
        right: 0.1,
        bottom: 0.1,
        ..Crop::default()
    };
    assert_eq!(crop_rect(640, 360, &crop), (64, 36, 512, 288));

    // Asymmetric, and clamped inside the source.
    let crop = Crop {
        left: 0.5,
        right: 0.0,
        top: 0.0,
        bottom: 0.25,
        ..Crop::default()
    };
    let (x, y, w, h) = crop_rect(640, 360, &crop);
    assert_eq!((x, y), (320, 0));
    assert_eq!((w, h), (320, 270));
    assert!(x + w <= 640 && y + h <= 360);
}

/* -------------------------------------------------------------------------- */
/* 2. Geometry on synthetic images                                            */
/* -------------------------------------------------------------------------- */

fn solid(w: u32, h: u32, rgb: [u8; 3]) -> RgbaImage {
    RgbaImage::filled(w, h, [rgb[0], rgb[1], rgb[2], 255])
}

fn px(frame: &RgbFrame, x: u32, y: u32) -> [u8; 3] {
    let o = ((y * frame.width + x) * 3) as usize;
    [frame.data[o], frame.data[o + 1], frame.data[o + 2]]
}

#[test]
fn single_full_frame_layer_fills_the_canvas() -> Result<()> {
    let layer = Layer::new(solid(64, 36, [10, 200, 30]));
    let out = CpuCompositor.compose(64, 36, &[layer])?;
    assert_eq!((out.width, out.height), (64, 36));
    assert_eq!(out.data.len(), 64 * 36 * 3);
    for y in [0, 17, 35] {
        for x in [0, 31, 63] {
            assert_eq!(px(&out, x, y), [10, 200, 30], "at {x},{y}");
        }
    }
    Ok(())
}

#[test]
fn narrower_layer_is_letterboxed_over_black() -> Result<()> {
    // 1:1 source into a 2:1 canvas → fits to 40x40, centred, black bars.
    let out = CpuCompositor.compose(80, 40, &[Layer::new(solid(20, 20, [255, 0, 0]))])?;
    assert_eq!(px(&out, 0, 20), [0, 0, 0], "left bar is black");
    assert_eq!(px(&out, 79, 20), [0, 0, 0], "right bar is black");
    assert_eq!(px(&out, 40, 20), [255, 0, 0], "centre is the layer");
    assert_eq!(px(&out, 20, 20), [255, 0, 0], "layer starts at x=20");
    assert_eq!(px(&out, 19, 20), [0, 0, 0], "…and not before");
    Ok(())
}

#[test]
fn rect_crop_selects_the_source_region() -> Result<()> {
    // Left half red, right half blue; crop away the left 50% → all blue.
    let mut src = RgbaImage::transparent(40, 20);
    for y in 0..20 {
        for x in 0..40 {
            let c = if x < 20 { [255, 0, 0, 255] } else { [0, 0, 255, 255] };
            src.set_pixel(x, y, c);
        }
    }
    let mut layer = Layer::new(src);
    layer.crop = Some(Crop {
        left: 0.5,
        ..Crop::default()
    });
    let out = CpuCompositor.compose(20, 20, &[layer])?;
    for x in [0, 10, 19] {
        assert_eq!(px(&out, x, 10), [0, 0, 255], "cropped to the blue half");
    }
    Ok(())
}

#[test]
fn rounded_corners_expose_the_layer_below() -> Result<()> {
    let base = Layer::new(solid(100, 100, [0, 255, 0]));
    let mut top = Layer::new(solid(100, 100, [255, 0, 0]));
    top.crop = Some(Crop {
        radius: 30.0,
        ..Crop::default()
    });
    let out = CpuCompositor.compose(100, 100, &[base, top])?;
    assert_eq!(px(&out, 50, 50), [255, 0, 0], "centre is the top layer");
    assert_eq!(px(&out, 50, 0), [255, 0, 0], "mid-edge stays opaque");
    assert_eq!(px(&out, 0, 0), [0, 255, 0], "corner is masked away");
    assert_eq!(px(&out, 99, 99), [0, 255, 0], "…on every corner");

    // A radius larger than the half-extent clamps to a circle, never inverts.
    let mut top = Layer::new(solid(100, 100, [255, 0, 0]));
    top.crop = Some(Crop {
        radius: 500.0,
        ..Crop::default()
    });
    let out = CpuCompositor.compose(100, 100, &[Layer::new(solid(100, 100, [0, 255, 0])), top])?;
    assert_eq!(px(&out, 50, 50), [255, 0, 0]);
    assert_eq!(px(&out, 2, 2), [0, 255, 0]);
    assert_eq!(px(&out, 50, 1), [255, 0, 0], "circle still touches the edge");
    Ok(())
}

#[test]
fn feather_rolls_alpha_off_across_the_edge() -> Result<()> {
    let base = Layer::new(solid(60, 60, [0, 0, 0]));
    let mut top = Layer::new(solid(60, 60, [255, 255, 255]));
    top.crop = Some(Crop {
        feather: 4.0,
        ..Crop::default()
    });
    let out = CpuCompositor.compose(60, 60, &[base, top])?;
    let centre = px(&out, 30, 30)[0];
    let edge = px(&out, 30, 0)[0];
    let just_in = px(&out, 30, 6)[0];
    assert_eq!(centre, 255, "the interior is untouched by the feather");
    assert!(edge < 200, "the border is faded (got {edge})");
    assert!(
        just_in > edge && just_in <= centre,
        "alpha rises monotonically inward: edge={edge} inner={just_in}"
    );
    Ok(())
}

#[test]
fn transform_scales_rotates_and_fades() -> Result<()> {
    // scale: 50% of a full-frame layer leaves black margins.
    let mut top = Layer::new(solid(100, 100, [255, 0, 0]));
    top.transform = Transform {
        scale: 50.0,
        ..Transform::default()
    };
    let out = CpuCompositor.compose(100, 100, &[Layer::new(solid(100, 100, [0, 0, 0])), top])?;
    assert_eq!(px(&out, 50, 50), [255, 0, 0], "centre is the scaled layer");
    assert_eq!(px(&out, 5, 50), [0, 0, 0], "margin is uncovered");
    assert!(px(&out, 30, 50)[0] > 200, "layer spans the middle half");

    // offset: x/y move the layer in output pixels.
    let mut top = Layer::new(solid(20, 20, [255, 0, 0]));
    top.transform = Transform {
        scale: 20.0,
        x: -30.0,
        ..Transform::default()
    };
    let out = CpuCompositor.compose(100, 100, &[Layer::new(solid(100, 100, [0, 0, 0])), top])?;
    assert!(px(&out, 20, 50)[0] > 200, "moved left of centre");
    assert_eq!(px(&out, 50, 50), [0, 0, 0], "centre vacated");

    // rotation: a 45° square covers the canvas centre but vacates the corners
    // its unrotated self covered.
    let mut top = Layer::new(solid(100, 100, [255, 0, 0]));
    top.transform = Transform {
        scale: 60.0,
        rotation: 45.0,
        ..Transform::default()
    };
    let out = CpuCompositor.compose(100, 100, &[Layer::new(solid(100, 100, [0, 0, 0])), top])?;
    assert!(px(&out, 50, 50)[0] > 200, "centre covered");
    assert_eq!(px(&out, 24, 24), [0, 0, 0], "rotated corner is empty");
    assert!(px(&out, 50, 25)[0] > 200, "diamond tip reaches up");

    // opacity: 50% red over black = half-intensity red.
    let mut top = Layer::new(solid(10, 10, [255, 0, 0]));
    top.transform = Transform {
        opacity: 50.0,
        ..Transform::default()
    };
    let out = CpuCompositor.compose(10, 10, &[Layer::new(solid(10, 10, [0, 0, 0])), top])?;
    let v = px(&out, 5, 5)[0];
    assert!((127..=129).contains(&v), "50% over black → ~128, got {v}");
    Ok(())
}

#[test]
fn blend_modes_apply_against_the_layers_below() -> Result<()> {
    let base = solid(8, 8, [100, 100, 100]);
    let top_rgb = [200u8, 50, 255];
    let cases = [
        (BlendMode::Multiply, [78u8, 19, 100]),
        (BlendMode::Screen, [222, 131, 255]),
        (BlendMode::Darken, [100, 50, 100]),
        (BlendMode::Lighten, [200, 100, 255]),
        (BlendMode::Difference, [100, 50, 155]),
        (BlendMode::Add, [255, 150, 255]),
    ];
    for (mode, want) in cases {
        let mut top = Layer::new(solid(8, 8, top_rgb));
        top.blend = mode;
        let out = CpuCompositor.compose(8, 8, &[Layer::new(base.clone()), top])?;
        assert_eq!(px(&out, 4, 4), want, "{} over grey", mode.name());
    }

    // Alpha still gates a blend: 0% opacity multiply changes nothing.
    let mut top = Layer::new(solid(8, 8, top_rgb));
    top.blend = BlendMode::Multiply;
    top.transform = Transform {
        opacity: 0.0,
        ..Transform::default()
    };
    let out = CpuCompositor.compose(8, 8, &[Layer::new(base), top])?;
    assert_eq!(px(&out, 4, 4), [100, 100, 100]);
    Ok(())
}

#[test]
fn empty_and_degenerate_requests_error_rather_than_guess() {
    assert!(CpuCompositor.compose(16, 16, &[]).is_err());
    assert!(CpuCompositor
        .compose(0, 16, &[Layer::new(solid(4, 4, [1, 2, 3]))])
        .is_err());
    assert!(CpuCompositor
        .compose(16, 16, &[Layer::new(RgbaImage::transparent(0, 0))])
        .is_err());
}

/* -------------------------------------------------------------------------- */
/* 3. Parity against the ffmpeg filter graph                                  */
/* -------------------------------------------------------------------------- */

/// The rounded-corner alpha expression `roundedMaskSteps()` emits, verbatim.
fn geq_rounded(radius: f64) -> String {
    format!(
        "format=yuva444p,geq=lum='lum(X,Y)':cb='cb(X,Y)':cr='cr(X,Y)':\
         a='st(0,min({radius:.3},min(W,H)/2));\
         if(lte(hypot(max(abs(X+0.5-W/2)-(W/2-ld(0)),0),max(abs(Y+0.5-H/2)-(H/2-ld(0)),0)),ld(0)),alpha(X,Y),0)'"
    )
}

/// Render the two-layer reference composition with the ffmpeg CLI, using the
/// same filter chain `engine/src/render/ffmpeg.ts` builds:
/// black canvas → per clip `setpts,crop,scale(fit),mask` → centred overlay.
/// `flags` selects the scaler so the test can separate "compositing differs"
/// from "the scaler kernel differs".
fn ffmpeg_reference(
    w: u32,
    h: u32,
    bottom: (&str, f64),
    top: (&str, f64, Crop),
    flags: &str,
) -> Result<Vec<u8>> {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let out = std::env::temp_dir().join(format!(
        "sangam-rs-compose-ref-{}-{}.rgb",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    let (tx, ty) = (top.2.left, top.2.top);
    let (tw, th) = (1.0 - top.2.left - top.2.right, 1.0 - top.2.top - top.2.bottom);
    let fit = format!("scale={w}:{h}:force_original_aspect_ratio=decrease:flags={flags}");
    let graph = format!(
        "[1:v]setpts=PTS-STARTPTS,{fit}[s1];\
         [0:v][s1]overlay=x=(W-w)/2:y=(H-h)/2[o1];\
         [2:v]setpts=PTS-STARTPTS,\
         crop=iw*{tw:.6}:ih*{th:.6}:iw*{tx:.6}:ih*{ty:.6},{fit},{mask}[s2];\
         [o1][s2]overlay=x=(W-w)/2:y=(H-h)/2[out]",
        mask = geq_rounded(top.2.radius),
    );
    let status = Command::new("ffmpeg")
        .args([
            "-hide_banner", "-loglevel", "error", "-y",
            "-sws_flags", flags,
            "-f", "lavfi", "-i", &format!("color=c=black:s={w}x{h}:r=30"),
            "-ss", &format!("{:.6}", bottom.1), "-i", bottom.0,
            "-ss", &format!("{:.6}", top.1), "-i", top.0,
            "-filter_complex", &graph,
            "-map", "[out]",
            "-frames:v", "1",
            "-f", "rawvideo", "-pix_fmt", "rgb24",
            out.to_str().unwrap(),
        ])
        .status()
        .context("run ffmpeg reference")?;
    anyhow::ensure!(status.success(), "ffmpeg reference render failed");
    let data = std::fs::read(&out)?;
    std::fs::remove_file(&out).ok();
    Ok(data)
}

fn mean_abs_error(a: &[u8], b: &[u8]) -> f64 {
    assert_eq!(a.len(), b.len(), "frame sizes differ");
    let sum: u64 = a
        .iter()
        .zip(b)
        .map(|(x, y)| u64::from(x.abs_diff(*y)))
        .sum();
    sum as f64 / a.len() as f64
}

/// Fraction of channel samples differing by more than `t`.
fn fraction_over(a: &[u8], b: &[u8], t: u8) -> f64 {
    let n = a.iter().zip(b).filter(|(x, y)| x.abs_diff(**y) > t).count();
    n as f64 / a.len() as f64
}

#[test]
fn compose_matches_the_ffmpeg_filter_graph_within_tolerance() -> Result<()> {
    let w = 640;
    let h = 360;
    let bottom_path = media_a().to_str().unwrap().to_owned();
    let top_path = media_c().to_str().unwrap().to_owned();
    let crop = Crop {
        left: 0.125,
        top: 0.125,
        right: 0.125,
        bottom: 0.125,
        radius: 60.0,
        feather: 0.0,
    };

    let spec = sangam_engine::compose::ComposeSpec {
        width: w,
        height: h,
        layers: vec![
            sangam_engine::compose::LayerSpec {
                path: bottom_path.clone(),
                at: 1.0,
                crop: None,
                transform: None,
                blend: None,
                ..Default::default()
            },
            sangam_engine::compose::LayerSpec {
                path: top_path.clone(),
                at: 0.5,
                crop: Some(crop),
                transform: None,
                blend: None,
                ..Default::default()
            },
        ],
    };
    let pool = sangam_engine::DecoderPool::default();
    let mine = sangam_engine::compose::compose_from_pool(&pool, &spec, &CpuCompositor)?;
    assert_eq!((mine.width, mine.height), (w, h));

    // The compositor resamples bilinearly, so the honest reference uses the
    // same kernel: this gate measures COMPOSITING (crop rect, fit geometry,
    // mask, placement, colour), not scaler choice.
    let reference = ffmpeg_reference(w, h, (&bottom_path, 1.0), (&top_path, 0.5, crop), "bilinear")?;
    let mae = mean_abs_error(&reference, &mine.data);
    let over8 = fraction_over(&reference, &mine.data, 8);
    println!("compose parity vs ffmpeg (bilinear): MAE {mae:.3}, {:.3}% of channels off by >8", over8 * 100.0);
    // Tolerance rationale: the ffmpeg graph crops/scales/composites in
    // yuv420p and converts to RGB once at the end, while this path converts
    // each source to RGB at full resolution and composites there. Chroma is
    // therefore upsampled at a different point in the pipeline, so exact
    // bytes are impossible; only edges of saturated colour can disagree
    // materially. Doc 02 §9 asks for an SSIM-style tolerance — the same
    // MAE < 4 gate engine/test/rust-frames.test.ts already uses for this
    // comparison, plus a cap on how much of the frame may be visibly off.
    assert!(mae < 4.0, "mean abs error {mae:.3} exceeds tolerance 4.0");
    assert!(
        over8 < 0.05,
        "{:.2}% of channels differ by more than 8 levels",
        over8 * 100.0
    );

    // Geometry cross-check that does not depend on the reference at all: the
    // rounded corner of the (centred, full-width) top layer must show the
    // bottom layer, and the centre must be the top layer.
    let top_only = CpuCompositor.compose(
        w,
        h,
        &[Layer {
            source: RgbaImage::from_rgb(&pool.frame_at_secs(&top_path, 0.5, u32::MAX)?),
            crop: Some(crop),
            effects: Vec::new(),
            fit: sangam_engine::compose::Fit::Contain,
            transform: Transform::default(),
            blend: BlendMode::Normal,
        }],
    )?;
    assert_eq!(px(&top_only, 0, 0), [0, 0, 0], "masked corner is uncovered");
    assert_ne!(px(&top_only, 320, 180), [0, 0, 0], "centre is drawn");

    // Quantify the scaler-kernel difference too, so the number is on record
    // rather than assumed: the renderer uses bicubic at full quality.
    let bicubic = ffmpeg_reference(w, h, (&bottom_path, 1.0), (&top_path, 0.5, crop), "bicubic")?;
    let mae_bicubic = mean_abs_error(&bicubic, &mine.data);
    println!("compose parity vs ffmpeg (bicubic reference): MAE {mae_bicubic:.3}");
    assert!(
        mae_bicubic < 8.0,
        "bicubic-reference MAE {mae_bicubic:.3} exceeds 8.0 — that is a compositing bug, not a kernel difference"
    );
    Ok(())
}

#[test]
fn compose_is_deterministic() -> Result<()> {
    let path = media_a().to_str().unwrap().to_owned();
    let pool = sangam_engine::DecoderPool::default();
    let spec = sangam_engine::compose::ComposeSpec {
        width: 320,
        height: 180,
        layers: vec![sangam_engine::compose::LayerSpec {
            path: path.clone(),
            at: 2.0,
            crop: Some(Crop {
                left: 0.05,
                top: 0.05,
                right: 0.05,
                bottom: 0.05,
                radius: 24.0,
                feather: 3.0,
            }),
            transform: None,
            blend: None,
            ..Default::default()
        }],
    };
    let a = sangam_engine::compose::compose_from_pool(&pool, &spec, &CpuCompositor)?;
    let b = sangam_engine::compose::compose_from_pool(&pool, &spec, &CpuCompositor)?;
    assert_eq!(a.data, b.data, "same request must give the same bytes");
    Ok(())
}

#[test]
fn compose_bench_two_layers() -> Result<()> {
    let bottom = media_a().to_str().unwrap().to_owned();
    let top = media_c().to_str().unwrap().to_owned();
    let pool = sangam_engine::DecoderPool::default();
    let make = |at: f64| sangam_engine::compose::ComposeSpec {
        width: 640,
        height: 360,
        layers: vec![
            sangam_engine::compose::LayerSpec {
                path: bottom.clone(),
                at,
                crop: None,
                transform: None,
                blend: None,
                ..Default::default()
            },
            sangam_engine::compose::LayerSpec {
                path: top.clone(),
                at: at.min(3.5),
                crop: Some(Crop {
                    left: 0.1,
                    top: 0.1,
                    right: 0.1,
                    bottom: 0.1,
                    radius: 40.0,
                    feather: 0.0,
                }),
                transform: None,
                blend: None,
                ..Default::default()
            },
        ],
    };
    // Warm the decoders (one-time open cost stays out of the measurement).
    sangam_engine::compose::compose_from_pool(&pool, &make(0.001), &CpuCompositor)?;

    let n = 30;
    let start = std::time::Instant::now();
    for i in 0..n {
        let at = 0.001 + f64::from(i) * 3.0 / f64::from(n);
        sangam_engine::compose::compose_from_pool(&pool, &make(at), &CpuCompositor)?;
    }
    let per = start.elapsed().as_secs_f64() * 1000.0 / f64::from(n);
    println!("cpu compose 640x360, 2 layers (decode + crop + fit + mask + overlay): {per:.1} ms/frame");

    // Same measurement for the single full-frame layer (the common scrub
    // case): decode + RGBA round trip, no resample, no mask.
    let one = |at: f64| sangam_engine::compose::ComposeSpec {
        width: 640,
        height: 360,
        layers: vec![sangam_engine::compose::LayerSpec {
            path: bottom.clone(),
            at,
            crop: None,
            transform: None,
            blend: None,
            ..Default::default()
        }],
    };
    let start = std::time::Instant::now();
    for i in 0..n {
        let at = 0.001 + f64::from(i) * 3.0 / f64::from(n);
        sangam_engine::compose::compose_from_pool(&pool, &one(at), &CpuCompositor)?;
    }
    let per_one = start.elapsed().as_secs_f64() * 1000.0 / f64::from(n);
    println!("cpu compose 640x360, 1 full-frame layer: {per_one:.1} ms/frame");
    assert!(per_one < 30.0, "single-layer compose too slow: {per_one:.1} ms/frame");
    // The ffmpeg spawn-per-frame path costs ~110 ms for the same picture.
    assert!(per < 60.0, "compose too slow: {per:.1} ms/frame");
    Ok(())
}
