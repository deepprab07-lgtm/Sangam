from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

from sangam_ai.times import from_seconds, to_seconds

# Segment A: hook-heavy, dense, mid-video. 15 words, 0.25 s apart, 0.2 s each
# -> ~3.7 s window, ~4.1 words/s, first 5 words = "kya kaise paise kamaye
# free" (4 of 5 are in the hook lexicon).
_SEGMENT_A_WORDS = [
    "kya", "kaise", "paise", "kamaye", "free", "hum", "aapko", "sikhayenge",
    "aaj", "ka", "video", "dekhein", "poora", "bilkul", "end",
]
# Segment B: filler, sparse, mid-video too (so novelty doesn't explain the
# score gap). 6 words, 0.8 s apart, 0.2 s each -> ~4.2 s window, ~1.4
# words/s, large internal gaps, no hook words.
_SEGMENT_B_WORDS = ["so", "basically", "um", "yeah", "okay", "right"]


def _build_words_doc() -> dict:
    words = []
    for i, text in enumerate(_SEGMENT_A_WORDS):
        words.append(
            {"text": text, "start": from_seconds(10.0 + i * 0.25), "dur": from_seconds(0.2), "line": 0}
        )
    for i, text in enumerate(_SEGMENT_B_WORDS):
        words.append(
            {"text": text, "start": from_seconds(20.0 + i * 0.8), "dur": from_seconds(0.2), "line": 1}
        )
    return {"backend": "mock", "lang": "hinglish", "durationSeconds": 30.0, "words": words}


def _write_words_json(tmp_path: Path) -> Path:
    path = tmp_path / "words.json"
    path.write_text(json.dumps(_build_words_doc()), encoding="utf-8")
    return path


def _run(args: list[str], env: dict[str, str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-m", "sangam_ai.clips", *args],
        capture_output=True,
        text=True,
        env=env,
    )


def test_hook_segment_scores_highest_and_bounds_respected(
    clips_probe_wav: Path, cli_env: dict[str, str], tmp_path: Path
) -> None:
    words_path = _write_words_json(tmp_path)
    result = _run(
        [
            "--input", str(clips_probe_wav),
            "--words", str(words_path),
            "--count", "2",
            "--min-dur", "3",
            "--max-dur", "6",
        ],
        cli_env,
    )
    assert result.returncode == 0, result.stderr
    payload = json.loads(result.stdout)
    assert payload["backend"] == "heuristic"
    candidates = payload["candidates"]
    assert len(candidates) == 2  # min(count, found)

    # Sorted by score descending, and the hook-heavy segment must win.
    assert candidates[0]["score"] >= candidates[1]["score"]
    assert candidates[0]["title"].startswith("kya kaise")
    assert "kya" in candidates[0]["reason"]
    assert candidates[1]["title"].startswith("so basically")

    for cand in candidates:
        dur = to_seconds(cand["dur"])
        assert 3.0 - 1e-6 <= dur <= 6.0 + 1e-6
        assert 0.0 <= cand["score"] <= 1.0
        assert isinstance(cand["reason"], str) and cand["reason"]


def test_count_is_respected(clips_probe_wav: Path, cli_env: dict[str, str], tmp_path: Path) -> None:
    words_path = _write_words_json(tmp_path)
    result = _run(
        [
            "--input", str(clips_probe_wav),
            "--words", str(words_path),
            "--count", "1",
            "--min-dur", "3",
            "--max-dur", "6",
        ],
        cli_env,
    )
    assert result.returncode == 0, result.stderr
    candidates = json.loads(result.stdout)["candidates"]
    assert len(candidates) == 1
    assert candidates[0]["title"].startswith("kya kaise")


def test_deterministic_across_runs(clips_probe_wav: Path, cli_env: dict[str, str], tmp_path: Path) -> None:
    words_path = _write_words_json(tmp_path)
    args = [
        "--input", str(clips_probe_wav),
        "--words", str(words_path),
        "--count", "2",
        "--min-dur", "3",
        "--max-dur", "6",
    ]
    first = _run(args, cli_env)
    second = _run(args, cli_env)
    assert first.returncode == 0 and second.returncode == 0
    assert first.stdout == second.stdout


def test_missing_words_file_is_structured_error(clips_probe_wav: Path, cli_env: dict[str, str]) -> None:
    result = _run(
        ["--input", str(clips_probe_wav), "--words", "/nonexistent/words.json", "--count", "3"], cli_env
    )
    assert result.returncode == 1
    error = json.loads(result.stderr)["error"]
    assert error["code"] == "clips.words_unreadable"


def test_missing_input_is_structured_error(cli_env: dict[str, str], tmp_path: Path) -> None:
    words_path = _write_words_json(tmp_path)
    result = _run(["--input", "/nonexistent/clip.mp4", "--words", str(words_path), "--count", "3"], cli_env)
    assert result.returncode == 1
    error = json.loads(result.stderr)["error"]
    assert error["code"] == "probe.not_found"
