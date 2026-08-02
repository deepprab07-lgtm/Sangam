//! Milestone 3, slice 1: the effect graph and non-video layers.
//!
//! Same three levels of evidence milestone 2 established, cheapest first:
//!
//! 1. **Arithmetic** — every ported routine against values computed by hand
//!    from the C in the ffmpeg filter it reproduces (FFmpeg n6.1.1, the system
//!    libav this crate links): `vf_colortemperature.c`'s `kelvin2rgb`,
//!    `vf_colorbalance.c`'s `get_component`, `vf_eq.c`'s `create_lut`,
//!    `vf_lut3d.c`'s `parse_cube` + `interp_tetrahedral`, and the two rounding
//!    modes that separate them (`lrintf` half-to-even vs float→int truncation).
//! 2. **Behaviour** — on synthetic images where the answer is known by
//!    construction, plus every refusal: an unknown effect type, an unknown
//!    parameter, an unknown layer kind/fit, an exposure ffmpeg itself rejects.
//! 3. **Parity** — real frames through BOTH this compositor and the exact
//!    ffmpeg filter graph `engine/src/render/ffmpeg.ts` emits, gated on mean
//!    absolute error AND on how much of the frame may be visibly off (a mean
//!    alone hides a geometry regression).
//!
//! Run with `cargo test --release`.

mod common;

use anyhow::{Context, Result};
use common::{media_a, media_c};
use sangam_engine::compose::{
    ComposeSpec, Compositor, CpuCompositor, Crop, Fit, Layer, LayerSpec, RgbaImage, Transform,
};
use sangam_engine::effects::{
    eq_lut, get_component, kelvin2rgb, lrintf, ColorBasic, Effect, EffectSpec, Lut3d,
};
use sangam_engine::resources::{load_png_rgba, Resources};
use sangam_engine::{DecoderPool, RgbFrame};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

fn spec(kind: &str, params: serde_json::Value) -> EffectSpec {
    serde_json::from_value(serde_json::json!({ "type": kind, "params": params }))
        .expect("effect spec")
}

fn parse(kind: &str, params: serde_json::Value) -> Result<Effect> {
    let no_luts = |p: &Path| -> Result<std::sync::Arc<Lut3d>> {
        anyhow::bail!("no LUT loader in this test: {}", p.display())
    };
    Effect::parse(&spec(kind, params), &no_luts)
}

fn solid(w: u32, h: u32, rgb: [u8; 3]) -> RgbaImage {
    RgbaImage::filled(w, h, [rgb[0], rgb[1], rgb[2], 255])
}

fn px(frame: &RgbFrame, x: u32, y: u32) -> [u8; 3] {
    let o = ((y * frame.width + x) * 3) as usize;
    [frame.data[o], frame.data[o + 1], frame.data[o + 2]]
}

/// Apply one effect to a single solid colour and read the result back.
fn graded(rgb: [u8; 3], effect: &Effect) -> [u8; 3] {
    let mut img = solid(4, 4, rgb);
    effect.apply(&mut img);
    [img.data[0], img.data[1], img.data[2]]
}

fn scratch(name: &str) -> PathBuf {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let dir = std::env::temp_dir().join(format!("sangam-rs-fx-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("scratch dir");
    dir.join(format!(
        "{}-{}",
        COUNTER.fetch_add(1, Ordering::Relaxed),
        name
    ))
}

fn mean_abs_error(a: &[u8], b: &[u8]) -> f64 {
    assert_eq!(a.len(), b.len(), "frame sizes differ");
    let sum: u64 = a.iter().zip(b).map(|(x, y)| u64::from(x.abs_diff(*y))).sum();
    sum as f64 / a.len() as f64
}

fn fraction_over(a: &[u8], b: &[u8], t: u8) -> f64 {
    let n = a.iter().zip(b).filter(|(x, y)| x.abs_diff(**y) > t).count();
    n as f64 / a.len() as f64
}

/// The gate, both halves of it. MAE alone would let a shifted layer pass on a
/// low-contrast frame; the second number caps how much of the picture may be
/// visibly wrong, which is what a geometry regression moves.
fn assert_within_gate(label: &str, reference: &[u8], mine: &[u8]) {
    let mae = mean_abs_error(reference, mine);
    let over8 = fraction_over(reference, mine, 8);
    println!("{label}: MAE {mae:.3}, {:.3}% of channels off by >8", over8 * 100.0);
    assert!(mae < 4.0, "{label}: mean abs error {mae:.3} exceeds 4.0");
    assert!(
        over8 < 0.05,
        "{label}: {:.2}% of channels differ by more than 8 levels",
        over8 * 100.0
    );
}

/* -------------------------------------------------------------------------- */
/* 1. Arithmetic                                                              */
/* -------------------------------------------------------------------------- */

#[test]
fn kelvin2rgb_matches_the_ffmpeg_curve() {
    // Hand-computed from vf_colortemperature.c's kelvin2rgb(), single
    // precision throughout (every literal there carries an `f` suffix).
    //
    // 6500K: kelvin = 65 <= 66, so r = 1, g = sat(0.39008158*ln(65) - 0.63184144)
    //        = sat(0.39008158*4.17438727 - 0.63184144) = sat(0.996510)
    //        b = sat(0.54320679*ln(55) - 1.19625409)
    //        = sat(0.54320679*4.00733319 - 1.19625409) = sat(0.980557)
    let c = kelvin2rgb(6500.0);
    assert!((c[0] - 1.0).abs() < 1e-6);
    assert!((c[1] - 0.996_510).abs() < 1e-5, "g was {}", c[1]);
    assert!((c[2] - 0.980_557).abs() < 1e-5, "b was {}", c[2]);

    // 3000K (the WARM end of the Sangam slider, temperature = +100): kelvin =
    // 30 <= 66 so r = 1 and blue drops hard —
    // g = sat(0.39008158*ln(30) - 0.63184144) = sat(0.694903)
    // b = sat(0.54320679*ln(20) - 1.19625409) = sat(0.431048)
    let warm = kelvin2rgb(3000.0);
    assert!((warm[0] - 1.0).abs() < 1e-6);
    assert!((warm[1] - 0.694_903).abs() < 1e-5, "g was {}", warm[1]);
    assert!((warm[2] - 0.431_048).abs() < 1e-5, "b was {}", warm[2]);
    assert!(warm[2] < warm[1] && warm[1] < warm[0], "3000K must be warm");

    // 10000K (the COOL end, temperature = -100): kelvin = 100 > 66, so
    // r = sat(1.29293619 * 40^-0.1332047592) = sat(0.790997),
    // g = sat(1.12989086 * 40^-0.0755148492) = sat(0.855179), b = 1.
    let cool = kelvin2rgb(10_000.0);
    assert!((cool[0] - 0.790_997).abs() < 1e-5, "r was {}", cool[0]);
    assert!((cool[1] - 0.855_179).abs() < 1e-5, "g was {}", cool[1]);
    assert!((cool[2] - 1.0).abs() < 1e-6);
    assert!(cool[0] < cool[1] && cool[1] < cool[2], "10000K must be cool");

    // The saturation clamps at the extremes of the option range.
    assert_eq!(kelvin2rgb(1000.0)[2], 0.0, "<=1900K has no blue term");
    assert_eq!(kelvin2rgb(40_000.0)[2], 1.0);

    // And the SLIDER: Sangam maps +100 to 3000K (warm), which is the sign fix
    // recorded in CLAUDE.md. Getting this backwards inverts every graded clip.
    let warm_slider = ColorBasic {
        temperature: 100.0,
        ..ColorBasic::default()
    };
    assert_eq!(warm_slider.kelvin(), 3000.0);
    let cool_slider = ColorBasic {
        temperature: -100.0,
        ..ColorBasic::default()
    };
    assert_eq!(cool_slider.kelvin(), 10_000.0);
    assert_eq!(ColorBasic::default().kelvin(), 6500.0);
}

#[test]
fn color_temperature_truncates_like_av_clip_uint8() {
    // av_clip_uint8() takes an int, so the float→int conversion truncates
    // toward zero BEFORE the clip. At 3000K the blue gain is 0.43081..., so
    // blue 200 → 86.16 → 86, not 87. One level, on every pixel of every warm
    // grade — worth a test of its own.
    let warm = parse("color.basic", serde_json::json!({ "temperature": 100 })).unwrap();
    let out = graded([200, 200, 200], &warm);
    assert_eq!(out[0], 200, "red gain is exactly 1.0 at 3000K");
    assert_eq!(out[2], 86, "blue: trunc(200 * 0.43081) = 86");
    // Green at 3000K: sat(0.39008158*ln(30) - 0.63184144) = 0.694864...
    // trunc(200 * 0.694864) = 138.
    assert_eq!(out[1], 138);
}

#[test]
fn lrintf_rounds_half_to_even() {
    // The default FP rounding mode, which is what colorbalance writes back
    // through. f32::round() rounds half AWAY from zero and would differ on
    // every exact half.
    assert_eq!(lrintf(0.5), 0);
    assert_eq!(lrintf(1.5), 2);
    assert_eq!(lrintf(2.5), 2);
    assert_eq!(lrintf(3.5), 4);
    assert_eq!(lrintf(-0.5), 0);
    assert_eq!(lrintf(-1.5), -2);
    assert_eq!(lrintf(2.4999), 2);
    assert_eq!(lrintf(2.5001), 3);
}

#[test]
fn colorbalance_get_component_matches_hand_computed_values() {
    // get_component(v, l, s, m, h) with a = 4, b = 0.333, scale = 0.7.
    // Only the midtone term is ever non-zero for color.basic's tint.
    //
    // Mid grey: v = 0.5, l = max+min = 1.0, m = 0.3
    //   m *= clip((1.0-0.333)*4 + 0.5) * clip((1-1.0-0.333)*4 + 0.5) * 0.7
    //      = clip(3.168)=1 * clip(-0.832)=0 * 0.7  → 0
    // i.e. l = 1.0 sits at the TOP of the midtone window and gets nothing.
    assert!((get_component(0.5, 1.0, 0.0, 0.3, 0.0) - 0.5).abs() < 1e-6);

    // A darker pixel: v = 0.25, l = 0.5, m = 0.3
    //   m *= clip((0.5-0.333)*4+0.5)=clip(1.168)=1
    //      * clip((1-0.5-0.333)*4+0.5)=clip(1.168)=1
    //      * 0.7  → 0.21
    //   v = 0.25 + 0.21 = 0.46
    assert!(
        (get_component(0.25, 0.5, 0.0, 0.3, 0.0) - 0.46).abs() < 1e-5,
        "got {}",
        get_component(0.25, 0.5, 0.0, 0.3, 0.0)
    );

    // Shadow term at l = 0: s *= clip(0.333*4 + 0.5) = clip(1.832) = 1, *0.7.
    assert!((get_component(0.1, 0.0, 0.5, 0.0, 0.0) - (0.1 + 0.35)).abs() < 1e-5);
    // Highlight term at l = 2: h *= clip((2+0.333-1)*4+0.5) = 1, *0.7.
    assert!((get_component(0.9, 2.0, 0.0, 0.0, 0.5) - 1.0).abs() < 1e-6, "clipped to 1");
    // Everything clips into 0..1.
    assert_eq!(get_component(0.0, 0.5, 0.0, -1.0, 0.0), 0.0);

    // And the slider mapping: tint +100 (magenta) pulls midtone green DOWN.
    let magenta = ColorBasic {
        tint: 100.0,
        ..ColorBasic::default()
    };
    assert!((magenta.gm() - (-0.3)).abs() < 1e-6);
    let green = ColorBasic {
        tint: -50.0,
        ..ColorBasic::default()
    };
    assert!((green.gm() - 0.15).abs() < 1e-6);
}

#[test]
fn eq_lut_truncates_like_create_lut() {
    // create_lut(): v = contrast*(i/255 - 0.5) + 0.5; lut[i] = 256.0 * v,
    // assigned to a uint8_t — a TRUNCATION. The x256 (not x255) is ffmpeg's,
    // and it is why identity is not identity above mid grey.
    let identity = eq_lut(1.0);
    assert_eq!(identity[0], 0, "v = 0 → the <= 0 branch");
    // i = 128: v = 128/255 = 0.50196; 256*0.50196 = 128.50 → 128.
    assert_eq!(identity[128], 128);
    // i = 200: v = 0.78431; 256*0.78431 = 200.78 → 200.
    assert_eq!(identity[200], 200);
    // i = 255: v = 1.0 exactly → the >= 1 branch → 255.
    assert_eq!(identity[255], 255);
    // i = 254: v = 0.99608; 256*0.99608 = 254.99 → 254 (not 255!).
    assert_eq!(identity[254], 254);

    // contrast 1.5: i = 200 → v = 1.5*(0.78431-0.5)+0.5 = 0.92647;
    // 256*0.92647 = 237.17 → 237.
    let punchy = eq_lut(1.5);
    assert_eq!(punchy[200], 237);
    // i = 40 → v = 1.5*(0.15686-0.5)+0.5 = -0.01471 → the <= 0 branch → 0.
    assert_eq!(punchy[40], 0);

    // saturation 0 (Sangam's saturation = -100) flattens chroma to neutral:
    // every entry is 256*0.5 = 128.
    let grey = eq_lut(0.0);
    assert!(grey.iter().all(|&v| v == 128));
}

#[test]
fn cube_parsing_indexes_red_fastest_and_honours_domain() -> Result<()> {
    // A 2x2x2 identity written in .cube order (red varies fastest).
    let text = "\
TITLE \"identity\"
LUT_3D_SIZE 2
0 0 0
1 0 0
0 1 0
1 1 0
0 0 1
1 0 1
0 1 1
1 1 1
";
    let lut = Lut3d::parse_cube(text)?;
    assert_eq!(lut.size(), 2);
    // Corners land where interp_tetrahedral expects them: index r*4+g*2+b.
    assert_eq!(lut.interp_tetrahedral([0.0, 0.0, 0.0]), [0.0, 0.0, 0.0]);
    assert_eq!(lut.interp_tetrahedral([1.0, 0.0, 0.0]), [1.0, 0.0, 0.0]);
    assert_eq!(lut.interp_tetrahedral([0.0, 1.0, 0.0]), [0.0, 1.0, 0.0]);
    assert_eq!(lut.interp_tetrahedral([0.0, 0.0, 1.0]), [0.0, 0.0, 1.0]);

    // If the axes were transposed, an ASYMMETRIC table would give it away —
    // this one maps the red corner to green and nothing else.
    let swapped = Lut3d::parse_cube(
        "LUT_3D_SIZE 2\n0 0 0\n0 1 0\n0 0 0\n0 0 0\n0 0 0\n0 0 0\n0 0 0\n0 0 0\n",
    )?;
    assert_eq!(swapped.interp_tetrahedral([1.0, 0.0, 0.0]), [0.0, 1.0, 0.0]);
    assert_eq!(swapped.interp_tetrahedral([0.0, 1.0, 0.0]), [0.0, 0.0, 0.0]);

    // Refusals: a truncated table, a 1D LUT, junk.
    assert!(Lut3d::parse_cube("LUT_3D_SIZE 2\n0 0 0\n").is_err());
    assert!(Lut3d::parse_cube("LUT_1D_SIZE 4\n0 0 0\n").is_err());
    assert!(Lut3d::parse_cube("LUT_3D_SIZE 2\nnot numbers\n").is_err());
    assert!(Lut3d::parse_cube("0 0 0\n").is_err(), "no size declared");
    Ok(())
}

#[test]
fn tetrahedral_matches_hand_computed_barycentric_weights() -> Result<()> {
    // A 2³ table whose only non-zero entries are the two corners the
    // d.r > d.g > d.b branch mixes, so the weights are readable in the answer:
    //   c = (1-dr)*c000 + (dr-dg)*c100 + (dg-db)*c110 + db*c111
    // c000 = 0, c100 = (1,0,0), c110 = (0,1,0), c111 = (0,0,1).
    let text = "\
LUT_3D_SIZE 2
0 0 0
1 0 0
0 0 0
0 1 0
0 0 0
0 0 0
0 0 0
0 0 1
";
    let lut = Lut3d::parse_cube(text)?;
    // dr = 0.8, dg = 0.5, db = 0.2 → weights (0.2, 0.3, 0.3, 0.2).
    let got = lut.interp_tetrahedral([0.8, 0.5, 0.2]);
    assert!((got[0] - 0.3).abs() < 1e-6, "r weight (dr-dg) was {}", got[0]);
    assert!((got[1] - 0.3).abs() < 1e-6, "g weight (dg-db) was {}", got[1]);
    assert!((got[2] - 0.2).abs() < 1e-6, "b weight (db) was {}", got[2]);

    // The opposite branch (db > dg > dr): (1-db)*c000 + (db-dg)*c001 +
    // (dg-dr)*c011 + dr*c111 — a table that is 0 everywhere except c111
    // therefore returns exactly dr.
    let only_c111 =
        Lut3d::parse_cube("LUT_3D_SIZE 2\n0 0 0\n0 0 0\n0 0 0\n0 0 0\n0 0 0\n0 0 0\n0 0 0\n1 1 1\n")?;
    let got = only_c111.interp_tetrahedral([0.25, 0.5, 0.9]);
    assert!((got[0] - 0.25).abs() < 1e-6, "got {got:?}");
    Ok(())
}

/* -------------------------------------------------------------------------- */
/* 2. Behaviour + refusals                                                    */
/* -------------------------------------------------------------------------- */

#[test]
fn color_basic_does_what_its_sliders_say() -> Result<()> {
    // Saturation -100 collapses chroma to neutral: the two chroma LUTs become
    // a constant 128, so the pixel comes back as its own luma.
    let grey = parse("color.basic", serde_json::json!({ "saturation": -100 }))?;
    let out = graded([200, 60, 40], &grey);
    assert_eq!(out[0], out[1], "greyscale: r == g");
    assert_eq!(out[1], out[2], "greyscale: g == b");
    assert!((90..=115).contains(&out[0]), "roughly the luma, got {out:?}");

    // Contrast pushes a bright pixel brighter and a dark pixel darker, about
    // mid grey, and leaves mid grey alone (within the LUT's own rounding).
    let punchy = parse("color.basic", serde_json::json!({ "contrast": 50 }))?;
    assert!(graded([200, 200, 200], &punchy)[0] > 200);
    assert!(graded([60, 60, 60], &punchy)[0] < 60);
    assert!((graded([128, 128, 128], &punchy)[0] as i32 - 128).abs() <= 2);

    // Exposure is a stop: +1 doubles, -1 halves.
    let up = parse("color.basic", serde_json::json!({ "exposure": 1 }))?;
    assert_eq!(graded([40, 60, 100], &up), [80, 120, 200]);
    let down = parse("color.basic", serde_json::json!({ "exposure": -1 }))?;
    assert_eq!(graded([80, 120, 200], &down), [40, 60, 100]);

    // Temperature: +50 warms (blue falls, red holds), -50 cools.
    let warm = graded([180, 180, 180], &parse("color.basic", serde_json::json!({ "temperature": 50 }))?);
    assert_eq!(warm[0], 180, "red gain stays 1.0 below 6600K");
    assert!(warm[2] < 150, "blue pulled down, got {warm:?}");
    let cool = graded([180, 180, 180], &parse("color.basic", serde_json::json!({ "temperature": -50 }))?);
    assert!(cool[0] < 180 && cool[2] == 180, "cool holds blue, got {cool:?}");

    // Tint: +100 is magenta, which is green DOWN — but colorbalance's midtone
    // window is a function of `l = max + min` (0..2), so its peak sits at
    // l ~ 0.5, i.e. around 25% grey, NOT at 50% grey. That is ffmpeg's own
    // definition and the ffmpeg path behaves identically; it is recorded here
    // so nobody "fixes" it into a divergence.
    let tint = parse("color.basic", serde_json::json!({ "tint": 100 }))?;
    let magenta = graded([64, 64, 64], &tint);
    assert!(magenta[1] < 64, "green pulled down, got {magenta:?}");
    assert_eq!([magenta[0], magenta[2]], [64, 64], "only green moves");
    assert_eq!(
        graded([128, 128, 128], &tint),
        [128, 128, 128],
        "l = 1.0 is above colorbalance's midtone window and gets nothing"
    );

    // Neutral params are a genuine no-op, byte for byte.
    let neutral = parse("color.basic", serde_json::json!({}))?;
    assert_eq!(graded([7, 111, 253], &neutral), [7, 111, 253]);

    // Alpha is never touched by a colour effect.
    let mut img = RgbaImage::filled(4, 4, [200, 60, 40, 77]);
    parse("color.basic", serde_json::json!({ "saturation": -100, "contrast": 40 }))?.apply(&mut img);
    assert!(img.data.chunks_exact(4).all(|p| p[3] == 77));
    Ok(())
}

#[test]
fn an_effect_this_build_cannot_render_is_an_error_never_a_skip() {
    // The whole design depends on the caller being able to ask "can you render
    // this?" and get a truthful answer. A silently dropped effect is a wrong
    // picture with ok:true on it.
    let err = parse("color.curves", serde_json::json!({ "mids": 20 })).unwrap_err();
    let msg = format!("{err}");
    assert!(msg.contains("color.curves"), "{msg}");
    assert!(msg.contains("color.basic"), "the message lists what IS rendered: {msg}");

    for kind in ["key.ultra", "text.basic", "shape.basic", "color.vignette", ""] {
        assert!(parse(kind, serde_json::json!({})).is_err(), "{kind} must be refused");
    }

    // …and so is an unknown PARAMETER of a known type, which is the same
    // failure one level down.
    let err = parse("color.basic", serde_json::json!({ "gamma": 1.2 })).unwrap_err();
    assert!(format!("{err}").contains("gamma"), "{err}");
    assert!(parse("color.lut", serde_json::json!({ "interp": "nearest" })).is_err());

    // An exposure outside vf_exposure.c's own -3..3 range: the ffmpeg path
    // fails on it, so this path must not quietly succeed instead.
    assert!(parse("color.basic", serde_json::json!({ "exposure": 4 })).is_err());
    assert!(parse("color.basic", serde_json::json!({ "exposure": 3 })).is_ok());

    // A non-finite or absent number reads as neutral, exactly like num() in
    // engine/src/render/effects.ts — that is not a silent drop, it is the same
    // rule the TS builder applies.
    assert!(parse("color.basic", serde_json::json!({ "contrast": "loud" })).is_ok());
}

#[test]
fn unknown_layer_kinds_fits_and_blends_are_refused() -> Result<()> {
    let pool = DecoderPool::default();
    let resources = Resources::default();
    let path = media_a().to_str().unwrap().to_owned();
    let base = |mutate: &dyn Fn(&mut LayerSpec)| {
        let mut layer = LayerSpec {
            path: path.clone(),
            at: 1.0,
            ..Default::default()
        };
        mutate(&mut layer);
        ComposeSpec {
            width: 160,
            height: 90,
            layers: vec![layer],
        }
    };
    let run = |s: ComposeSpec| {
        sangam_engine::compose::compose_from_pool_with(&pool, &s, &CpuCompositor, &resources)
    };

    assert!(run(base(&|l| l.kind = Some("photo".into()))).is_err());
    assert!(run(base(&|l| l.fit = Some("cover".into()))).is_err());
    assert!(run(base(&|l| l.blend = Some("vivid_light".into()))).is_err());
    assert!(run(base(&|l| l.effects = vec![spec("color.wheels", serde_json::json!({}))])).is_err());
    // …and the untouched request still renders, so the refusals above are the
    // fields talking and not a broken fixture.
    assert!(run(base(&|_| {})).is_ok());
    Ok(())
}

#[test]
fn still_png_layers_keep_their_alpha_and_their_natural_size() -> Result<()> {
    // A shape-layer raster: a 40x20 red badge with a fully transparent left
    // column and a half-transparent right column, so both alpha behaviours are
    // observable in the composite.
    let path = scratch("badge.png");
    write_badge(&path, 40, 20)?;

    let loaded = load_png_rgba(&path)?;
    assert_eq!((loaded.width, loaded.height), (40, 20));
    assert_eq!(loaded.pixel(0, 10)[3], 0, "left column is transparent");
    assert_eq!(loaded.pixel(39, 10)[3], 128, "right column is half opaque");
    assert_eq!(loaded.pixel(20, 10), [229, 72, 77, 255], "the fill survives");

    // fit:"none" keeps it 40x20 on a 100x60 canvas, centred over green.
    let pool = DecoderPool::default();
    let resources = Resources::default();
    let out = sangam_engine::compose::compose_from_pool_with(
        &pool,
        &ComposeSpec {
            width: 100,
            height: 60,
            layers: vec![
                LayerSpec {
                    path: green_still(100, 60)?.to_str().unwrap().to_owned(),
                    kind: Some("still".into()),
                    ..Default::default()
                },
                LayerSpec {
                    path: path.to_str().unwrap().to_owned(),
                    kind: Some("still".into()),
                    fit: Some("none".into()),
                    ..Default::default()
                },
            ],
        },
        &CpuCompositor,
        &resources,
    )?;
    assert_eq!(px(&out, 50, 30), [229, 72, 77], "badge centre is drawn");
    assert_eq!(px(&out, 5, 30), [0, 255, 0], "outside the badge is the layer below");
    // Badge occupies x = 30..70. Its transparent left column is at x = 30.
    assert_eq!(px(&out, 30, 30), [0, 255, 0], "transparent column shows through");
    let half = px(&out, 69, 30);
    assert!(
        half[0] > 100 && half[1] > 100,
        "half-alpha column blends both, got {half:?}"
    );

    // Without fit:"none" the same raster is blown up to fill the frame — the
    // reason the flag has to be on the wire and cannot be inferred.
    let stretched = sangam_engine::compose::compose_from_pool_with(
        &pool,
        &ComposeSpec {
            width: 100,
            height: 60,
            layers: vec![LayerSpec {
                path: path.to_str().unwrap().to_owned(),
                kind: Some("still".into()),
                ..Default::default()
            }],
        },
        &CpuCompositor,
        &resources,
    )?;
    // 40x20 into a 100x60 box fits to 100x50, so the letterbox is TOP/BOTTOM.
    assert_eq!(px(&stretched, 50, 30), [229, 72, 77]);
    assert_eq!(px(&stretched, 50, 1), [0, 0, 0], "letterboxed, not the badge");

    // A still that is not a PNG is refused rather than guessed at.
    let bad = LayerSpec {
        path: media_a().to_str().unwrap().to_owned(),
        kind: Some("still".into()),
        ..Default::default()
    };
    assert!(sangam_engine::compose::compose_from_pool_with(
        &pool,
        &ComposeSpec {
            width: 32,
            height: 32,
            layers: vec![bad]
        },
        &CpuCompositor,
        &resources,
    )
    .is_err());
    Ok(())
}

#[test]
fn resource_caches_reuse_by_content_and_notice_a_rewrite() -> Result<()> {
    let resources = Resources::default();
    let path = scratch("grade.cube");
    std::fs::write(&path, identity_cube(2))?;
    let first = resources.lut(&path)?;
    let second = resources.lut(&path)?;
    assert!(
        std::sync::Arc::ptr_eq(&first, &second),
        "a second request for the same file must not re-parse it"
    );

    // Rewriting the file behind the same path invalidates the entry — a `.cube`
    // a user re-imports lands on the same name.
    std::thread::sleep(std::time::Duration::from_millis(10));
    std::fs::write(&path, identity_cube(3))?;
    let third = resources.lut(&path)?;
    assert_eq!(third.size(), 3, "the cache served a stale parse");

    assert!(resources.lut(Path::new("/nonexistent/x.cube")).is_err());
    Ok(())
}

/* -------------------------------------------------------------------------- */
/* 3. Parity against the real ffmpeg filter graph                             */
/* -------------------------------------------------------------------------- */

/// One video layer through the chain `engine/src/render/ffmpeg.ts` builds:
/// black canvas → `setpts, <fx>, scale(fit)` → centred overlay. `flags` pins
/// the scaler so this measures the EFFECTS, not the resampler kernel.
fn ffmpeg_layer_reference(w: u32, h: u32, path: &str, at: f64, fx: &[String]) -> Result<Vec<u8>> {
    let out = scratch("ref.rgb");
    let chain = if fx.is_empty() {
        String::new()
    } else {
        format!(",{}", fx.join(","))
    };
    let graph = format!(
        "[1:v]setpts=PTS-STARTPTS{chain},\
         scale={w}:{h}:force_original_aspect_ratio=decrease:flags=bilinear[s1];\
         [0:v][s1]overlay=x=(W-w)/2:y=(H-h)/2[out]"
    );
    let status = Command::new("ffmpeg")
        .args([
            "-hide_banner", "-loglevel", "error", "-y",
            "-sws_flags", "bilinear",
            "-f", "lavfi", "-i", &format!("color=c=black:s={w}x{h}:r=30"),
            "-ss", &format!("{at:.6}"), "-i", path,
            "-filter_complex", &graph,
            "-map", "[out]", "-frames:v", "1",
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

/// The same effects with NO compositing at all: decode, filter, out as RGB24.
/// This isolates the effect ARITHMETIC from the reference graph's
/// yuv420p overlay stage, which is where most of the compositing tolerance
/// goes (milestone 2's README explains that stage). A regression in one shows
/// up here; a regression in the other does not.
fn ffmpeg_filter_only(path: &str, at: f64, fx: &[String]) -> Result<Vec<u8>> {
    let out = scratch("fxonly.rgb");
    let mut args: Vec<String> = vec![
        "-hide_banner".into(), "-loglevel".into(), "error".into(), "-y".into(),
        "-ss".into(), format!("{at:.6}"), "-i".into(), path.into(),
        "-frames:v".into(), "1".into(),
    ];
    if !fx.is_empty() {
        args.push("-vf".into());
        args.push(fx.join(","));
    }
    args.extend([
        "-f".into(), "rawvideo".into(), "-pix_fmt".into(), "rgb24".into(),
        out.to_str().unwrap().into(),
    ]);
    let status = Command::new("ffmpeg")
        .args(&args)
        .status()
        .context("run ffmpeg filter-only reference")?;
    anyhow::ensure!(status.success(), "ffmpeg filter-only render failed");
    let data = std::fs::read(&out)?;
    std::fs::remove_file(&out).ok();
    Ok(data)
}

/// How closely one effect must match the filter it reproduces, in isolation.
enum Gate {
    /// Byte for byte, apart from at most `off_by_one` channels of the frame
    /// that may differ by exactly ONE level. Achievable whenever the filter is
    /// an RGB filter with reproducible arithmetic — which turns out to be most
    /// of them. `off_by_one: 0` is true bitwise equality.
    Exact { off_by_one: usize },
    /// Mean absolute channel error and the cap on how much of the frame may be
    /// visibly off, with the reason it cannot be exact.
    Mae {
        mae: f64,
        over8: f64,
        why: &'static str,
    },
}

#[test]
fn effect_arithmetic_matches_the_filter_in_isolation() -> Result<()> {
    let path = media_a().to_str().unwrap().to_owned();
    let pool = DecoderPool::default();
    let cube = scratch("iso.cube");
    std::fs::write(&cube, teal_orange_cube(17))?;
    let lut_of = |p: &Path| Lut3d::parse_cube(&std::fs::read_to_string(p)?).map(std::sync::Arc::new);

    let cases: Vec<(&str, &str, serde_json::Value, Vec<String>, Gate)> = vec![
        // (label, effect type, params, the filters the TS builder emits, gate)
        (
            "colortemperature",
            "color.basic",
            serde_json::json!({ "temperature": 100 }),
            vec!["colortemperature=temperature=3000".to_owned()],
            Gate::Exact { off_by_one: 0 },
        ),
        (
            "colorbalance",
            "color.basic",
            serde_json::json!({ "tint": 60 }),
            vec!["colorbalance=gm=-0.1800".to_owned()],
            Gate::Exact { off_by_one: 0 },
        ),
        (
            "lut3d tetrahedral",
            "color.lut",
            serde_json::json!({ "path": cube.to_str().unwrap() }),
            vec![format!(
                "lut3d=file='{}':interp=tetrahedral",
                common::filter_path(&cube)
            )],
            // One channel in 691200 lands on an exact f32 tie between two
            // tetrahedron weights and rounds the other way. Bounded, not waved
            // away: the gate is "at most a handful of channels, each off by
            // exactly one level", which no real regression can slip through.
            Gate::Exact { off_by_one: 8 },
        ),
        (
            "exposure",
            "color.basic",
            serde_json::json!({ "exposure": -1.25 }),
            vec!["exposure=exposure=-1.2500".to_owned()],
            Gate::Mae {
                mae: 1.0,
                over8: 0.05,
                why: "vf_exposure accepts only GBRPF32, so ffmpeg must upsample the \
                      decoded 4:2:0 chroma into float while this path already has \
                      swscale's yuv420p->rgb24 result. That conversion ALONE (an \
                      identity `format=gbrpf32`) is the floor printed above; the \
                      exposure arithmetic itself adds nothing measurable to it",
            },
        ),
        (
            "eq (contrast + saturation)",
            "color.basic",
            serde_json::json!({ "contrast": 45, "saturation": -60 }),
            vec!["eq=contrast=1.4500:saturation=0.4000".to_owned()],
            Gate::Mae {
                mae: 2.5,
                over8: 0.02,
                why: "vf_eq is a YUV filter: ffmpeg LUTs the decoded 4:2:0 planes in \
                      place while this path is already RGB and has to convert back \
                      and forth",
            },
        ),
        (
            "all five sliders",
            "color.basic",
            serde_json::json!({ "temperature": 40, "tint": -25, "exposure": 0.5,
                                "contrast": 20, "saturation": -30 }),
            vec![
                "colortemperature=temperature=5100".to_owned(),
                "colorbalance=gm=0.0750".to_owned(),
                "exposure=exposure=0.5000".to_owned(),
                "eq=contrast=1.2000:saturation=0.7000".to_owned(),
            ],
            Gate::Mae {
                mae: 2.5,
                over8: 0.05,
                why: "carries the exposure and eq divergences above",
            },
        ),
    ];

    // The floor every non-RGB filter starts from, measured rather than assumed:
    // swscale's yuv420p -> gbrpf32 chroma upsampling is NOT the same as its
    // yuv420p -> rgb24 upsampling, so simply putting a float filter in the chain
    // moves the picture before any arithmetic happens. `eq` and `exposure`
    // cannot be exact for that reason alone, and this is how much of their
    // divergence is not theirs.
    let plain = RgbaImage::from_rgb(&pool.frame_at_secs(&path, 1.0, u32::MAX)?).into_rgb();
    let converted = ffmpeg_filter_only(&path, 1.0, &["format=gbrpf32".to_owned()])?;
    println!(
        "format-conversion floor (identity `format=gbrpf32`): MAE {:.3}, {:.3}% of channels off by >8",
        mean_abs_error(&converted, &plain.data),
        fraction_over(&converted, &plain.data, 8) * 100.0
    );

    for (label, kind, params, fx, gate) in cases {
        let effect = Effect::parse(&spec(kind, params), &lut_of)?;
        let frame = pool.frame_at_secs(&path, 1.0, u32::MAX)?;
        let mut img = RgbaImage::from_rgb(&frame);
        effect.apply(&mut img);
        let mine = img.into_rgb();
        let reference = ffmpeg_filter_only(&path, 1.0, &fx)?;
        let mae = mean_abs_error(&reference, &mine.data);
        let over8 = fraction_over(&reference, &mine.data, 8);
        match gate {
            Gate::Exact { off_by_one } => {
                let differing = reference
                    .iter()
                    .zip(&mine.data)
                    .filter(|(a, b)| a != b)
                    .count();
                let worst = reference
                    .iter()
                    .zip(&mine.data)
                    .map(|(a, b)| a.abs_diff(*b))
                    .max()
                    .unwrap_or(0);
                println!(
                    "effect-only {label}: {differing} of {} channels differ (worst {worst}), MAE {mae:.5}",
                    reference.len()
                );
                assert!(
                    worst <= u8::from(off_by_one > 0),
                    "{label}: worst channel differs by {worst}, not 0 or 1"
                );
                assert!(
                    differing <= off_by_one,
                    "{label} must match the ffmpeg filter byte for byte \
                     (allowance {off_by_one} channels, {differing} differ)"
                );
            }
            Gate::Mae {
                mae: mae_limit,
                over8: over8_limit,
                why,
            } => {
                println!(
                    "effect-only {label}: MAE {mae:.3}, {:.3}% off by >8 \
                     (gate {mae_limit} / {:.1}%; {why})",
                    over8 * 100.0,
                    over8_limit * 100.0
                );
                assert!(
                    mae < mae_limit,
                    "effect-only {label}: MAE {mae:.3} exceeds {mae_limit}"
                );
                assert!(
                    over8 < over8_limit,
                    "effect-only {label}: {:.2}% of channels off by more than 8",
                    over8 * 100.0
                );
            }
        }
    }
    Ok(())
}

#[test]
fn color_basic_matches_the_ffmpeg_filter_graph_within_tolerance() -> Result<()> {
    let (w, h) = (640u32, 360u32);
    let path = media_a().to_str().unwrap().to_owned();
    let pool = DecoderPool::default();
    let resources = Resources::default();

    // Every slider at once, so each filter sees the previous one's output —
    // the order in colorBasicFilters() is part of what is under test.
    // temperature 40 → kelvin 6500 - 1400 = 5100; tint -25 → gm 0.0750;
    // exposure 0.5; contrast 20 → 1.2000; saturation -30 → 0.7000.
    let params = serde_json::json!({
        "temperature": 40, "tint": -25, "exposure": 0.5,
        "contrast": 20, "saturation": -30
    });
    let fx = vec![
        "colortemperature=temperature=5100".to_owned(),
        "colorbalance=gm=0.0750".to_owned(),
        "exposure=exposure=0.5000".to_owned(),
        "eq=contrast=1.2000:saturation=0.7000".to_owned(),
    ];

    let mine = sangam_engine::compose::compose_from_pool_with(
        &pool,
        &ComposeSpec {
            width: w,
            height: h,
            layers: vec![LayerSpec {
                path: path.clone(),
                at: 1.0,
                effects: vec![spec("color.basic", params)],
                ..Default::default()
            }],
        },
        &CpuCompositor,
        &resources,
    )?;
    let reference = ffmpeg_layer_reference(w, h, &path, 1.0, &fx)?;
    assert_within_gate("color.basic (all five sliders)", &reference, &mine.data);

    // The grade is not a no-op dressed up as parity: the same frame ungraded
    // is far outside the gate.
    let ungraded = sangam_engine::compose::compose_from_pool_with(
        &pool,
        &ComposeSpec {
            width: w,
            height: h,
            layers: vec![LayerSpec {
                path: path.clone(),
                at: 1.0,
                ..Default::default()
            }],
        },
        &CpuCompositor,
        &resources,
    )?;
    let control = mean_abs_error(&reference, &ungraded.data);
    println!("control (ungraded vs graded reference): MAE {control:.3}");
    assert!(control > 15.0, "the grade barely changed the frame: MAE {control:.3}");

    // Each filter alone, so a compensating pair of errors cannot hide.
    for (params, fx) in [
        (
            serde_json::json!({ "temperature": 100 }),
            vec!["colortemperature=temperature=3000".to_owned()],
        ),
        (
            serde_json::json!({ "tint": 60 }),
            vec!["colorbalance=gm=-0.1800".to_owned()],
        ),
        (
            serde_json::json!({ "exposure": -1.25 }),
            vec!["exposure=exposure=-1.2500".to_owned()],
        ),
        (
            serde_json::json!({ "contrast": 45 }),
            vec!["eq=contrast=1.4500".to_owned()],
        ),
        (
            serde_json::json!({ "saturation": -60 }),
            vec!["eq=saturation=0.4000".to_owned()],
        ),
    ] {
        let label = fx[0].clone();
        let mine = sangam_engine::compose::compose_from_pool_with(
            &pool,
            &ComposeSpec {
                width: w,
                height: h,
                layers: vec![LayerSpec {
                    path: path.clone(),
                    at: 2.5,
                    effects: vec![spec("color.basic", params)],
                    ..Default::default()
                }],
            },
            &CpuCompositor,
            &resources,
        )?;
        let reference = ffmpeg_layer_reference(w, h, &path, 2.5, &fx)?;
        assert_within_gate(&label, &reference, &mine.data);
    }
    Ok(())
}

#[test]
fn color_lut_matches_lut3d_tetrahedral_within_tolerance() -> Result<()> {
    let (w, h) = (640u32, 360u32);
    let path = media_a().to_str().unwrap().to_owned();
    let cube = scratch("teal_orange.cube");
    std::fs::write(&cube, teal_orange_cube(17))?;

    let pool = DecoderPool::default();
    let resources = Resources::default();
    let mine = sangam_engine::compose::compose_from_pool_with(
        &pool,
        &ComposeSpec {
            width: w,
            height: h,
            layers: vec![LayerSpec {
                path: path.clone(),
                at: 1.5,
                effects: vec![spec(
                    "color.lut",
                    serde_json::json!({ "path": cube.to_str().unwrap() }),
                )],
                ..Default::default()
            }],
        },
        &CpuCompositor,
        &resources,
    )?;
    let fx = vec![format!(
        "lut3d=file='{}':interp=tetrahedral",
        common::filter_path(&cube)
    )];
    let reference = ffmpeg_layer_reference(w, h, &path, 1.5, &fx)?;
    assert_within_gate("color.lut (17³ .cube, tetrahedral)", &reference, &mine.data);

    // lut3d is an RGB filter and so is this compositor, so unlike `eq` there
    // is no colour-space round trip between them — the agreement should be
    // much tighter than the gate, and saying so pins a regression that would
    // otherwise still "pass".
    let mae = mean_abs_error(&reference, &mine.data);
    assert!(mae < 1.5, "an RGB→RGB filter should agree closely: MAE {mae:.3}");
    Ok(())
}

#[test]
fn still_layer_matches_the_ffmpeg_overlay_within_tolerance() -> Result<()> {
    let (w, h) = (640u32, 360u32);
    let video = media_c().to_str().unwrap().to_owned();
    let badge = scratch("overlay.png");
    write_badge(&badge, 160, 90)?;
    let (dx, dy) = (120.0, -40.0);

    let pool = DecoderPool::default();
    let resources = Resources::default();
    let mine = sangam_engine::compose::compose_from_pool_with(
        &pool,
        &ComposeSpec {
            width: w,
            height: h,
            layers: vec![
                LayerSpec {
                    path: video.clone(),
                    at: 1.0,
                    ..Default::default()
                },
                LayerSpec {
                    path: badge.to_str().unwrap().to_owned(),
                    kind: Some("still".into()),
                    fit: Some("none".into()),
                    transform: Some(Transform {
                        x: dx,
                        y: dy,
                        ..Transform::default()
                    }),
                    ..Default::default()
                },
            ],
        },
        &CpuCompositor,
        &resources,
    )?;

    // The TS graph for a still layer: decode, fit the video, overlay the
    // rgba still at its natural size, centre + offset.
    let out = scratch("still-ref.rgb");
    let graph = format!(
        "[1:v]setpts=PTS-STARTPTS,\
         scale={w}:{h}:force_original_aspect_ratio=decrease:flags=bilinear[s1];\
         [0:v][s1]overlay=x=(W-w)/2:y=(H-h)/2[b];\
         [2:v]format=rgba[s2];\
         [b][s2]overlay=x='(W-w)/2+({dx})':y='(H-h)/2+({dy})':format=auto[out]"
    );
    let status = Command::new("ffmpeg")
        .args([
            "-hide_banner", "-loglevel", "error", "-y",
            "-sws_flags", "bilinear",
            "-f", "lavfi", "-i", &format!("color=c=black:s={w}x{h}:r=30"),
            "-ss", "1.000000", "-i", &video,
            "-i", badge.to_str().unwrap(),
            "-filter_complex", &graph,
            "-map", "[out]", "-frames:v", "1",
            "-f", "rawvideo", "-pix_fmt", "rgb24",
            out.to_str().unwrap(),
        ])
        .status()
        .context("run ffmpeg still reference")?;
    anyhow::ensure!(status.success(), "ffmpeg still reference failed");
    let reference = std::fs::read(&out)?;
    std::fs::remove_file(&out).ok();
    assert_within_gate("still PNG layer (fit:none + offset)", &reference, &mine.data);
    Ok(())
}

#[test]
fn effects_bench() -> Result<()> {
    let path = media_a().to_str().unwrap().to_owned();
    let cube = scratch("bench.cube");
    std::fs::write(&cube, teal_orange_cube(33))?;
    let pool = DecoderPool::default();
    let resources = Resources::default();

    let run = |label: &str, effects: Vec<EffectSpec>| -> Result<f64> {
        let make = |at: f64| ComposeSpec {
            width: 640,
            height: 360,
            layers: vec![LayerSpec {
                path: path.clone(),
                at,
                effects: effects.clone(),
                ..Default::default()
            }],
        };
        // Warm the decoder and the LUT parse.
        sangam_engine::compose::compose_from_pool_with(
            &pool,
            &make(0.001),
            &CpuCompositor,
            &resources,
        )?;
        let n = 30;
        let start = std::time::Instant::now();
        for i in 0..n {
            let at = 0.001 + f64::from(i) * 3.0 / f64::from(n);
            sangam_engine::compose::compose_from_pool_with(
                &pool,
                &make(at),
                &CpuCompositor,
                &resources,
            )?;
        }
        let per = start.elapsed().as_secs_f64() * 1000.0 / f64::from(n);
        println!("cpu compose 640x360, 1 layer, {label}: {per:.1} ms/frame");
        Ok(per)
    };

    let plain = run("no effects", vec![])?;
    let basic = run(
        "color.basic (all five sliders)",
        vec![spec(
            "color.basic",
            serde_json::json!({ "temperature": 40, "tint": -25, "exposure": 0.5,
                                "contrast": 20, "saturation": -30 }),
        )],
    )?;
    let lut = run(
        "color.lut (33³ tetrahedral)",
        vec![spec(
            "color.lut",
            serde_json::json!({ "path": cube.to_str().unwrap() }),
        )],
    )?;
    // The ffmpeg spawn-per-frame path costs ~110 ms for the same picture with
    // no effects at all, so these must stay far under it to be worth having.
    assert!(basic < 60.0, "color.basic too slow: {basic:.1} ms/frame");
    assert!(lut < 60.0, "color.lut too slow: {lut:.1} ms/frame");
    println!("effect overhead: basic +{:.1} ms, lut +{:.1} ms", basic - plain, lut - plain);

    // Stills, which the badge/shape path leans on: cached decode must be free.
    let badge = scratch("bench-badge.png");
    write_badge(&badge, 320, 200)?;
    let still_spec = ComposeSpec {
        width: 640,
        height: 360,
        layers: vec![
            LayerSpec {
                path: path.clone(),
                at: 1.0,
                ..Default::default()
            },
            LayerSpec {
                path: badge.to_str().unwrap().to_owned(),
                kind: Some("still".into()),
                fit: Some("none".into()),
                ..Default::default()
            },
        ],
    };
    sangam_engine::compose::compose_from_pool_with(&pool, &still_spec, &CpuCompositor, &resources)?;
    let n = 30;
    let start = std::time::Instant::now();
    for _ in 0..n {
        sangam_engine::compose::compose_from_pool_with(
            &pool,
            &still_spec,
            &CpuCompositor,
            &resources,
        )?;
    }
    let per = start.elapsed().as_secs_f64() * 1000.0 / f64::from(n);
    println!("cpu compose 640x360, video + cached 320x200 still overlay: {per:.1} ms/frame");
    assert!(per < 40.0, "still overlay too slow: {per:.1} ms/frame");
    Ok(())
}

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

/// A red RGBA badge: fully transparent left column, half-opaque right column,
/// opaque in between — so a composite shows all three alpha behaviours.
fn write_badge(path: &Path, w: u32, h: u32) -> Result<()> {
    let mut data = Vec::with_capacity((w as usize) * (h as usize) * 4);
    for _ in 0..h {
        for x in 0..w {
            let a = if x == 0 {
                0
            } else if x == w - 1 {
                128
            } else {
                255
            };
            // Doc 04's red — the one colour this project actually ships.
            data.extend_from_slice(&[0xE5, 0x48, 0x4D, a]);
        }
    }
    write_png(path, w, h, &data)
}

fn green_still(w: u32, h: u32) -> Result<PathBuf> {
    let path = scratch("green.png");
    let mut data = Vec::with_capacity((w as usize) * (h as usize) * 4);
    for _ in 0..(w as usize) * (h as usize) {
        data.extend_from_slice(&[0, 255, 0, 255]);
    }
    write_png(&path, w, h, &data)?;
    Ok(path)
}

fn write_png(path: &Path, w: u32, h: u32, rgba: &[u8]) -> Result<()> {
    let file = std::fs::File::create(path)?;
    let mut encoder = png::Encoder::new(std::io::BufWriter::new(file), w, h);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    let mut writer = encoder.write_header()?;
    writer.write_image_data(rgba)?;
    Ok(())
}

fn identity_cube(size: usize) -> String {
    cube(size, |r, g, b| [r, g, b])
}

/// A real-looking grade: lift the shadows toward teal, push the highlights
/// toward orange, and add a little contrast. Non-separable, so a transposed
/// axis or a wrong tetrahedron shows up immediately.
fn teal_orange_cube(size: usize) -> String {
    cube(size, |r, g, b| {
        let luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        let s = (luma - 0.5) * 0.25;
        [
            (r + s * 0.8 + 0.02).clamp(0.0, 1.0),
            (g + s * 0.1).clamp(0.0, 1.0),
            (b - s * 0.8 + 0.04).clamp(0.0, 1.0),
        ]
    })
}

fn cube(size: usize, f: impl Fn(f32, f32, f32) -> [f32; 3]) -> String {
    let mut out = format!("TITLE \"test\"\nLUT_3D_SIZE {size}\n");
    let last = (size - 1) as f32;
    // .cube order: red fastest, blue slowest.
    for bi in 0..size {
        for gi in 0..size {
            for ri in 0..size {
                let v = f(ri as f32 / last, gi as f32 / last, bi as f32 / last);
                out.push_str(&format!("{:.6} {:.6} {:.6}\n", v[0], v[1], v[2]));
            }
        }
    }
    out
}

/// Unused-import guard: `Crop`, `Fit` and `Layer` are part of the public shape
/// this milestone extends, and a compile error here is the cheapest possible
/// notice that the extension broke a milestone-2 caller.
#[test]
fn milestone_two_layer_construction_still_compiles() -> Result<()> {
    let mut layer = Layer::new(solid(32, 32, [10, 20, 30]));
    layer.crop = Some(Crop {
        radius: 4.0,
        ..Crop::default()
    });
    assert_eq!(layer.fit, Fit::Contain, "the default must stay the old behaviour");
    assert!(layer.effects.is_empty());
    let out = CpuCompositor.compose(32, 32, &[layer])?;
    assert_eq!(px(&out, 16, 16), [10, 20, 30]);
    Ok(())
}
