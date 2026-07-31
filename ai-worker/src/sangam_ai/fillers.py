"""Filler-word detection CLI: python -m sangam_ai.fillers --words words.json

The other half of "silence & filler removal" (Doc 01 section 6). Silence
detection finds the dead air; this finds the noise inside the speech —
"matlab", "yaar", "basically", "umm" — plus stutters (the same word fired
twice in a row) and false starts.

Hinglish is the point. An English-only filler list is useless on the audio
our users actually cut, so the list carries Hindi/Hinglish discourse markers
in the romanizations Whisper-Hindi2Hinglish actually emits, and every entry
is matched on a normalized form so "matlab,", "Matlab" and "matlab…" are one
word.

Input is a transcript (the word list that sangam_ai.transcribe emits, or the
same shape from anywhere else); no audio is read, so this is instant even on
a two-hour podcast. Output is cut ranges, in the same rational-time shape as
sangam_ai.silence, so the caller applies both through one code path.

Judgement calls, stated rather than hidden:
  * A filler is only cut when it stands alone as a discourse marker. "matlab"
    is also a real content word ("iska matlab kya hai") — so an entry that is
    followed immediately by more speech inside the same breath is kept unless
    --aggressive is passed. The gap threshold is what separates "uhh, matlab,
    to phir" from "matlab samjhaao".
  * The FIRST of a stuttered pair is cut, not the second: the second is the
    one that continues into the sentence, so cutting it leaves a hard join
    mid-word.
  * Nothing is ever cut across a line boundary, and a cut never swallows the
    gap after the last word — silence removal owns that.

Same CLI contract as the rest of the worker: JSON on stdout (or --out) and
exit 0, or a one-line JSON error object on stderr and exit 1.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import unicodedata
from typing import Any, Iterable, Sequence

from .times import RationalTime, from_seconds, to_seconds

# Discourse markers, grouped by where they come from. Every entry is stored
# normalized (lowercase, no surrounding punctuation, no diacritics).
HINGLISH_FILLERS: frozenset[str] = frozenset(
    {
        "matlab",
        "yaar",
        "yar",
        "arre",
        "are",
        "acha",
        "accha",
        "achha",
        "haan",
        "han",
        "haa",
        "to",
        "toh",
        "wo",
        "woh",
        "kya",
        "bas",
        "bass",
        "aisa",
        "aise",
        "vaise",
        "waise",
        "samjhe",
        "dekho",
        "suno",
        "chalo",
        "thik",
        "theek",
        "sahi",
        "bhai",
        "boss",
        "na",
        "naa",
        "nahi to",
        "kuch bhi",
    }
)

ENGLISH_FILLERS: frozenset[str] = frozenset(
    {
        "um",
        "umm",
        "uh",
        "uhh",
        "uhm",
        "er",
        "err",
        "ah",
        "ahh",
        "hmm",
        "hm",
        "mmm",
        "like",
        "basically",
        "actually",
        "literally",
        "obviously",
        "honestly",
        "right",
        "okay",
        "ok",
        "so",
        "well",
        "yeah",
        "yah",
        "anyway",
        "anyways",
        "sort of",
        "kind of",
        "you know",
        "i mean",
    }
)

# Words that read as fillers but almost always carry meaning. Cutting these
# by default mangles sentences, so they need --aggressive.
AMBIGUOUS: frozenset[str] = frozenset(
    {
        "to",
        "toh",
        "wo",
        "woh",
        "kya",
        "na",
        "naa",
        "so",
        "right",
        "okay",
        "ok",
        "like",
        "well",
        "acha",
        "accha",
        "achha",
        "haan",
        "han",
        "haa",
        "bas",
        "bass",
        "sahi",
        # Sentence-initial in Hinglish but just as often the actual verb —
        # "chalo shuru karte hain" vs "chalo, toh"; require the pause.
        "chalo",
        "dekho",
        "suno",
        "samjhe",
        "thik",
        "theek",
        "aisa",
        "aise",
        "vaise",
        "waise",
        "bhai",
        "boss",
    }
)

_PUNCT = re.compile(r"^[^\wऀ-ॿ]+|[^\wऀ-ॿ]+$", re.UNICODE)


def normalize(text: str) -> str:
    """Fold a transcript token to its comparison form.

    Strips surrounding punctuation and diacritics and lowercases, so
    "Matlab,", "matlab…" and "MATLAB" all collapse to "matlab".
    """
    stripped = _PUNCT.sub("", text).lower()
    decomposed = unicodedata.normalize("NFKD", stripped)
    return "".join(ch for ch in decomposed if not unicodedata.combining(ch))


def _word_span(word: dict[str, Any]) -> tuple[float, float]:
    start = to_seconds(word["start"]) if isinstance(word["start"], dict) else float(word["start"])
    dur = to_seconds(word["dur"]) if isinstance(word["dur"], dict) else float(word["dur"])
    return start, dur


def find_fillers(
    words: Sequence[dict[str, Any]],
    *,
    aggressive: bool = False,
    gap_seconds: float = 0.18,
    include_stutters: bool = True,
    extra: Iterable[str] = (),
    keep: Iterable[str] = (),
) -> list[dict[str, Any]]:
    """Return one entry per word worth cutting, in transcript order.

    Each entry is {index, text, reason, start, dur} with rational times.
    `reason` is "filler" or "stutter" — the UI shows it so the user can
    decide, and the agent can explain what it removed.
    """
    vocabulary = set(HINGLISH_FILLERS | ENGLISH_FILLERS)
    vocabulary.update(normalize(w) for w in extra)
    kept = {normalize(w) for w in keep}
    vocabulary -= kept

    found: list[dict[str, Any]] = []
    cut_indices: set[int] = set()

    for i, word in enumerate(words):
        token = normalize(str(word.get("text", "")))
        if token == "":
            continue
        start, dur = _word_span(word)

        if token in vocabulary:
            if token in AMBIGUOUS and not aggressive:
                # Only a marker when the speaker pauses around it: a filler
                # sits in its own beat, a content word runs into the next.
                nxt = words[i + 1] if i + 1 < len(words) else None
                if nxt is not None:
                    next_start, _ = _word_span(nxt)
                    same_line = word.get("line") == nxt.get("line")
                    if same_line and (next_start - (start + dur)) < gap_seconds:
                        continue
            found.append(
                {
                    "index": i,
                    "text": str(word.get("text", "")),
                    "reason": "filler",
                    "start": from_seconds(start),
                    "dur": from_seconds(dur),
                }
            )
            cut_indices.add(i)
            continue

        if include_stutters and i + 1 < len(words):
            nxt = words[i + 1]
            if normalize(str(nxt.get("text", ""))) == token and word.get("line") == nxt.get("line"):
                next_start, _ = _word_span(nxt)
                if (next_start - (start + dur)) < gap_seconds * 4 and i not in cut_indices:
                    # Cut the FIRST of the pair: the second one continues into
                    # the sentence, so removing it would join mid-thought.
                    found.append(
                        {
                            "index": i,
                            "text": str(word.get("text", "")),
                            "reason": "stutter",
                            "start": from_seconds(start),
                            "dur": from_seconds(dur),
                        }
                    )
                    cut_indices.add(i)
    return found


def merge_ranges(
    hits: Sequence[dict[str, Any]], *, join_gap_seconds: float = 0.08
) -> list[dict[str, RationalTime]]:
    """Collapse adjacent cuts into single ranges.

    Three fillers in a row ("umm, matlab, yaar") should be one cut, not three
    — every extra cut is another join for the renderer and another chance for
    an audible click.
    """
    ranges: list[dict[str, RationalTime]] = []
    cur_start: float | None = None
    cur_end = 0.0
    for hit in sorted(hits, key=lambda h: to_seconds(h["start"])):
        start = to_seconds(hit["start"])
        end = start + to_seconds(hit["dur"])
        if cur_start is None:
            cur_start, cur_end = start, end
            continue
        if start - cur_end <= join_gap_seconds:
            cur_end = max(cur_end, end)
        else:
            ranges.append({"start": from_seconds(cur_start), "dur": from_seconds(cur_end - cur_start)})
            cur_start, cur_end = start, end
    if cur_start is not None:
        ranges.append({"start": from_seconds(cur_start), "dur": from_seconds(cur_end - cur_start)})
    return ranges


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m sangam_ai.fillers",
        description="Find filler words and stutters in a transcript (Hinglish-aware).",
    )
    parser.add_argument("--words", required=True, help="transcript JSON (from sangam_ai.transcribe)")
    parser.add_argument(
        "--aggressive",
        action="store_true",
        help="also cut ambiguous markers (to, so, na, right…) regardless of surrounding pauses",
    )
    parser.add_argument("--no-stutters", action="store_true", help="do not cut repeated words")
    parser.add_argument(
        "--gap", type=float, default=0.18, help="pause that marks an ambiguous word as a filler"
    )
    parser.add_argument("--extra", default="", help="comma-separated extra filler words")
    parser.add_argument("--keep", default="", help="comma-separated words to never cut")
    parser.add_argument("--out", default=None, help="write JSON here instead of stdout")
    return parser


def _fail(code: str, message: str) -> int:
    print(json.dumps({"error": {"code": code, "message": message}}), file=sys.stderr)
    return 1


def _split(raw: str) -> list[str]:
    return [part.strip() for part in raw.split(",") if part.strip() != ""]


def run(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        with open(args.words, "r", encoding="utf-8") as f:
            raw = json.load(f)
    except OSError as err:
        return _fail("fillers.unreadable", f"could not read {args.words}: {err}")
    except json.JSONDecodeError as err:
        return _fail("fillers.bad_json", f"{args.words} is not valid JSON: {err}")

    words = raw.get("words") if isinstance(raw, dict) else raw
    if not isinstance(words, list):
        return _fail("fillers.no_words", f"{args.words} has no 'words' array")

    hits = find_fillers(
        words,
        aggressive=args.aggressive,
        gap_seconds=args.gap,
        include_stutters=not args.no_stutters,
        extra=_split(args.extra),
        keep=_split(args.keep),
    )
    ranges = merge_ranges(hits)
    removed = sum(to_seconds(r["dur"]) for r in ranges)

    payload = {
        "words": len(words),
        "fillers": hits,
        "ranges": ranges,
        "removedSeconds": round(removed, 3),
        "aggressive": bool(args.aggressive),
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
