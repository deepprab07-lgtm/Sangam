"""Background removal/blur CLI: python -m sangam_ai.background --input clip.mp4 [...]

AI background removal with NO green screen (Doc 01 §4.6's AI-matte half —
the parametric Ultra Key chroma path lives in the engine, not here). Two
backends behind one pipeline:

  - "model" (guarded, backends/rembg_bg.py): rembg (MIT) driving a BiRefNet
    (MIT) session, per-frame salient-object matte. Import-guarded exactly
    like backends/faster_whisper.py; raises BackendUnavailable with an
    install hint on machines without it. Real inference targets the user's
    RTX 4060-class machine (Doc 03 §1), never this CI container.
    RobustVideoMatting (GPL-3.0) and Ultralytics (AGPL) are banned by the
    Doc 02 §7 license screen and are deliberately not options.
  - "mock" (always available): a deterministic, non-ML stand-in matte — a
    centered soft rectangle (central 60% fully opaque, feathered edge). It
    exists ONLY to exercise the plumbing (frame pipes, compositing, tests,
    agent-loop CI) on any machine; it is honestly labeled backend "mock" in
    the result and must never be presented as a shippable matte.

Both backends emit an 8-bit alpha plane per frame and share the SAME
compositing path: frames are decoded to rgb24 over an ffmpeg pipe, the matte
stream is piped back into a second ffmpeg as gray rawvideo, and ffmpeg
composites via alphamerge (+ gblur/overlay per --mode). Modes:

  - remove: transparent WebM (libvpx-vp9, yuva420p) when --output ends in
    .webm; otherwise the matted subject over --bg-color.
  - blur:   background gaussian-blurred by --blur sigma, subject sharp.
  - color:  subject over a solid --bg-color card.

Same CLI contract as the other AI modules: JSON result on stdout, one-line
{"error":{"code","message"}} on stderr + exit 1 on failure. --estimate-only
never touches ffmpeg beyond the probe (honest time estimates, Doc 01 §4.2).
Non-destructive always: the input file is never overwritten.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import queue
import subprocess
import sys
import threading
import tempfile
import time
from typing import IO, Callable, Sequence

from .backends import BackendUnavailable
from .backends import rembg_bg as model_backend
from .probe import ProbeError, probe_media

MODES = ("remove", "blur", "color")
BACKEND_CHOICES = ("model", "mock")

MatteFn = Callable[[bytes, int, int], bytes]

# Coarse, honest realtime-cost factors: eta_seconds = duration * FACTOR.
# The mock path is bounded by the two ffmpeg passes (decode + vp9/x264
# encode) — timed on the dev container with the small test clip and rounded
# up generously, like enhance.py's constants. The model path adds per-frame
# BiRefNet inference, which dwarfs everything else even on the RTX 4060
# baseline, so its factors are deliberately pessimistic guesses until the
# GPU integration is benchmarked for real.
REALTIME_FACTORS: dict[str, dict[str, float]] = {
    "mock": {"remove": 6.0, "blur": 4.0, "color": 3.0},
}

# Per-frame matting cost in seconds-of-work per second-of-source, by
# (model, device). Rough planning numbers until calibrated on real hardware.
MATTE_FACTORS: dict[tuple[str, str], float] = {
    ("best", "cuda"): 12.0,
    ("best", "cpu"): 60.0,
    ("fast", "cuda"): 2.5,
    ("fast", "cpu"): 8.0,
}
# Decode + composite + encode overhead, roughly realtime-and-a-half.
PIPELINE_OVERHEAD = 1.5

# The auto ladder: quality-first combos, stepping down until the budget fits.
AUTO_LADDER: list[tuple[str, int]] = [("best", 1), ("best", 2), ("best", 3), ("fast", 2), ("fast", 3)]

MATTE_FACTORS_MODELS = frozenset(model for model, _dev in MATTE_FACTORS)


def model_eta_seconds(duration: float, model: str, stride: int, dev: str) -> float:
    matte = MATTE_FACTORS.get((model, dev), MATTE_FACTORS[("best", "cpu")])
    return duration * (PIPELINE_OVERHEAD + matte / max(1, stride))

# Mock matte geometry: central MOCK_COVERAGE of each axis fully opaque,
# alpha feathered linearly to 0 over MOCK_FEATHER_FRAC of the short side.
MOCK_COVERAGE = 0.6
MOCK_FEATHER_FRAC = 0.1

_COLOR_RE = re.compile(r"^(?:0x|#)?([0-9a-fA-F]{6})$")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m sangam_ai.background",
        description="AI background removal / blur / replace — no green screen.",
    )
    parser.add_argument("--input", required=True, help="video file to matte")
    parser.add_argument("--output", "--out", dest="output", required=True, help="output media path")
    # --mode is validated by hand (not argparse choices) so an unknown mode
    # produces the machine-readable error envelope, not argparse usage text.
    parser.add_argument("--mode", required=True, help="remove | blur | color")
    parser.add_argument("--bg-color", default="0x00FF00", help="background color as 0xRRGGBB (remove-to-mp4 and color modes)")
    parser.add_argument("--blur", type=float, default=25.0, help="gaussian sigma for blur mode")
    parser.add_argument(
        "--model",
        default="best",
        help="matting model: best (BiRefNet, highest quality) | fast (u2netp, several times faster)",
    )
    parser.add_argument(
        "--stride",
        type=int,
        default=1,
        help="compute the matte every Nth frame and reuse it in between (2-3 is near-invisible on stable shots)",
    )
    parser.add_argument(
        "--auto-budget",
        type=float,
        default=None,
        help="pick the fastest model/stride whose ETA fits this many seconds (overrides --model/--stride)",
    )
    parser.add_argument(
        "--estimate-only",
        action="store_true",
        help="report an honest ETA without running ffmpeg or writing --output",
    )
    return parser


def _fail(code: str, message: str) -> int:
    print(json.dumps({"error": {"code": code, "message": message}}), file=sys.stderr)
    return 1


def parse_bg_color(value: str) -> tuple[int, int, int]:
    """Parse 0xRRGGBB / #RRGGBB / RRGGBB into an (r, g, b) tuple."""
    match = _COLOR_RE.match(value.strip())
    if match is None:
        raise ValueError(f"bad --bg-color {value!r}: expected 0xRRGGBB")
    raw = match.group(1)
    return int(raw[0:2], 16), int(raw[2:4], 16), int(raw[4:6], 16)


def mock_matte(width: int, height: int) -> bytes:
    """Deterministic centered soft-rectangle alpha plane (row-major, w*h
    bytes): the central 60% of each axis is fully opaque, feathering
    linearly to transparent over 10% of the short side. A plumbing
    stand-in, not a segmentation."""
    feather = max(1.0, MOCK_FEATHER_FRAC * min(width, height))

    def axis(size: int) -> list[float]:
        lo = (1.0 - MOCK_COVERAGE) / 2.0 * size
        hi = size - lo
        factors: list[float] = []
        for i in range(size):
            c = i + 0.5
            if c < lo:
                v = 1.0 - (lo - c) / feather
            elif c > hi:
                v = 1.0 - (c - hi) / feather
            else:
                v = 1.0
            factors.append(min(1.0, max(0.0, v)))
        return factors

    ax = axis(width)
    ay = axis(height)
    plane = bytearray(width * height)
    for y in range(height):
        fy = ay[y]
        row = y * width
        for x in range(width):
            plane[row + x] = round(255 * ax[x] * fy)
    return bytes(plane)


def _probe_fps(path: str) -> str:
    """r_frame_rate of the first video stream as an ffmpeg-ready rational
    string (e.g. "25/1"); falls back to 25 if ffprobe is unhelpful."""
    completed = subprocess.run(
        [
            "ffprobe", "-v", "error", "-select_streams", "v:0",
            "-show_entries", "stream=r_frame_rate", "-of", "csv=p=0", path,
        ],
        capture_output=True, text=True, check=False,
    )
    value = completed.stdout.strip().splitlines()[0].strip() if completed.stdout.strip() else ""
    match = re.match(r"^(\d+)/(\d+)$", value)
    if match and int(match.group(2)) > 0 and int(match.group(1)) > 0:
        return value
    return "25/1"


def _filter_graph(mode: str, transparent: bool, width: int, height: int, fps: str,
                  bg_rgb: tuple[int, int, int], blur_sigma: float) -> str:
    if mode == "remove" and transparent:
        return "[0:v][1:v]alphamerge,format=yuva420p[out]"
    if mode == "blur":
        return (
            f"[0:v]split=2[base][subj];[base]gblur=sigma={blur_sigma:g}[bg];"
            "[subj][1:v]alphamerge[fg];[bg][fg]overlay=format=auto,format=yuv420p[out]"
        )
    # color, and remove composited over a card for non-webm outputs
    color = f"0x{bg_rgb[0]:02X}{bg_rgb[1]:02X}{bg_rgb[2]:02X}"
    return (
        f"color=c={color}:s={width}x{height}:r={fps}[bg];"
        "[0:v][1:v]alphamerge[fg];"
        "[bg][fg]overlay=shortest=1:format=auto,format=yuv420p[out]"
    )


def _writer_cmd(input_path: str, output_path: str, graph: str, width: int, height: int,
                fps: str, transparent: bool, has_audio: bool) -> list[str]:
    cmd = [
        "ffmpeg", "-hide_banner", "-nostdin", "-v", "error", "-y",
        "-i", input_path,
        "-f", "rawvideo", "-pix_fmt", "gray",
        "-video_size", f"{width}x{height}", "-framerate", fps,
        "-i", "pipe:0",
        "-filter_complex", graph,
        "-map", "[out]",
    ]
    if transparent:
        # WebM with a real alpha channel; audio (if any) must be re-encoded
        # for the container (aac cannot be copied into webm).
        cmd += ["-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-b:v", "0", "-crf", "32", "-row-mt", "1"]
        cmd += ["-map", "0:a:0", "-c:a", "libopus", "-b:a", "128k", "-ar", "48000"] if has_audio else ["-an"]
    else:
        cmd += ["-c:v", "libx264", "-crf", "18", "-preset", "medium"]
        cmd += ["-map", "0:a:0", "-c:a", "copy"] if has_audio else ["-an"]
    cmd.append(output_path)
    return cmd


def _read_exact(stream: IO[bytes], n: int) -> bytes:
    buf = bytearray()
    while len(buf) < n:
        chunk = stream.read(n - len(buf))
        if not chunk:
            break
        buf.extend(chunk)
    return bytes(buf)


class PipelineError(RuntimeError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def _run_pipeline(input_path: str, writer_cmd: list[str], matte_fn: MatteFn,
                  width: int, height: int,
                  progress_cb: "Callable[[int], None] | None" = None) -> int:
    """Decode rgb24 frames from `input_path`, feed matte_fn's alpha planes
    into the compositor writer, and return the number of frames processed.
    progress_cb (if given) is called with the running frame count."""
    reader_cmd = [
        "ffmpeg", "-hide_banner", "-nostdin", "-v", "error",
        "-i", input_path,
        "-map", "0:v:0",
        "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
    ]
    frame_size = width * height * 3

    try:
        with tempfile.TemporaryFile() as writer_errs:
            reader = subprocess.Popen(reader_cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
            writer = subprocess.Popen(writer_cmd, stdin=subprocess.PIPE, stderr=writer_errs)
            frames = 0
            assert reader.stdout is not None and writer.stdin is not None

            # Prefetch: a small decode-ahead queue overlaps ffmpeg decode with
            # matte inference instead of strictly alternating them.
            frame_queue: "queue.Queue[bytes | None]" = queue.Queue(maxsize=4)

            def _pump() -> None:
                assert reader.stdout is not None
                while True:
                    chunk = _read_exact(reader.stdout, frame_size)
                    if len(chunk) < frame_size:
                        frame_queue.put(None)  # EOF (truncated tail frame — drop it)
                        return
                    frame_queue.put(chunk)

            pump = threading.Thread(target=_pump, daemon=True)
            pump.start()
            try:
                while True:
                    frame = frame_queue.get()
                    if frame is None:
                        break
                    writer.stdin.write(matte_fn(frame, width, height))
                    frames += 1
                    if progress_cb is not None:
                        progress_cb(frames)
            except BrokenPipeError:
                pass  # writer died early; its stderr tells the story below
            finally:
                try:
                    writer.stdin.close()
                except BrokenPipeError:
                    pass
                reader.stdout.close()
                reader.wait()
                writer_rc = writer.wait()
            if writer_rc != 0:
                writer_errs.seek(0)
                tail = writer_errs.read().decode("utf-8", "replace").strip()[-500:]
                raise PipelineError("background.ffmpeg_failed", f"ffmpeg compositor failed on {input_path}: {tail}")
    except FileNotFoundError as err:
        raise PipelineError("background.no_ffmpeg", "ffmpeg is not on PATH") from err

    if frames == 0:
        raise PipelineError("background.no_frames", f"decoded zero video frames from {input_path}")
    return frames


def run(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)

    if args.mode not in MODES:
        return _fail("background.unknown_mode", f"unknown --mode {args.mode!r}: expected one of {MODES}")
    try:
        bg_rgb = parse_bg_color(args.bg_color)
    except ValueError as err:
        return _fail("background.bad_color", str(err))
    if not args.blur > 0:
        return _fail("background.bad_blur", f"--blur must be a positive sigma, got {args.blur!r}")

    backend_env = os.environ.get("SANGAM_BG_BACKEND")
    if backend_env and backend_env not in BACKEND_CHOICES:
        return _fail(
            "background.unknown_backend",
            f"unknown SANGAM_BG_BACKEND {backend_env!r}: expected one of {BACKEND_CHOICES}",
        )
    model_available, availability = model_backend.availability_detail()
    if backend_env:
        chosen = backend_env
    else:
        chosen = "model" if model_available else "mock"
        print(f"sangam-ai: auto background backend resolved to {chosen} ({availability})", file=sys.stderr)
    backend_label = "rembg" if chosen == "model" else "mock"
    device = model_backend.device() if chosen == "model" else None
    backend_detail = (
        availability
        if chosen == "model"
        else f"mock matte (pipeline test only, NOT a real segmentation) — {availability}"
    )
    if chosen == "model" and device == "cpu":
        backend_detail += f"; {model_backend.cuda_hint()}"

    if args.model not in MATTE_FACTORS_MODELS:
        return _fail("background.unknown_model", f"unknown --model {args.model!r}: expected best | fast")
    if args.stride < 1 or args.stride > 10:
        return _fail("background.bad_stride", f"--stride must be 1..10, got {args.stride}")

    try:
        info = probe_media(args.input)
    except ProbeError as err:
        return _fail(err.code, str(err))
    video_streams = [s for s in info.streams if s.codec_type == "video" and s.width and s.height]
    if not video_streams:
        return _fail("background.no_video", f"{args.input} has no video stream with known dimensions")
    width, height = video_streams[0].width, video_streams[0].height
    assert width is not None and height is not None

    # Resolve model + stride: an auto budget walks the quality ladder and
    # takes the first combo whose ETA fits (or the fastest one, honestly).
    model_choice, stride = args.model, args.stride
    if args.auto_budget is not None and backend_label == "rembg":
        dev = device or "cpu"
        for candidate_model, candidate_stride in AUTO_LADDER:
            if model_eta_seconds(info.duration_seconds, candidate_model, candidate_stride, dev) <= args.auto_budget:
                model_choice, stride = candidate_model, candidate_stride
                break
        else:
            model_choice, stride = AUTO_LADDER[-1]
        print(
            f"sangam-ai: auto budget {args.auto_budget:.0f}s -> model={model_choice} stride={stride}",
            file=sys.stderr,
        )

    if args.estimate_only:
        if backend_label == "rembg":
            eta = model_eta_seconds(info.duration_seconds, model_choice, stride, device or "cpu")
        else:
            eta = info.duration_seconds * REALTIME_FACTORS["mock"][args.mode]
        estimate: dict[str, object] = {
            "etaSeconds": eta,
            "backend": backend_label,
            "mode": args.mode,
            "backendDetail": backend_detail,
            "model": model_choice,
            "stride": stride,
        }
        if device is not None:
            estimate["device"] = device
        print(json.dumps(estimate))
        return 0

    if os.path.realpath(args.output) == os.path.realpath(args.input):
        return _fail("background.output_is_input", "refusing to overwrite the input (non-destructive always)")

    if chosen == "model":
        try:
            matte_fn = model_backend.create_matte_fn(model_choice)
        except BackendUnavailable as err:
            return _fail("backend.unavailable", str(err))
    else:
        static_plane = mock_matte(width, height)
        matte_fn = lambda _frame, _w, _h: static_plane  # noqa: E731 — static by design

    # Stride: matte every Nth frame, reuse the previous alpha in between —
    # backgrounds move little frame-to-frame, so 2-3 is near-invisible on
    # stable shots at a 2-3x speedup.
    if stride > 1:
        base_matte_fn = matte_fn
        stride_state: dict[str, object] = {"count": 0, "plane": b""}

        def matte_fn(frame: bytes, w: int, h: int) -> bytes:  # type: ignore[no-redef]
            idx = int(stride_state["count"])
            stride_state["count"] = idx + 1
            if idx % stride == 0 or not stride_state["plane"]:
                stride_state["plane"] = base_matte_fn(frame, w, h)
            return stride_state["plane"]  # type: ignore[return-value]

    transparent = args.mode == "remove" and args.output.lower().endswith(".webm")
    fps = _probe_fps(args.input)
    graph = _filter_graph(args.mode, transparent, width, height, fps, bg_rgb, args.blur)
    writer_cmd = _writer_cmd(args.input, args.output, graph, width, height, fps, transparent, info.has_audio)

    # Live progress on stderr: one {"progress": 0..1} JSON line every ~24
    # frames (stdout stays reserved for the final result JSON). Total frames
    # estimated from the probed duration and fps.
    fps_num, _, fps_den = fps.partition("/")
    try:
        fps_value = float(fps_num) / float(fps_den or "1")
    except ValueError:
        fps_value = 30.0
    total_frames = max(1, round(info.duration_seconds * fps_value))

    def report_progress(frames_done: int) -> None:
        if frames_done % 24 == 0 or frames_done == total_frames:
            fraction = min(1.0, frames_done / total_frames)
            print(json.dumps({"progress": fraction}), file=sys.stderr, flush=True)

    start = time.monotonic()
    try:
        _run_pipeline(args.input, writer_cmd, matte_fn, width, height, report_progress)
    except PipelineError as err:
        return _fail(err.code, str(err))
    wall = time.monotonic() - start

    result: dict[str, object] = {
        "outputPath": args.output,
        "backend": backend_label,
        "mode": args.mode,
        "backendDetail": backend_detail,
        "model": model_choice,
        "stride": stride,
        "wallSeconds": wall,
        "width": width,
        "height": height,
        "durationSeconds": info.duration_seconds,
    }
    if device is not None:
        result["device"] = device
    print(json.dumps(result))
    return 0


def main() -> int:
    return run()


if __name__ == "__main__":
    sys.exit(main())
