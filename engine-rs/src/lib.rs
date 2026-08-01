//! Sangam Rust engine — milestone 0: the decode hot path.
//!
//! The Phase 0–2 TypeScript renderer spawns one ffmpeg process per frame
//! (seek → decode → scale → PNG). This crate proves the replacement path the
//! "performance release" is built on: a PERSISTENT decoder that opens a media
//! file once and serves frames at arbitrary times without process spawn,
//! container re-probe, or codec re-init.
//!
//! Contract discipline (CLAUDE.md): the `.sangam` document format and the
//! command API do not change — this is machinery underneath. Times are
//! rational; float seconds appear only at the last moment for libav seeks.
//!
//! Determinism/parity: decoding uses the SAME libav libraries the CLI uses,
//! so a decoded+scaled frame here must match the CLI's `ffmpeg -ss T -i F`
//! output byte-for-byte in RGB24 (the parity test in tests/parity.rs holds
//! this to exact equality; scaling uses the bilinear scaler in both paths).

pub mod compose;
pub mod effects;
pub mod pool;
pub mod resources;
pub use compose::{ComposeSpec, Compositor, CpuCompositor};
pub use pool::DecoderPool;

/// Protocol version of the `sangam-frames` stdio service. Bumped when the
/// request or response SHAPE changes; additive optional fields do not bump it.
pub const PROTOCOL_VERSION: u32 = 2;

/// What this build can render, as JSON — the answer to the `capabilities`
/// request.
///
/// # Why this exists
///
/// "Unknown object fields are ignored" is the right forward-compatibility rule
/// for an envelope, and a trap for anything that changes the picture: a client
/// that sends `effects` to a milestone-2 service would get a *composited but
/// ungraded* frame back, with `ok:true` on it. There is no way for the service
/// to notice — the field it must not ignore is the one it has never heard of.
/// The only fix is for the client to ASK first, once per process, and route
/// anything unlisted to the ffmpeg path. That is what this reports.
pub fn capabilities() -> serde_json::Value {
    serde_json::json!({
        "protocol": PROTOCOL_VERSION,
        "requests": ["frame", "compose", "capabilities"],
        "layerKinds": [
            compose::LayerKind::Video.name(),
            compose::LayerKind::Still.name(),
        ],
        "stillFormats": ["png"],
        "fit": [compose::Fit::Contain.name(), compose::Fit::None.name()],
        "blendModes": compose::BlendMode::ALL.map(compose::BlendMode::name),
        "effects": effects::SUPPORTED_EFFECTS,
        "cropReveal": false,
    })
}

use anyhow::{anyhow, Context, Result};
use ffmpeg_next as ffmpeg;
use ffmpeg::format::context::Input;
use ffmpeg::format::Pixel;
use ffmpeg::media::Type;
use ffmpeg::software::scaling::{context::Context as Scaler, flag::Flags};
use ffmpeg::util::frame::video::Video;

/// Exact rational seconds, mirroring the .sangam wire format.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RationalTime {
    pub num: i64,
    pub den: i64,
}

impl RationalTime {
    pub fn seconds(self) -> f64 {
        self.num as f64 / self.den as f64
    }
}

/// A decoded RGB24 frame.
pub struct RgbFrame {
    pub width: u32,
    pub height: u32,
    /// Tightly packed RGB24, row-major (stride removed).
    pub data: Vec<u8>,
}

/// A persistent decoder for one media file: demuxer + codec stay open across
/// frame requests. This is the object the future frame server holds per media.
pub struct MediaDecoder {
    input: Input,
    stream_index: usize,
    decoder: ffmpeg::decoder::Video,
    /// Stream time_base for PTS conversion.
    time_base: ffmpeg::Rational,
    /// PTS of the last frame we decoded, in stream time_base ticks. Lets a
    /// request shortly AFTER the current position continue decoding forward
    /// instead of re-seeking to the keyframe and re-decoding the whole GOP —
    /// the case that dominates scrubbing, playback, and export.
    last_pts: Option<i64>,
    /// The frame most recently served, pre-scale. An exact repeat of the same
    /// target (e.g. two pool clients asking for the same time) must be served
    /// from here: that frame has already been consumed from the decoder, and
    /// the sequential path would otherwise return the NEXT frame — a real
    /// off-by-one the milestone-1 concurrency parity test caught.
    last_frame: Option<Video>,
}

impl MediaDecoder {
    pub fn open(path: &str) -> Result<Self> {
        ffmpeg::init().context("ffmpeg init")?;
        let input = ffmpeg::format::input(&path).with_context(|| format!("open {path}"))?;
        let stream = input
            .streams()
            .best(Type::Video)
            .ok_or_else(|| anyhow!("{path} has no video stream"))?;
        let stream_index = stream.index();
        let time_base = stream.time_base();
        let ctx = ffmpeg::codec::context::Context::from_parameters(stream.parameters())
            .context("codec context")?;
        let decoder = ctx.decoder().video().context("open video decoder")?;
        Ok(Self {
            input,
            stream_index,
            decoder,
            time_base,
            last_pts: None,
            last_frame: None,
        })
    }

    /// Decode the frame displayed at time `at` (stream time), scaled to
    /// `out_width` (aspect preserved) in RGB24.
    ///
    /// Seeks to the nearest prior keyframe, then decodes forward until the
    /// first frame whose PTS end covers the target — the same
    /// keyframe-then-roll strategy `ffmpeg -ss` uses for input seeking, which
    /// is what makes CLI parity exact.
    pub fn frame_at(&mut self, at: RationalTime, out_width: u32) -> Result<RgbFrame> {
        let target_ts = (at.seconds() / f64::from(self.time_base)) as i64;

        // Exact-repeat fast path: the target is precisely the PTS of the
        // frame we just served. That frame is already consumed from the
        // decoder, so re-serve the cached copy (decoding forward would
        // wrongly return the next frame; re-seeking would be wasted work).
        if self.last_pts == Some(target_ts) {
            if let Some(frame) = self.last_frame.take() {
                let scaled = self.scale_frame(&frame, out_width);
                self.last_frame = Some(frame);
                return scaled;
            }
        }

        // Sequential fast path: if the target is at-or-after the last decoded
        // frame and within a short forward window, keep decoding from here.
        // Otherwise seek to the keyframe at-or-before the target and roll.
        let forward_window = (3.0 / f64::from(self.time_base)) as i64;
        let sequential = matches!(
            self.last_pts,
            Some(last) if target_ts >= last && target_ts - last <= forward_window
        );
        if !sequential {
            let global_ts = target_ts.rescale(self.time_base, ffmpeg::rescale::TIME_BASE);
            self.input.seek(global_ts, ..global_ts).context("seek")?;
            self.decoder.flush();
        }

        let mut decoded = Video::empty();
        let mut found: Option<Video> = None;

        // Frames the decoder already buffered (sequential path) come first.
        if sequential {
            while self.decoder.receive_frame(&mut decoded).is_ok() {
                let pts = decoded.pts().unwrap_or(0);
                found = Some(decoded.clone());
                if pts >= target_ts {
                    break;
                }
            }
        }
        let already_there = matches!(
            (&found, found.as_ref().and_then(|f| f.pts())),
            (Some(_), Some(pts)) if pts >= target_ts
        );

        'packets: for (stream, packet) in self.input.packets() {
            if already_there {
                break 'packets;
            }
            if stream.index() != self.stream_index {
                continue;
            }
            self.decoder.send_packet(&packet).context("send packet")?;
            while self.decoder.receive_frame(&mut decoded).is_ok() {
                let pts = decoded.pts().unwrap_or(0);
                if pts >= target_ts {
                    found = Some(decoded.clone());
                    break 'packets;
                }
                // Keep the latest pre-target frame so a target between PTS
                // ticks resolves to the frame being displayed at that time.
                found = Some(decoded.clone());
            }
        }
        // Drain the decoder for end-of-stream targets.
        if found.is_none() {
            self.decoder.send_eof().ok();
            while self.decoder.receive_frame(&mut decoded).is_ok() {
                found = Some(decoded.clone());
            }
        }

        let frame = found.ok_or_else(|| anyhow!("no frame decodable at {}s", at.seconds()))?;
        self.last_pts = frame.pts();
        let scaled = self.scale_frame(&frame, out_width);
        self.last_frame = Some(frame);
        scaled
    }

    /// Scale a decoded frame to `out_width` (aspect preserved, capped at
    /// source width) and strip stride padding into tightly packed RGB24.
    fn scale_frame(&self, frame: &Video, out_width: u32) -> Result<RgbFrame> {
        let out_w = out_width.min(frame.width());
        let out_h = ((out_w as u64 * frame.height() as u64) / frame.width() as u64).max(1) as u32;
        // Bilinear to match the CLI parity test's scaler choice exactly.
        let mut scaler = Scaler::get(
            frame.format(),
            frame.width(),
            frame.height(),
            Pixel::RGB24,
            out_w,
            out_h,
            Flags::BILINEAR,
        )
        .context("scaler")?;
        let mut rgb = Video::empty();
        scaler.run(frame, &mut rgb).context("scale")?;

        // Remove stride padding.
        let stride = rgb.stride(0);
        let row_bytes = (out_w * 3) as usize;
        let mut data = Vec::with_capacity(row_bytes * out_h as usize);
        let plane = rgb.data(0);
        for y in 0..out_h as usize {
            let start = y * stride;
            data.extend_from_slice(&plane[start..start + row_bytes]);
        }
        Ok(RgbFrame {
            width: out_w,
            height: out_h,
            data,
        })
    }
}

use ffmpeg::rescale::Rescale;
