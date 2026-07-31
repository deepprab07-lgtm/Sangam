"""Viral moments candidate finder CLI: python -m sangam_ai.clips [...]

CPU backend "heuristic" (always available, deterministic): segments the
transcript at line boundaries and inter-word gaps > 1.2 s, grows those
segments into candidate windows sized within [--min-dur, --max-dur], scores
each window 0..1 from four explainable features —

  - hook strength: fraction of the window's first 5 words that are question
    words / numbers / hook lexicon (Hinglish + English);
  - word density: words-per-second vs. a natural-speech target;
  - gap penalty: internal "dead air" (inter-word gaps beyond a normal
    speaking gap) as a fraction of the window;
  - position novelty: full score away from the media's intro/outro edges,
    reduced right at them —

then greedily de-duplicates overlapping windows (>50% overlap) and returns
the top --count by score, snapped to word boundaries by construction.
PySceneDetect (never installed by this package) nudges window edges onto a
real cut when importable; the LLM re-ranking pass described in Doc 02
section 7 happens client-side (Claude is the scorer), not in this worker.

Same CLI contract as transcribe/silence: JSON on stdout (or --out), one-line
JSON error object on stderr + exit 1 on failure.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from typing import Sequence

from .backends import pyscenedetect_clips as scene_backend
from .probe import ProbeError, probe_media
from .times import from_seconds, to_seconds

MIN_GAP_SEGMENT_BREAK = 1.2  # seconds — also a line change always breaks a segment
TARGET_WORDS_PER_SECOND = 2.5
EDGE_FRACTION = 0.05  # windows fully inside the first/last 5% of the media lose novelty
NORMAL_GAP = 0.3  # seconds; inter-word gaps under this aren't "dead air"

WEIGHTS = {"hook": 0.4, "density": 0.25, "gap": 0.2, "novelty": 0.15}

HOOK_WORDS = {
    # Hinglish question words + hook lexicon
    "kya", "kaise", "kyun", "kyu", "kab", "kahan", "kidhar", "kaun", "kaunsa",
    "kitna", "kitne", "paise", "free", "banaye", "karo", "sikho", "raaz",
    # English question words + hook lexicon
    "why", "how", "what", "when", "where", "who", "which", "whose",
    "secret", "best", "top", "trick", "hack", "viral", "shocking", "amazing",
    "wrong", "mistake", "never", "always", "must", "tips", "proof", "truth",
    "exposed", "guaranteed", "insane", "crazy",
}
_NUMBER_RE = re.compile(r"^\d+(\.\d+)?%?$|^\d+(st|nd|rd|th)$", re.IGNORECASE)
_STRIP_CHARS = ".,!?\"'()[]"


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m sangam_ai.clips",
        description="Find candidate viral-clip windows in a transcribed word stream.",
    )
    parser.add_argument("--input", required=True, help="source media file (probed for total duration)")
    parser.add_argument("--words", required=True, help="transcribe.py output JSON")
    parser.add_argument("--count", required=True, type=int, help="max candidates to return")
    parser.add_argument("--min-dur", type=float, default=15.0)
    parser.add_argument("--max-dur", type=float, default=45.0)
    parser.add_argument("--out", default=None, help="write JSON here instead of stdout")
    return parser


def _fail(code: str, message: str) -> int:
    print(json.dumps({"error": {"code": code, "message": message}}), file=sys.stderr)
    return 1


def _word_is_hooky(text: str) -> bool:
    t = text.strip().lower().strip(_STRIP_CHARS)
    return t in HOOK_WORDS or bool(_NUMBER_RE.match(t))


def _segment(words: list[dict]) -> list[tuple[int, int]]:
    """Break word indices into (start, end) inclusive segments at line
    changes and gaps > MIN_GAP_SEGMENT_BREAK seconds."""
    if not words:
        return []
    segments: list[tuple[int, int]] = []
    seg_start = 0
    prev_line = words[0]["line"]
    prev_end = to_seconds(words[0]["start"]) + to_seconds(words[0]["dur"])
    for i in range(1, len(words)):
        w = words[i]
        start = to_seconds(w["start"])
        gap = start - prev_end
        if w["line"] != prev_line or gap > MIN_GAP_SEGMENT_BREAK:
            segments.append((seg_start, i - 1))
            seg_start = i
        prev_line = w["line"]
        prev_end = start + to_seconds(w["dur"])
    segments.append((seg_start, len(words) - 1))
    return segments


def _window_span(words: list[dict], start_idx: int, end_idx: int) -> tuple[float, float]:
    start = to_seconds(words[start_idx]["start"])
    end = to_seconds(words[end_idx]["start"]) + to_seconds(words[end_idx]["dur"])
    return start, end


def _build_candidate_windows(
    words: list[dict], segments: list[tuple[int, int]], min_dur: float, max_dur: float
) -> list[tuple[int, int]]:
    """Grow each segment forward through its neighbours; duration only grows
    as end_seg advances, so we can stop a start_seg's inner loop as soon as
    it overshoots --max-dur."""
    windows: list[tuple[int, int]] = []
    n = len(segments)
    for start_seg in range(n):
        t0 = to_seconds(words[segments[start_seg][0]]["start"])
        for end_seg in range(start_seg, n):
            end_word_idx = segments[end_seg][1]
            t1 = to_seconds(words[end_word_idx]["start"]) + to_seconds(words[end_word_idx]["dur"])
            dur = t1 - t0
            if dur > max_dur:
                break
            if dur >= min_dur:
                windows.append((segments[start_seg][0], end_word_idx))
    return windows


def _score_window(words: list[dict], start_idx: int, end_idx: int, media_duration: float) -> tuple[float, str]:
    window_words = words[start_idx : end_idx + 1]
    start, end = _window_span(words, start_idx, end_idx)
    duration = end - start

    first_n = window_words[: min(5, len(window_words))]
    hooky_texts = [w["text"] for w in first_n if _word_is_hooky(w["text"])]
    hook = (len(hooky_texts) / len(first_n)) if first_n else 0.0

    wps = len(window_words) / duration if duration > 0 else 0.0
    density = max(0.0, min(1.0, wps / TARGET_WORDS_PER_SECOND))

    excess_gap = 0.0
    for a, b in zip(window_words, window_words[1:]):
        gap = to_seconds(b["start"]) - (to_seconds(a["start"]) + to_seconds(a["dur"]))
        if gap > NORMAL_GAP:
            excess_gap += gap - NORMAL_GAP
    gap_penalty = excess_gap / duration if duration > 0 else 0.0
    gap_score = max(0.0, 1.0 - 2.0 * gap_penalty)

    edge_ok = True
    if media_duration > 0:
        edge = EDGE_FRACTION * media_duration
        edge_ok = start >= edge and (media_duration - end) >= edge
    novelty = 1.0 if edge_ok else 0.6

    score = (
        WEIGHTS["hook"] * hook
        + WEIGHTS["density"] * density
        + WEIGHTS["gap"] * gap_score
        + WEIGHTS["novelty"] * novelty
    )
    score = max(0.0, min(1.0, score))

    reason_bits = []
    reason_bits.append(f"hook words: {', '.join(hooky_texts)}" if hooky_texts else "no strong hook words in the opening")
    reason_bits.append(f"word density {wps:.1f} wps")
    reason_bits.append("low dead air" if gap_score >= 0.85 else "noticeable dead air")
    if not edge_ok:
        reason_bits.append("sits at the intro/outro edge")
    return score, "; ".join(reason_bits)


def _overlap_fraction(a: tuple[float, float], b: tuple[float, float]) -> float:
    inter = max(0.0, min(a[1], b[1]) - max(a[0], b[0]))
    shorter = min(a[1] - a[0], b[1] - b[0])
    return inter / shorter if shorter > 0 else 0.0


def find_candidates(
    words: list[dict],
    media_duration: float,
    count: int,
    min_dur: float,
    max_dur: float,
    media_path: str | None = None,
) -> list[dict]:
    segments = _segment(words)
    windows = _build_candidate_windows(words, segments, min_dur, max_dur)

    scored = []
    for start_idx, end_idx in windows:
        start, end = _window_span(words, start_idx, end_idx)
        score, reason = _score_window(words, start_idx, end_idx, media_duration)
        title = " ".join(w["text"] for w in words[start_idx : end_idx + 1][:6])
        scored.append({"start": start, "end": end, "score": score, "reason": reason, "title": title})

    # Highest score first; tie-break by earliest start, then shortest, for determinism.
    scored.sort(key=lambda c: (-c["score"], c["start"], c["end"]))

    selected: list[dict] = []
    for cand in scored:
        span = (cand["start"], cand["end"])
        if any(_overlap_fraction(span, (s["start"], s["end"])) > 0.5 for s in selected):
            continue
        selected.append(cand)
        if len(selected) >= count:
            break

    boundaries: list[float] = []
    if media_path is not None and scene_backend.is_available():
        try:
            boundaries = scene_backend.scene_boundaries(media_path)
        except Exception:
            boundaries = []

    candidates = []
    for cand in selected:
        start, end = cand["start"], cand["end"]
        if boundaries:
            start, end = scene_backend.snap_window(start, end, boundaries)
        candidates.append(
            {
                "start": from_seconds(start),
                "dur": from_seconds(end - start),
                "score": cand["score"],
                "reason": cand["reason"],
                "title": cand["title"],
            }
        )
    return candidates


def run(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)

    try:
        info = probe_media(args.input)
    except ProbeError as err:
        return _fail(err.code, str(err))

    if args.count <= 0:
        return _fail("clips.invalid_count", f"--count must be positive, got {args.count}")
    if args.min_dur <= 0 or args.max_dur < args.min_dur:
        return _fail(
            "clips.invalid_duration_range",
            f"invalid --min-dur/--max-dur range: {args.min_dur}..{args.max_dur}",
        )

    try:
        with open(args.words, "r", encoding="utf-8") as f:
            words_doc = json.load(f)
    except OSError as err:
        return _fail("clips.words_unreadable", f"could not read {args.words}: {err}")
    except json.JSONDecodeError as err:
        return _fail("clips.words_invalid_json", f"{args.words} is not valid JSON: {err}")

    words = words_doc.get("words")
    if not isinstance(words, list) or not words:
        return _fail("clips.no_words", f"{args.words} has no words to score")

    candidates = find_candidates(
        words, info.duration_seconds, args.count, args.min_dur, args.max_dur, media_path=args.input
    )

    payload = {"backend": "heuristic", "candidates": candidates}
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
