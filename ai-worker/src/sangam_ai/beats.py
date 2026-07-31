"""Beat detection CLI: python -m sangam_ai.beats --input clip.wav [...]

CPU backend "energy-flux" (always available, deterministic — no randomness
anywhere in the pipeline):

  1. decode mono PCM at 22050 Hz via an ffmpeg pipe (list-args subprocess,
     never a shell string);
  2. frame it (~46 ms frames / ~11.6 ms hop) and compute a positive
     energy-flux onset-strength curve;
  3. adaptive-threshold peak-pick the onsets (local mean + k*std, with a
     minimum spacing floor set by --max-bpm);
  4. estimate a single global BPM from the inter-onset-interval histogram,
     octave-folding each interval into [--min-bpm, --max-bpm];
  5. snap a fixed-period beat grid anchored on the strongest onset across
     the whole clip.

Same CLI contract as transcribe/silence: JSON on stdout (or --out), one-line
JSON error object on stderr + exit 1 on failure. librosa is used instead
when importable (never installed by this package) — Doc's guardrail on
optional model backends.
"""

from __future__ import annotations

import argparse
import array
import json
import subprocess
import sys
from typing import Sequence

from .backends import librosa_beats as librosa_backend
from .probe import ProbeError, probe_media
from .times import RationalTime, from_seconds

SAMPLE_RATE = 22050
FRAME_SIZE = 1024  # ~46.4 ms at 22050 Hz
HOP_SIZE = 256  # ~11.6 ms at 22050 Hz
HOP_SECONDS = HOP_SIZE / SAMPLE_RATE


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m sangam_ai.beats",
        description="Detect the beat grid of a media file's audio (energy-flux onset picker).",
    )
    parser.add_argument("--input", required=True, help="media file to analyse")
    parser.add_argument("--min-bpm", type=float, default=60.0)
    parser.add_argument("--max-bpm", type=float, default=200.0)
    parser.add_argument("--out", default=None, help="write JSON here instead of stdout")
    return parser


def _fail(code: str, message: str) -> int:
    print(json.dumps({"error": {"code": code, "message": message}}), file=sys.stderr)
    return 1


def _decode_mono_pcm(path: str) -> array.array:
    cmd = [
        "ffmpeg", "-hide_banner", "-nostdin", "-v", "error",
        "-i", path,
        "-ac", "1", "-ar", str(SAMPLE_RATE),
        "-f", "s16le", "-acodec", "pcm_s16le",
        "-",
    ]
    completed = subprocess.run(cmd, capture_output=True, check=False)
    if completed.returncode != 0:
        raise RuntimeError(completed.stderr.decode("utf-8", errors="replace")[-500:])
    samples = array.array("h")
    samples.frombytes(completed.stdout)
    return samples


def onset_strength(samples: array.array) -> list[float]:
    """Positive energy-flux onset curve, one value per hop.

    Uses a prefix sum of squared, normalized samples so each frame's energy
    is an O(1) lookup rather than re-summing FRAME_SIZE samples per hop.
    """
    n = len(samples)
    if n < FRAME_SIZE:
        return []
    prefix = [0.0] * (n + 1)
    acc = 0.0
    for i, s in enumerate(samples):
        v = s / 32768.0
        acc += v * v
        prefix[i + 1] = acc

    energies: list[float] = []
    pos = 0
    while pos + FRAME_SIZE <= n:
        energies.append(prefix[pos + FRAME_SIZE] - prefix[pos])
        pos += HOP_SIZE

    flux = [0.0] * len(energies)
    for k in range(1, len(energies)):
        flux[k] = max(0.0, energies[k] - energies[k - 1])
    return flux


def pick_peaks(flux: Sequence[float], max_bpm: float) -> list[tuple[int, float]]:
    """Adaptive-threshold local maxima, non-max-suppressed to a minimum
    spacing derived from --max-bpm. Returns (frame_index, strength) pairs
    sorted by frame index."""
    n = len(flux)
    if n == 0:
        return []

    half_window = max(1, round(0.2 / HOP_SECONDS))  # ~200 ms adaptive-threshold window
    candidates: list[tuple[float, int]] = []
    for i in range(n):
        lo, hi = max(0, i - half_window), min(n, i + half_window + 1)
        local = flux[lo:hi]
        mean = sum(local) / len(local)
        variance = sum((x - mean) ** 2 for x in local) / len(local)
        threshold = mean + 1.5 * (variance**0.5)
        if flux[i] <= threshold or flux[i] <= 1e-9:
            continue
        lo2, hi2 = max(0, i - 2), min(n, i + 3)
        if flux[i] < max(flux[lo2:hi2]):
            continue  # not a strict local max in its immediate neighbourhood
        candidates.append((flux[i], i))

    if not candidates:
        return []

    min_spacing = max(1, round((60.0 / max_bpm) / HOP_SECONDS))
    candidates.sort(key=lambda c: (-c[0], c[1]))  # strongest first, tie-break by index
    chosen: list[int] = []
    for strength, idx in candidates:
        if all(abs(idx - c) >= min_spacing for c in chosen):
            chosen.append(idx)
    chosen.sort()
    return [(idx, flux[idx]) for idx in chosen]


def estimate_bpm(onset_times: Sequence[float], min_bpm: float, max_bpm: float) -> float:
    if len(onset_times) < 2:
        return (min_bpm + max_bpm) / 2.0

    min_period = 60.0 / max_bpm
    max_period = 60.0 / min_bpm
    periods: list[float] = []
    for a, b in zip(onset_times, onset_times[1:]):
        ioi = b - a
        if ioi <= 0:
            continue
        period = ioi
        while period < min_period:
            period *= 2.0
        while period > max_period:
            period /= 2.0
        periods.append(period)
    if not periods:
        return (min_bpm + max_bpm) / 2.0

    bin_width = 0.01  # 10 ms
    bins: dict[int, list[float]] = {}
    for p in periods:
        bins.setdefault(round(p / bin_width), []).append(p)
    # Most populous bin wins; ties broken by the shorter (faster) period for stability.
    best = max(bins.values(), key=lambda ps: (len(ps), -sum(ps) / len(ps)))
    period_estimate = sum(best) / len(best)
    return max(min_bpm, min(max_bpm, 60.0 / period_estimate))


def build_beat_grid(
    onset_times: Sequence[float], strengths: Sequence[float], bpm: float, duration_seconds: float
) -> list[float]:
    """A fixed-period grid at the estimated tempo, anchored on the onset with
    the strongest flux across the whole clip, filled to cover [0, duration]."""
    if not onset_times:
        return []
    period = 60.0 / bpm
    anchor_idx = max(range(len(strengths)), key=lambda i: strengths[i])
    anchor = onset_times[anchor_idx]

    beats = [anchor]
    k = 1
    t = anchor - period
    while t >= 0:
        beats.append(t)
        k += 1
        t = anchor - k * period
    k = 1
    t = anchor + period
    while t <= duration_seconds:
        beats.append(t)
        k += 1
        t = anchor + k * period
    return sorted(beats)


def run(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)

    try:
        info = probe_media(args.input)
    except ProbeError as err:
        return _fail(err.code, str(err))
    if not info.has_audio:
        return _fail("beats.no_audio", f"{args.input} has no audio stream")
    if args.min_bpm <= 0 or args.max_bpm <= args.min_bpm:
        return _fail(
            "beats.invalid_range",
            f"invalid --min-bpm/--max-bpm range: {args.min_bpm}..{args.max_bpm}",
        )

    backend = "energy-flux"
    bpm: float
    beat_times: list[float]

    if librosa_backend.is_available():
        backend = "librosa"
        bpm, beat_times = librosa_backend.beats(args.input, args.min_bpm, args.max_bpm)
    else:
        try:
            samples = _decode_mono_pcm(args.input)
        except FileNotFoundError:
            return _fail("beats.no_ffmpeg", "ffmpeg is not on PATH")
        except RuntimeError as err:
            return _fail("beats.ffmpeg_failed", f"ffmpeg pcm decode failed on {args.input}: {err}")

        flux = onset_strength(samples)
        peaks = pick_peaks(flux, args.max_bpm)
        onset_times = [idx * HOP_SECONDS for idx, _ in peaks]
        strengths = [s for _, s in peaks]
        bpm = estimate_bpm(onset_times, args.min_bpm, args.max_bpm)
        beat_times = build_beat_grid(onset_times, strengths, bpm, info.duration_seconds)

    beats: list[RationalTime] = [from_seconds(t) for t in beat_times]
    payload = {
        "bpm": bpm,
        "backend": backend,
        "beats": beats,
        "count": len(beats),
    }
    rendered = json.dumps(payload, ensure_ascii=False, indent=2)
    if args.out is not None:
        try:
            with open(args.out, "w", encoding="utf-8") as f:
                f.write(rendered + "\n")
        except OSError as err:
            return _fail("output.unwritable", f"could not write {args.out}: {err}")
    else:
        print(rendered)
    return 0


def main() -> int:
    return run()


if __name__ == "__main__":
    sys.exit(main())
