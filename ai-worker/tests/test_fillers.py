"""Filler-word detection: the Hinglish half of silence & filler removal."""

from __future__ import annotations

import json

import pytest

from sangam_ai.fillers import find_fillers, merge_ranges, normalize, run
from sangam_ai.times import to_seconds


def w(text: str, start: float, dur: float = 0.25, line: int = 0) -> dict:
    return {"text": text, "start": {"num": int(start * 1000), "den": 1000},
            "dur": {"num": int(dur * 1000), "den": 1000}, "line": line}


def texts(hits: list[dict]) -> list[str]:
    return [h["text"] for h in hits]


class TestNormalize:
    def test_folds_case_and_surrounding_punctuation(self) -> None:
        assert normalize("Matlab,") == "matlab"
        assert normalize("…umm!") == "umm"
        assert normalize("YAAR") == "yaar"

    def test_keeps_devanagari(self) -> None:
        assert normalize("मतलब,") == "मतलब"

    def test_empty_token_survives(self) -> None:
        assert normalize("...") == ""


class TestFindFillers:
    def test_finds_unambiguous_hinglish_and_english_markers(self) -> None:
        words = [w("umm", 0), w("matlab", 0.3), w("shaadi", 0.6), w("basically", 0.9), w("shuru", 1.2)]
        assert texts(find_fillers(words)) == ["umm", "matlab", "basically"]

    def test_leaves_real_content_words_alone(self) -> None:
        words = [w("aaj", 0), w("hum", 0.3), w("sangam", 0.6), w("dekhenge", 0.9)]
        assert find_fillers(words) == []

    def test_ambiguous_word_running_into_speech_is_kept(self) -> None:
        # "iska matlab kya hai" — matlab is the content here, no pause after.
        words = [w("iska", 0), w("matlab", 0.3, 0.25), w("kya", 0.57), w("hai", 0.8)]
        # "matlab" is unambiguous in the list, but "kya" is ambiguous and runs on.
        assert "kya" not in texts(find_fillers(words))

    def test_ambiguous_word_followed_by_a_pause_is_a_filler(self) -> None:
        words = [w("phir", 0), w("toh", 0.3, 0.2), w("humne", 1.4)]
        assert "toh" in texts(find_fillers(words))

    def test_aggressive_cuts_ambiguous_markers_regardless_of_pauses(self) -> None:
        words = [w("iska", 0), w("kya", 0.3, 0.25), w("matlab", 0.57)]
        assert "kya" in texts(find_fillers(words, aggressive=True))

    def test_line_boundaries_stop_the_run_on_check(self) -> None:
        # Next word is on a new line: the pause rule cannot apply across it, so
        # the ambiguous marker ending a line is treated as a filler.
        words = [w("theek", 0.0, 0.25, line=0), w("hai", 0.3, 0.25, line=1)]
        assert "theek" in texts(find_fillers(words))

    def test_stutter_cuts_the_first_of_the_pair(self) -> None:
        words = [w("main", 0.0, 0.2), w("main", 0.25, 0.2), w("bol", 0.5)]
        hits = find_fillers(words)
        assert [h["index"] for h in hits] == [0]
        assert hits[0]["reason"] == "stutter"

    def test_a_repeat_across_a_long_pause_is_not_a_stutter(self) -> None:
        words = [w("nahi", 0.0, 0.2), w("nahi", 4.0, 0.2)]
        assert find_fillers(words) == []

    def test_stutters_can_be_switched_off(self) -> None:
        words = [w("main", 0.0, 0.2), w("main", 0.25, 0.2)]
        assert find_fillers(words, include_stutters=False) == []

    def test_extra_and_keep_lists_are_honoured(self) -> None:
        words = [w("umm", 0), w("bilkul", 0.3), w("sangam", 0.6)]
        hits = find_fillers(words, extra=["Bilkul"], keep=["umm"])
        assert texts(hits) == ["bilkul"]

    def test_reports_position_so_the_caller_can_edit_the_transcript(self) -> None:
        words = [w("aaj", 0), w("matlab", 0.3, 0.4)]
        hit = find_fillers(words)[0]
        assert hit["index"] == 1
        assert to_seconds(hit["start"]) == pytest.approx(0.3)
        assert to_seconds(hit["dur"]) == pytest.approx(0.4)


class TestMergeRanges:
    def test_adjacent_cuts_become_one_range(self) -> None:
        # "umm, matlab, yaar" back to back should be a single cut, not three
        # joins for the renderer to click through.
        words = [w("umm", 0.0, 0.2), w("matlab", 0.22, 0.2), w("yaar", 0.44, 0.2), w("shaadi", 2.0)]
        ranges = merge_ranges(find_fillers(words))
        assert len(ranges) == 1
        assert to_seconds(ranges[0]["start"]) == pytest.approx(0.0)
        assert to_seconds(ranges[0]["dur"]) == pytest.approx(0.64, abs=0.01)

    def test_separated_cuts_stay_separate(self) -> None:
        words = [w("umm", 0.0, 0.2), w("shaadi", 1.0), w("basically", 3.0, 0.3)]
        assert len(merge_ranges(find_fillers(words))) == 2

    def test_no_hits_means_no_ranges(self) -> None:
        assert merge_ranges([]) == []


class TestCli:
    def test_emits_ranges_and_the_time_saved(self, tmp_path, capsys) -> None:
        words_file = tmp_path / "words.json"
        words_file.write_text(
            json.dumps({"words": [w("umm", 0.0, 0.3), w("shaadi", 1.0), w("basically", 2.0, 0.4)]}),
            encoding="utf-8",
        )
        assert run(["--words", str(words_file)]) == 0
        payload = json.loads(capsys.readouterr().out)
        assert payload["words"] == 3
        assert len(payload["ranges"]) == 2
        assert payload["removedSeconds"] == pytest.approx(0.7, abs=0.01)

    def test_accepts_a_bare_word_array(self, tmp_path, capsys) -> None:
        words_file = tmp_path / "words.json"
        words_file.write_text(json.dumps([w("umm", 0.0, 0.3)]), encoding="utf-8")
        assert run(["--words", str(words_file)]) == 0
        assert json.loads(capsys.readouterr().out)["words"] == 1

    def test_writes_to_out_when_asked(self, tmp_path) -> None:
        words_file = tmp_path / "words.json"
        words_file.write_text(json.dumps({"words": [w("umm", 0.0, 0.3)]}), encoding="utf-8")
        out = tmp_path / "fillers.json"
        assert run(["--words", str(words_file), "--out", str(out)]) == 0
        assert json.loads(out.read_text(encoding="utf-8"))["words"] == 1

    def test_missing_file_is_a_one_line_json_error(self, tmp_path, capsys) -> None:
        assert run(["--words", str(tmp_path / "nope.json")]) == 1
        err = json.loads(capsys.readouterr().err)
        assert err["error"]["code"] == "fillers.unreadable"

    def test_malformed_json_is_reported_not_raised(self, tmp_path, capsys) -> None:
        bad = tmp_path / "bad.json"
        bad.write_text("{not json", encoding="utf-8")
        assert run(["--words", str(bad)]) == 1
        assert json.loads(capsys.readouterr().err)["error"]["code"] == "fillers.bad_json"

    def test_json_without_words_is_rejected(self, tmp_path, capsys) -> None:
        empty = tmp_path / "empty.json"
        empty.write_text(json.dumps({"stats": {}}), encoding="utf-8")
        assert run(["--words", str(empty)]) == 1
        assert json.loads(capsys.readouterr().err)["error"]["code"] == "fillers.no_words"
