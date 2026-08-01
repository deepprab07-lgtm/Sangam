"""Local voiceover CLI. The model is not installed in CI, so these tests pin
the contract and the honesty of the fallback rather than speech quality."""

from __future__ import annotations

import json
import wave

import pytest

from sangam_ai.tts import mock_speech, run, split_chunks, synthesize, write_wav
from sangam_ai.backends import kokoro_tts
from sangam_ai.times import to_seconds


def read_wav(path) -> tuple[int, int]:
    with wave.open(str(path), "rb") as f:
        return f.getframerate(), f.getnframes()


class TestMockSpeech:
    def test_longer_scripts_take_longer(self) -> None:
        short = mock_speech("namaste doston", 1.0)
        long = mock_speech("namaste doston aaj hum sangam ka demo dekhenge", 1.0)
        assert len(long) > len(short) * 2

    def test_speed_shortens_the_result(self) -> None:
        normal = mock_speech("aaj hum shuru karte hain", 1.0)
        fast = mock_speech("aaj hum shuru karte hain", 2.0)
        assert len(fast) < len(normal)

    def test_is_deterministic(self) -> None:
        assert mock_speech("kya haal hai", 1.0) == mock_speech("kya haal hai", 1.0)

    def test_stays_inside_the_sample_range(self) -> None:
        assert all(-1.0 <= s <= 1.0 for s in mock_speech("test", 1.0))

    def test_empty_script_yields_no_audio(self) -> None:
        assert mock_speech("   ", 1.0) == []


class TestWriteWav:
    def test_writes_mono_16_bit_at_the_given_rate(self, tmp_path) -> None:
        path = tmp_path / "vo.wav"
        write_wav(str(path), [0.0, 0.5, -0.5, 1.0, -1.0], 24000)
        rate, frames = read_wav(path)
        assert rate == 24000
        assert frames == 5


class TestCli:
    def test_synthesizes_and_reports_placement_timing(self, tmp_path, capsys) -> None:
        out = tmp_path / "vo.wav"
        assert run(["--text", "aaj hum sangam ka demo dekhenge", "--out", str(out), "--backend", "mock"]) == 0
        payload = json.loads(capsys.readouterr().out)
        assert payload["backend"] == "mock"
        assert payload["words"] == 6
        assert payload["durationSeconds"] > 0
        # A rational duration too, so the caller can place the clip without
        # re-probing the file or rounding a float.
        assert to_seconds(payload["dur"]) == pytest.approx(payload["durationSeconds"], abs=0.01)
        assert out.exists()

    def test_the_mock_never_claims_to_be_speech(self, tmp_path, capsys) -> None:
        out = tmp_path / "vo.wav"
        run(["--text", "namaste", "--out", str(out), "--backend", "mock"])
        assert json.loads(capsys.readouterr().out)["speech"] is False

    def test_reads_a_script_from_a_file(self, tmp_path, capsys) -> None:
        script = tmp_path / "script.txt"
        script.write_text("kya haal hai doston", encoding="utf-8")
        out = tmp_path / "vo.wav"
        assert run(["--text-file", str(script), "--out", str(out), "--backend", "mock"]) == 0
        assert json.loads(capsys.readouterr().out)["words"] == 4

    def test_auto_falls_back_to_the_mock_and_says_why(self, tmp_path, capsys) -> None:
        if kokoro_tts.available():  # pragma: no cover - depends on the environment
            pytest.skip("kokoro is installed here; the fallback path cannot run")
        out = tmp_path / "vo.wav"
        assert run(["--text", "namaste", "--out", str(out), "--backend", "auto"]) == 0
        payload = json.loads(capsys.readouterr().out)
        assert payload["backend"] == "mock"
        assert "kokoro unavailable" in payload["note"]

    def test_asking_for_kokoro_explicitly_fails_loudly(self, tmp_path, capsys) -> None:
        if kokoro_tts.available():  # pragma: no cover - depends on the environment
            pytest.skip("kokoro is installed here")
        out = tmp_path / "vo.wav"
        assert run(["--text", "namaste", "--out", str(out), "--backend", "kokoro"]) == 1
        err = json.loads(capsys.readouterr().err)
        assert err["error"]["code"] == "tts.backend_unavailable"
        # The message must name the fix, not just the failure.
        assert "pip install" in err["error"]["message"]

    def test_empty_script_is_rejected(self, tmp_path, capsys) -> None:
        assert run(["--text", "   ", "--out", str(tmp_path / "v.wav")]) == 1
        assert json.loads(capsys.readouterr().err)["error"]["code"] == "tts.empty"

    def test_out_of_range_speed_is_rejected(self, tmp_path, capsys) -> None:
        assert run(["--text", "hi", "--out", str(tmp_path / "v.wav"), "--speed", "5"]) == 1
        assert json.loads(capsys.readouterr().err)["error"]["code"] == "tts.bad_speed"

    def test_unknown_voice_lists_the_known_ones(self, tmp_path, capsys) -> None:
        assert run(["--text", "hi", "--out", str(tmp_path / "v.wav"), "--voice", "klingon"]) == 1
        message = json.loads(capsys.readouterr().err)["error"]["message"]
        assert "hi_female" in message

    def test_env_override_forces_the_mock(self, tmp_path, capsys, monkeypatch) -> None:
        monkeypatch.setenv("SANGAM_TTS_BACKEND", "mock")
        out = tmp_path / "vo.wav"
        assert run(["--text", "namaste", "--out", str(out), "--backend", "kokoro"]) == 0
        assert json.loads(capsys.readouterr().out)["backend"] == "mock"

    def test_writes_json_to_a_file_when_asked(self, tmp_path) -> None:
        out = tmp_path / "vo.wav"
        meta = tmp_path / "vo.json"
        assert run(["--text", "namaste", "--out", str(out), "--backend", "mock", "--out-json", str(meta)]) == 0
        assert json.loads(meta.read_text(encoding="utf-8"))["backend"] == "mock"


class TestChunking:
    def test_splits_on_sentence_ends_including_the_devanagari_danda(self) -> None:
        assert split_chunks("ek do. teen char! paanch? chhe।") == [
            "ek do.",
            "teen char!",
            "paanch?",
            "chhe।",
        ]

    def test_caps_a_wall_of_text_by_word_count(self) -> None:
        chunks = split_chunks(" ".join(["word"] * 95), max_words=40)
        assert [len(c.split()) for c in chunks] == [40, 40, 15]

    def test_chunking_leaves_the_mock_bit_identical(self) -> None:
        # Chunk boundaries are whitespace, and chunks are stitched with the
        # same gap the mock puts between words — so a chunked run and a
        # one-shot run must produce exactly the same samples.
        text = "namaste doston. aaj hum sangam ka demo dekhenge! chalo shuru karte hain."
        assert synthesize(text, None, "hi_female", 1.0, 24000) == mock_speech(text, 1.0)

    def test_progress_is_reported_once_per_chunk(self) -> None:
        seen: list[float] = []
        synthesize("ek do. teen char. paanch chhe.", None, "hi_female", 1.0, 24000, seen.append)
        assert seen == [pytest.approx(1 / 3), pytest.approx(2 / 3), pytest.approx(1.0)]

    def test_the_cli_streams_progress_lines_on_stderr(self, tmp_path, capsys) -> None:
        out = tmp_path / "vo.wav"
        run(["--text", "ek do. teen char.", "--out", str(out), "--backend", "mock"])
        lines = [json.loads(l) for l in capsys.readouterr().err.splitlines() if l.strip()]
        assert [l["progress"] for l in lines] == [0.5, 1.0]


class TestEstimate:
    def test_estimates_without_writing_audio(self, tmp_path, capsys) -> None:
        out = tmp_path / "vo.wav"
        assert run(["--text", "ek do teen char", "--out", str(out), "--estimate-only"]) == 0
        payload = json.loads(capsys.readouterr().out)
        assert payload["words"] == 4
        assert payload["etaSeconds"] > 0
        assert payload["audioSeconds"] > 0
        # Nothing was synthesized, so nothing was written.
        assert not out.exists()

    def test_a_longer_script_estimates_longer(self, tmp_path, capsys) -> None:
        def eta(text: str) -> float:
            run(["--text", text, "--out", str(tmp_path / "v.wav"), "--estimate-only"])
            return json.loads(capsys.readouterr().out)["etaSeconds"]

        assert eta(" ".join(["word"] * 200)) > eta("word word")

    def test_the_estimate_admits_the_mock_before_the_user_commits(self, tmp_path, capsys) -> None:
        if kokoro_tts.available():  # pragma: no cover - depends on the environment
            pytest.skip("kokoro is installed here")
        run(["--text", "namaste", "--out", str(tmp_path / "v.wav"), "--estimate-only"])
        payload = json.loads(capsys.readouterr().out)
        assert payload["backend"] == "mock"
        assert payload["speech"] is False
        assert "kokoro unavailable" in payload["note"]


class TestVoices:
    def test_hindi_voices_exist_because_the_audience_speaks_hindi(self) -> None:
        assert "hi_female" in kokoro_tts.VOICES
        assert "hi_male" in kokoro_tts.VOICES
        assert kokoro_tts.DEFAULT_VOICE.startswith("hi_")
