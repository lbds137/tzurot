"""Tests for the parakeet.cpp STT backend (STT_BACKEND=parakeet-cpp)."""

from __future__ import annotations

import asyncio
import hashlib
import io
import itertools
import json
import logging
import os
import subprocess
import sys
import time
import wave
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock

import httpx
import numpy as np
import pytest

import parakeet_backend
import server

SR = 16000
_FILES = {"file": ("a.wav", b"\x00" * 64, "audio/wav")}


def _cli_json(words: list[tuple[str, float, float]], text: str | None = None) -> bytes:
    joined = " ".join(w for w, _, _ in words) if text is None else text
    payload = {
        "text": joined,
        "frame_sec": 0.08,
        "words": [{"w": w, "start": s, "end": e, "conf": 0.9} for w, s, e in words],
        "tokens": [],
    }
    return json.dumps(payload).encode()


# Default fake word spans the full 60s max piece length so multi-piece tests with
# constant-amplitude audio do not trigger unintended tail gap retries.
_DEFAULT_PIECE_STDOUT = _cli_json([("piece", 0.0, 60.0)])


def _done(
    stdout: bytes = _DEFAULT_PIECE_STDOUT,
    returncode: int = 0,
    stderr: bytes = b"",
) -> subprocess.CompletedProcess[bytes]:
    return subprocess.CompletedProcess([], returncode, stdout, stderr)


def _wav_frames(wav_bytes: bytes) -> int:
    with wave.open(io.BytesIO(wav_bytes)) as wav:
        return int(wav.getnframes())


def _script(path: Path, body: str) -> str:
    path.write_text(f"#!/bin/sh\n{body}\n")
    path.chmod(0o755)
    return str(path)


def _set_audio_array(monkeypatch: pytest.MonkeyPatch, audio: np.ndarray[Any, np.dtype[np.floating[Any]]]) -> None:
    librosa = MagicMock()
    librosa.load.return_value = (audio, SR)
    monkeypatch.setattr(server, "librosa", librosa)


def _set_audio(monkeypatch: pytest.MonkeyPatch, seconds: float) -> None:
    _set_audio_array(monkeypatch, np.full(int(seconds * SR), 0.5, dtype=np.float32))


@pytest.fixture()
def cpp(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> dict[str, str]:
    """Select the backend with a stand-in binary and model whose hash is pinned."""
    model = tmp_path / "model.gguf"
    model.write_bytes(b"model")
    env = {"PARAKEET_CPP_BIN": _script(tmp_path / "cli", "exit 0"), "PARAKEET_CPP_MODEL": str(model)}
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    monkeypatch.setattr(parakeet_backend, "PARAKEET_CPP_MODEL_SHA256", hashlib.sha256(b"model").hexdigest())
    monkeypatch.setattr(server, "STT_BACKEND", "parakeet-cpp")
    # Own TTS mock: the shared one has no load_model once test_lifespan has patched and undone it.
    tts_cls = MagicMock()
    # The lifespan logs sample_rate as a JSON extra; a bare MagicMock there fails the JSON formatter.
    tts_cls.load_model.return_value.sample_rate = 22050
    monkeypatch.setattr(server, "TTSModel", tts_cls)
    monkeypatch.setattr(server, "_parakeet_cpp_lock", asyncio.Lock())
    _set_audio(monkeypatch, 1)
    return env


@pytest.fixture()
def run(monkeypatch: pytest.MonkeyPatch) -> MagicMock:
    fake = MagicMock(return_value=_done())
    monkeypatch.setattr(subprocess, "run", fake)
    return fake


async def _post(client: httpx.AsyncClient) -> httpx.Response:
    return await client.post("/v1/transcribe", files=_FILES)


def _cpp_response(text: str) -> dict[str, str]:
    return {
        "text": text,
        "engine": parakeet_backend.PARAKEET_CPP_ENGINE_NAME,
        "version": parakeet_backend.PARAKEET_CPP_ENGINE_VERSION,
    }


async def test_no_piece_exceeds_60s(
    client: httpx.AsyncClient, cpp: dict[str, str], run: MagicMock, monkeypatch: pytest.MonkeyPatch
) -> None:
    _set_audio(monkeypatch, 130)
    async with server.lifespan(server.app):
        response = await _post(client)

    lengths: list[int] = []
    for call in run.call_args_list:
        with wave.open(io.BytesIO(call.kwargs["input"])) as piece:
            lengths.append(piece.getnframes())
    assert len(lengths) >= 3
    assert max(lengths) <= 60 * SR
    assert sum(lengths) == 130 * SR
    assert response.json() == _cpp_response(" ".join(["piece"] * len(lengths)))


async def test_cpp_backend_never_imports_nemo(
    client: httpx.AsyncClient, cpp: dict[str, str], run: MagicMock, monkeypatch: pytest.MonkeyPatch
) -> None:
    # conftest pre-installs nemo mocks; drop them so any import shows up again (or fails).
    for name in [n for n in sys.modules if n == "nemo" or n.startswith("nemo.")]:
        monkeypatch.delitem(sys.modules, name)
    async with server.lifespan(server.app):
        response = await _post(client)

    assert response.status_code == 200
    assert not [n for n in sys.modules if n == "nemo" or n.startswith("nemo.")]


async def test_join_skips_empty_pieces(
    client: httpx.AsyncClient, cpp: dict[str, str], run: MagicMock, monkeypatch: pytest.MonkeyPatch
) -> None:
    audio = np.full(130 * SR, 0.5, dtype=np.float32)
    # Piece 2 spans [45.2s, 90.4s); zeroing [45.0s, 90.6s) keeps the pause cuts
    # at 45.2s and 90.4s and leaves piece 2 silent so no gap retry runs.
    audio[45 * SR : round(90.6 * SR)] = 0.0
    _set_audio_array(monkeypatch, audio)
    run.side_effect = [
        _done(_cli_json([("one", 0.0, 60.0)])),
        _done(_cli_json([], text="  ")),
        _done(_cli_json([("three", 0.0, 60.0)])),
    ]
    async with server.lifespan(server.app):
        assert (await _post(client)).json() == _cpp_response("one three")
    assert run.call_count == 3


async def test_duration_cap_applies_before_the_cli(
    client: httpx.AsyncClient, cpp: dict[str, str], run: MagicMock, monkeypatch: pytest.MonkeyPatch
) -> None:
    _set_audio(monkeypatch, server.MAX_AUDIO_DURATION_SEC + 1)
    async with server.lifespan(server.app):
        assert (await _post(client)).status_code == 413
    run.assert_not_called()


def test_spans_cut_at_the_pause() -> None:
    pcm = np.full(130 * SR, 10000, dtype=np.int16)
    pcm[50 * SR : int(50.4 * SR)] = 0

    assert parakeet_backend.spans(pcm, SR, 60.0)[0] == (0, int(50.2 * SR))


@pytest.mark.parametrize("seconds", [1.0, 60.0, 60.001, 130.0, 720.0])
def test_spans_are_contiguous_and_bounded_without_pauses(seconds: float) -> None:
    pcm = np.full(int(seconds * SR), 10000, dtype=np.int16)

    spans = parakeet_backend.spans(pcm, SR, 60.0)

    assert spans[0][0] == 0
    assert spans[-1][1] == len(pcm)
    assert all(a[1] == b[0] for a, b in itertools.pairwise(spans))
    assert all(0 < end - start <= 60 * SR for start, end in spans)
    assert (len(spans) == 1) == (seconds <= 60)


async def test_cli_is_run_as_argv_with_no_shell(client: httpx.AsyncClient, cpp: dict[str, str], run: MagicMock) -> None:
    async with server.lifespan(server.app):
        await _post(client)

    argv = [cpp["PARAKEET_CPP_BIN"], "transcribe", "--model", cpp["PARAKEET_CPP_MODEL"]]
    assert run.call_args.args == ([*argv, "--input", "-", "--threads", "4", "--json", "--timestamps"],)
    assert set(run.call_args.kwargs) == {"input", "capture_output", "timeout"}
    assert run.call_args.kwargs["timeout"] == 120


@pytest.mark.parametrize(
    "failure",
    [
        _done(returncode=1, stderr=b"boom"),
        _done(b"x" * (parakeet_backend.CLI_MAX_STDOUT_BYTES + 1)),
        _done(b"\xff\xfe"),
        subprocess.TimeoutExpired("parakeet-cli", 120),
        _done(b"{bad SECRET_TRANSCRIPT"),
        _done(b'{"text":"SECRET_TRANSCRIPT"}'),
        _done(b'{"text":"SECRET_TRANSCRIPT","words":[{"w":"SECRET_TRANSCRIPT","start":"bad","end":1.0}]}'),
    ],
    ids=[
        "nonzero-exit",
        "oversize-stdout",
        "undecodable",
        "timeout",
        "malformed-json",
        "missing-words",
        "non-numeric-start",
    ],
)
async def test_cli_failure_fails_only_that_request(
    client: httpx.AsyncClient,
    cpp: dict[str, str],
    run: MagicMock,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    failure: Any,
) -> None:
    monkeypatch.setattr(logging.getLogger("voice-engine"), "propagate", True)
    run.side_effect = [failure, _done(_cli_json([("fine", 0.0, 0.5)]))]
    with caplog.at_level(logging.ERROR, logger="voice-engine"):
        async with server.lifespan(server.app):
            failed = await _post(client)
            assert failed.status_code == 500
            assert "SECRET_TRANSCRIPT" not in failed.text
            assert (await _post(client)).json() == _cpp_response("fine")
    assert "SECRET_TRANSCRIPT" not in caplog.text
    for record in caplog.records:
        if record.exc_info and record.exc_info[1] is not None:
            assert "SECRET_TRANSCRIPT" not in str(record.exc_info[1])


def test_timeout_kills_the_child(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    pid_file = tmp_path / "pid"
    binary = _script(tmp_path / "slow", f"echo $$ > {pid_file}\nexec sleep 30")
    monkeypatch.setattr(parakeet_backend, "CLI_TIMEOUT_SEC", 1.0)

    with pytest.raises(RuntimeError, match="timed out"):
        parakeet_backend.transcribe_piece(parakeet_backend.ParakeetCppConfig(binary, "m"), b"")

    with pytest.raises(ProcessLookupError):
        os.kill(int(pid_file.read_text()), 0)


def test_logged_stderr_is_truncated(run: MagicMock) -> None:
    run.return_value = _done(returncode=2, stderr=b"e" * 2000)

    with pytest.raises(RuntimeError) as caught:
        parakeet_backend.transcribe_piece(parakeet_backend.ParakeetCppConfig("b", "m"), b"")

    assert str(caught.value) == "parakeet-cli exited 2: " + "e" * 500


async def test_only_one_cli_child_runs_at_a_time(
    client: httpx.AsyncClient, cpp: dict[str, str], run: MagicMock, monkeypatch: pytest.MonkeyPatch
) -> None:
    _set_audio(monkeypatch, 130)
    active: list[int] = []
    peaks: list[int] = []

    def slow(*_args: Any, **_kwargs: Any) -> subprocess.CompletedProcess[bytes]:
        active.append(1)
        peaks.append(len(active))
        time.sleep(0.02)
        active.pop()
        return _done()

    run.side_effect = slow
    async with server.lifespan(server.app):
        await asyncio.gather(_post(client), _post(client))

    assert len(peaks) == 6
    assert max(peaks) == 1


def _piece_tag(wav: bytes) -> str:
    """First PCM sample of a piece: tells the two requests' audio apart."""
    with wave.open(io.BytesIO(wav)) as piece:
        return str(int.from_bytes(piece.readframes(1), "little", signed=True))


async def test_concurrent_requests_alternate_per_piece(
    client: httpx.AsyncClient, cpp: dict[str, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    librosa = MagicMock()
    librosa.load.side_effect = [
        (np.full(130 * SR, 0.5, dtype=np.float32), SR),
        (np.full(130 * SR, 0.25, dtype=np.float32), SR),
    ]
    monkeypatch.setattr(server, "librosa", librosa)
    events: list[str] = []

    def piece(_config: object, wav: bytes) -> parakeet_backend.PieceTranscript:
        tag = _piece_tag(wav)
        events.append(f"start {tag}")
        time.sleep(0.2)
        events.append(f"finish {tag}")
        return parakeet_backend.PieceTranscript(
            text="piece",
            words=(parakeet_backend.TimedWord("piece", 0.0, 60.0),),
        )

    monkeypatch.setattr(parakeet_backend, "transcribe_piece", piece)
    async with server.lifespan(server.app):
        first = asyncio.create_task(_post(client))
        await asyncio.sleep(0.05)
        second = asyncio.create_task(_post(client))
        await asyncio.gather(first, second)

    head = events[:4]
    assert head[1] == head[0].replace("start", "finish")
    assert head[2].startswith("start")
    assert head[2] != head[0]
    assert head[3] == head[2].replace("start", "finish")


async def test_cancelled_request_keeps_lock_until_orphan_child_exits(
    client: httpx.AsyncClient, cpp: dict[str, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    events: list[str] = []

    def piece(_config: object, _wav: bytes) -> parakeet_backend.PieceTranscript:
        events.append("start")
        time.sleep(0.4)
        events.append("finish")
        return parakeet_backend.PieceTranscript(
            text="piece",
            words=(parakeet_backend.TimedWord("piece", 0.0, 0.5),),
        )

    monkeypatch.setattr(parakeet_backend, "transcribe_piece", piece)
    async with server.lifespan(server.app):
        doomed = asyncio.create_task(_post(client))
        while "start" not in events:
            await asyncio.sleep(0.01)
        doomed.cancel()
        with pytest.raises(asyncio.CancelledError):
            await doomed
        assert events == ["start"]

        assert (await _post(client)).status_code == 200

    assert events == ["start", "finish", "start", "finish"]


async def test_cpp_backend_answers_503_when_config_is_not_loaded(
    client: httpx.AsyncClient, cpp: dict[str, str]
) -> None:
    assert (await _post(client)).status_code == 503


async def test_transcribed_log_carries_backend_and_chunks(
    client: httpx.AsyncClient,
    cpp: dict[str, str],
    run: MagicMock,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    _set_audio(monkeypatch, 130)
    # voice-engine sets propagate=False at import; caplog reads from the root logger.
    monkeypatch.setattr(logging.getLogger("voice-engine"), "propagate", True)
    with caplog.at_level(logging.INFO, logger="voice-engine"):
        async with server.lifespan(server.app):
            await _post(client)

    record = next(r for r in caplog.records if r.getMessage() == "Transcribed audio")
    assert getattr(record, "backend", None) == "parakeet-cpp"
    assert getattr(record, "chunks", None) == 3


@pytest.mark.parametrize(
    ("key", "value", "message"),
    [
        ("PARAKEET_CPP_BIN", "", "needs PARAKEET_CPP_BIN"),
        ("PARAKEET_CPP_MODEL", "", "needs PARAKEET_CPP_BIN"),
        ("PARAKEET_CPP_BIN", "/nonexistent", "not an executable"),
        ("PARAKEET_CPP_MODEL", "/nonexistent", "not a file"),
        ("PARAKEET_CPP_MODEL", __file__, "sha256 mismatch"),
    ],
)
async def test_startup_raises_on_bad_config(
    cpp: dict[str, str], monkeypatch: pytest.MonkeyPatch, key: str, value: str, message: str
) -> None:
    monkeypatch.setenv(key, value)

    with pytest.raises(RuntimeError, match=message):
        async with server.lifespan(server.app):
            pass


async def test_startup_raises_on_unknown_backend(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(server, "STT_BACKEND", "whisper")

    with pytest.raises(RuntimeError, match="Unknown STT_BACKEND"):
        async with server.lifespan(server.app):
            pass


async def test_health_reports_the_cpp_backend(client: httpx.AsyncClient, cpp: dict[str, str]) -> None:
    async with server.lifespan(server.app):
        body = (await client.get("/health")).json()

    assert body["asr_loaded"] is True
    assert body["stt_backend"] == "parakeet-cpp"


async def test_health_default_shape_is_unchanged(client: httpx.AsyncClient, mock_asr: MagicMock) -> None:
    body = (await client.get("/health")).json()

    assert set(body) == {"status", "asr_loaded", "tts_loaded", "voices_loaded"}


async def test_gap_retry_recovers_middle_loud_hole(
    client: httpx.AsyncClient, cpp: dict[str, str], run: MagicMock, monkeypatch: pytest.MonkeyPatch
) -> None:
    _set_audio(monkeypatch, 10)
    run.side_effect = [
        _done(_cli_json([("hello", 0.5, 1.5), ("world", 6.0, 9.5)])),
        _done(_cli_json([("missing", 0.5, 1.5), ("middle", 2.0, 3.0)])),
    ]
    async with server.lifespan(server.app):
        response = await _post(client)

    assert run.call_count == 2
    # Retry covers [gap_start - 0.2, gap_end] = [1.3, 6.0] -> 4.7 s.
    assert _wav_frames(run.call_args_list[1].kwargs["input"]) == round(4.7 * SR)
    assert response.json() == _cpp_response("hello missing middle world")


async def test_gap_retry_recovers_head_loud_hole_clamped_at_zero(
    client: httpx.AsyncClient, cpp: dict[str, str], run: MagicMock, monkeypatch: pytest.MonkeyPatch
) -> None:
    _set_audio(monkeypatch, 8)
    run.side_effect = [
        _done(_cli_json([("after", 4.0, 7.5)])),
        _done(_cli_json([("before", 0.0, 1.0), ("it", 1.5, 2.5)])),
    ]
    async with server.lifespan(server.app):
        response = await _post(client)

    assert run.call_count == 2
    assert _wav_frames(run.call_args_list[1].kwargs["input"]) == 4 * SR
    assert response.json() == _cpp_response("before it after")


async def test_gap_retry_recovers_tail_loud_hole(
    client: httpx.AsyncClient, cpp: dict[str, str], run: MagicMock, monkeypatch: pytest.MonkeyPatch
) -> None:
    _set_audio(monkeypatch, 8)
    run.side_effect = [
        _done(_cli_json([("start", 0.5, 3.0)])),
        _done(_cli_json([("ending", 0.5, 1.5), ("words", 2.0, 3.0)])),
    ]
    async with server.lifespan(server.app):
        response = await _post(client)

    assert run.call_count == 2
    # Retry covers [3.0 - 0.2, 8.0] = [2.8, 8.0] -> 5.2 s.
    assert _wav_frames(run.call_args_list[1].kwargs["input"]) == round(5.2 * SR)
    assert response.json() == _cpp_response("start ending words")


async def test_gap_retry_recovers_loud_piece_with_empty_words(
    client: httpx.AsyncClient, cpp: dict[str, str], run: MagicMock, monkeypatch: pytest.MonkeyPatch
) -> None:
    _set_audio(monkeypatch, 4)
    run.side_effect = [
        _done(_cli_json([], text="")),
        _done(_cli_json([("recovered", 0.5, 1.5), ("speech", 2.0, 3.0)])),
    ]
    async with server.lifespan(server.app):
        response = await _post(client)

    assert run.call_count == 2
    assert _wav_frames(run.call_args_list[1].kwargs["input"]) == 4 * SR
    assert response.json() == _cpp_response("recovered speech")


async def test_gap_retry_skips_silent_hole(
    client: httpx.AsyncClient, cpp: dict[str, str], run: MagicMock, monkeypatch: pytest.MonkeyPatch
) -> None:
    audio = np.full(10 * SR, 0.5, dtype=np.float32)
    audio[2 * SR : 6 * SR] = 0.0
    _set_audio_array(monkeypatch, audio)
    run.side_effect = [
        _done(_cli_json([("hello", 0.5, 2.0), ("world", 6.0, 9.5)], text="Hello, world.")),
    ]
    async with server.lifespan(server.app):
        response = await _post(client)

    assert run.call_count == 1
    assert response.json() == _cpp_response("Hello, world.")


async def test_gap_retry_skips_short_loud_gap(
    client: httpx.AsyncClient, cpp: dict[str, str], run: MagicMock, monkeypatch: pytest.MonkeyPatch
) -> None:
    _set_audio(monkeypatch, 8)
    run.side_effect = [
        _done(_cli_json([("first", 0.5, 2.0), ("second", 4.5, 7.5)], text="First, second.")),
    ]
    async with server.lifespan(server.app):
        response = await _post(client)

    assert run.call_count == 1
    assert response.json() == _cpp_response("First, second.")


async def test_gap_retry_skips_sparse_loud_burst_in_gap(
    client: httpx.AsyncClient, cpp: dict[str, str], run: MagicMock, monkeypatch: pytest.MonkeyPatch
) -> None:
    audio = np.full(10 * SR, 0.5, dtype=np.float32)
    # 4.0 s gap [2.0, 6.0] with only 1.0 s of loud audio [3.0, 4.0] (< GAP_LOUD_MIN_SEC).
    audio[2 * SR : 3 * SR] = 0.0
    audio[4 * SR : 6 * SR] = 0.0
    _set_audio_array(monkeypatch, audio)
    run.side_effect = [
        _done(_cli_json([("before", 0.5, 2.0), ("after", 6.0, 9.5)], text="Before, after.")),
    ]
    async with server.lifespan(server.app):
        response = await _post(client)

    assert run.call_count == 1
    assert response.json() == _cpp_response("Before, after.")


async def test_gap_retry_empty_result_warns_without_transcript_text(
    client: httpx.AsyncClient,
    cpp: dict[str, str],
    run: MagicMock,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    _set_audio(monkeypatch, 10)
    run.side_effect = [
        _done(
            _cli_json(
                [("PRIVATE_ALPHA", 0.5, 1.5), ("PRIVATE_OMEGA", 6.0, 9.5)],
                text="PRIVATE_ALPHA PRIVATE_OMEGA",
            )
        ),
        _done(_cli_json([], text="")),
    ]
    monkeypatch.setattr(logging.getLogger("voice-engine"), "propagate", True)
    with caplog.at_level(logging.INFO, logger="voice-engine"):
        async with server.lifespan(server.app):
            response = await _post(client)

    assert run.call_count == 2
    assert response.json() == _cpp_response("PRIVATE_ALPHA PRIVATE_OMEGA")
    warning = next(
        r
        for r in caplog.records
        if r.levelno == logging.WARNING and r.getMessage() == "parakeet-cpp gap retry returned no words"
    )
    assert getattr(warning, "piece", None) == 1
    assert getattr(warning, "gap_sec", None) == 4.5
    assert getattr(warning, "dropped_preroll", None) == 0
    for record in caplog.records:
        assert "PRIVATE_ALPHA" not in record.getMessage()
        assert "PRIVATE_OMEGA" not in record.getMessage()
        assert "PRIVATE_ALPHA" not in repr(record.__dict__)
        assert "PRIVATE_OMEGA" not in repr(record.__dict__)


async def test_gap_retry_all_preroll_dropped_warns_with_count_without_text(
    client: httpx.AsyncClient,
    cpp: dict[str, str],
    run: MagicMock,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    _set_audio(monkeypatch, 10)
    run.side_effect = [
        _done(
            _cli_json(
                [("PRIVATE_ALPHA", 0.5, 2.0), ("PRIVATE_OMEGA", 6.0, 9.5)],
                text="PRIVATE_ALPHA PRIVATE_OMEGA",
            )
        ),
        # Crossing duplicate of prev_word -> dropped by pre-roll dedup, leaving shifted empty.
        _done(_cli_json([("PRIVATE_ALPHA", 0.1, 0.4)])),
    ]
    monkeypatch.setattr(logging.getLogger("voice-engine"), "propagate", True)
    with caplog.at_level(logging.INFO, logger="voice-engine"):
        async with server.lifespan(server.app):
            response = await _post(client)

    assert run.call_count == 2
    assert response.json() == _cpp_response("PRIVATE_ALPHA PRIVATE_OMEGA")
    warning = next(
        r
        for r in caplog.records
        if r.levelno == logging.WARNING and r.getMessage() == "parakeet-cpp gap retry returned no words"
    )
    assert getattr(warning, "piece", None) == 1
    assert getattr(warning, "gap_sec", None) == 4.0
    assert getattr(warning, "dropped_preroll", None) == 1
    for record in caplog.records:
        assert "PRIVATE_ALPHA" not in record.getMessage()
        assert "PRIVATE_OMEGA" not in record.getMessage()
        assert "PRIVATE_ALPHA" not in repr(record.__dict__)
        assert "PRIVATE_OMEGA" not in repr(record.__dict__)


async def test_gap_retry_logs_summary_and_transcribed_metrics_without_text(
    client: httpx.AsyncClient,
    cpp: dict[str, str],
    run: MagicMock,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    _set_audio(monkeypatch, 10)
    run.side_effect = [
        _done(_cli_json([("SECRET_ONE", 0.5, 1.5), ("SECRET_THREE", 6.0, 9.5)])),
        _done(_cli_json([("SECRET_TWO", 1.0, 2.0)])),
    ]
    monkeypatch.setattr(logging.getLogger("voice-engine"), "propagate", True)
    with caplog.at_level(logging.INFO, logger="voice-engine"):
        async with server.lifespan(server.app):
            response = await _post(client)

    assert response.json() == _cpp_response("SECRET_ONE SECRET_TWO SECRET_THREE")
    summary = next(r for r in caplog.records if r.getMessage() == "parakeet-cpp retried speech gaps")
    assert summary.levelno == logging.INFO
    assert getattr(summary, "retries", None) == 1
    assert getattr(summary, "gap_sec", None) == 4.5

    transcribed = next(r for r in caplog.records if r.getMessage() == "Transcribed audio")
    assert getattr(transcribed, "gap_retries", None) == 1
    assert getattr(transcribed, "gap_retry_sec", None) == 4.5

    for record in caplog.records:
        for secret in ("SECRET_ONE", "SECRET_TWO", "SECRET_THREE"):
            assert secret not in record.getMessage()
            assert secret not in repr(record.__dict__)


async def test_gap_retry_never_loops_on_partial_recovery(
    client: httpx.AsyncClient, cpp: dict[str, str], run: MagicMock, monkeypatch: pytest.MonkeyPatch
) -> None:
    _set_audio(monkeypatch, 12)
    run.side_effect = [
        _done(_cli_json([("start", 0.5, 1.5), ("end", 10.0, 11.5)])),
        # Partial recovery leaves a 7.7 s loud gap [2.3, 10.0]; must not retry again.
        _done(_cli_json([("partial", 0.5, 1.0)])),
    ]
    async with server.lifespan(server.app):
        response = await _post(client)

    assert run.call_count == 2
    assert response.json() == _cpp_response("start partial end")


async def test_gap_retry_deduplicates_preroll_overlap(
    client: httpx.AsyncClient, cpp: dict[str, str], run: MagicMock, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Direct unit check of pre-roll boundary behavior (midpoint + prev_word crossing dedup).
    words = [
        parakeet_backend.TimedWord("dup_before", 0.0, 0.15),
        parakeet_backend.TimedWord("dup_exact", 0.0, 0.2),
        parakeet_backend.TimedWord("frag_mid", 0.0, 0.3),
        parakeet_backend.TimedWord("HELLO", 0.1, 0.4),
        parakeet_backend.TimedWord("bridge", 0.16, 0.6),
        parakeet_backend.TimedWord("inside", 0.5, 1.0),
    ]
    shifted = parakeet_backend.offset_retry_words(words, retry_start=1.8, gap_start=2.0, prev_word="hello")
    assert [w.word for w in shifted] == ["bridge", "inside"]
    assert shifted[0].start == pytest.approx(1.96)
    assert shifted[0].end == pytest.approx(2.4)
    assert shifted[1].start == pytest.approx(2.3)
    assert shifted[1].end == pytest.approx(2.8)

    # gap_start == 0.0 keeps all words including zero-length words at 0.0.
    zero_shifted = parakeet_backend.offset_retry_words(
        [parakeet_backend.TimedWord("zero", 0.0, 0.0)], retry_start=0.0, gap_start=0.0
    )
    assert zero_shifted == [parakeet_backend.TimedWord("zero", 0.0, 0.0)]

    # End-to-end check: late-crossing duplicate "Hello" and midpoint-in-preroll fragment "lo"
    # are dropped, while crossing new word "bridge" and in-gap "middle" are kept.
    _set_audio(monkeypatch, 10)
    run.side_effect = [
        _done(_cli_json([("hello", 0.5, 2.0), ("world", 6.0, 9.5)])),
        _done(_cli_json([("Hello", 0.1, 0.4), ("lo", 0.0, 0.3), ("bridge", 0.16, 0.6), ("middle", 1.0, 2.0)])),
    ]
    async with server.lifespan(server.app):
        response = await _post(client)

    assert run.call_count == 2
    assert response.json() == _cpp_response("hello bridge middle world")


async def test_gap_retry_retries_multiple_gaps_in_one_piece(
    client: httpx.AsyncClient,
    cpp: dict[str, str],
    run: MagicMock,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    _set_audio(monkeypatch, 18)
    run.side_effect = [
        _done(_cli_json([("one", 0.5, 2.0), ("three", 6.0, 8.0), ("five", 14.0, 17.5)])),
        _done(_cli_json([("mid1", 1.0, 2.0)])),
        _done(_cli_json([("mid2", 1.5, 2.5)])),
    ]
    monkeypatch.setattr(logging.getLogger("voice-engine"), "propagate", True)
    with caplog.at_level(logging.INFO, logger="voice-engine"):
        async with server.lifespan(server.app):
            response = await _post(client)

    assert run.call_count == 3
    assert _wav_frames(run.call_args_list[1].kwargs["input"]) == round(4.2 * SR)
    assert _wav_frames(run.call_args_list[2].kwargs["input"]) == round(6.2 * SR)
    assert response.json() == _cpp_response("one mid1 three mid2 five")

    transcribed = next(r for r in caplog.records if r.getMessage() == "Transcribed audio")
    assert getattr(transcribed, "gap_retries", None) == 2
    assert getattr(transcribed, "gap_retry_sec", None) == 10.0


async def test_gap_retry_recovers_hole_in_second_piece_of_multipiece_audio(
    client: httpx.AsyncClient, cpp: dict[str, str], run: MagicMock, monkeypatch: pytest.MonkeyPatch
) -> None:
    # 130 s audio with 0.4 s pauses at 50.0 s and 100.0 s -> cuts at 50.2 s and 100.2 s:
    # piece 1 = [0.0, 50.2), piece 2 = [50.2, 100.2), piece 3 = [100.2, 130.0).
    # Distinct amplitudes verify the retry slices piece-2-local bytes, not piece 1 or offset 0.
    audio = np.full(130 * SR, 0.25, dtype=np.float32)
    audio[50 * SR : round(50.4 * SR)] = 0.0
    audio[round(50.4 * SR) : 100 * SR] = 0.5
    # Piece-2 local retry window [9.8, 15.0) maps to global [60.0, 65.2).
    audio[60 * SR : round(65.2 * SR)] = 0.625
    audio[100 * SR : round(100.4 * SR)] = 0.0
    audio[round(100.4 * SR) :] = 0.75
    _set_audio_array(monkeypatch, audio)
    run.side_effect = [
        _done(_cli_json([("p1", 0.0, 50.2)])),
        _done(_cli_json([("p2_start", 0.5, 10.0), ("p2_end", 15.0, 49.5)])),
        _done(_cli_json([("p2_mid", 1.0, 2.0)])),
        _done(_cli_json([("p3", 0.0, 29.8)])),
    ]
    async with server.lifespan(server.app):
        response = await _post(client)

    assert run.call_count == 4
    retry_wav = run.call_args_list[2].kwargs["input"]
    expected_retry_pcm = parakeet_backend.to_pcm16(audio[60 * SR : round(65.2 * SR)])
    assert retry_wav == parakeet_backend.encode_wav(expected_retry_pcm, SR)
    assert _piece_tag(retry_wav) == str(int(0.625 * 32767))
    assert response.json() == _cpp_response("p1 p2_start p2_mid p2_end p3")


async def test_gap_retry_skips_quiet_noise_floor(
    client: httpx.AsyncClient, cpp: dict[str, str], run: MagicMock, monkeypatch: pytest.MonkeyPatch
) -> None:
    # 0.002 float -> int16 RMS ~65, well below GAP_LOUD_MIN_RMS (300.0).
    _set_audio_array(monkeypatch, np.full(10 * SR, 0.002, dtype=np.float32))
    run.side_effect = [
        _done(_cli_json([("start", 0.5, 2.0), ("end", 6.0, 9.5)], text="Start, end.")),
    ]
    async with server.lifespan(server.app):
        response = await _post(client)

    assert run.call_count == 1
    assert response.json() == _cpp_response("Start, end.")


async def test_gap_retry_recovers_loud_gap_in_mostly_silent_piece(
    client: httpx.AsyncClient, cpp: dict[str, str], run: MagicMock, monkeypatch: pytest.MonkeyPatch
) -> None:
    # >50% exact digital silence (median_rms == 0.0), with loud speech inside [2.0, 6.0].
    audio = np.zeros(12 * SR, dtype=np.float32)
    audio[2 * SR : 6 * SR] = 0.5
    _set_audio_array(monkeypatch, audio)
    run.side_effect = [
        _done(_cli_json([("start", 0.5, 2.0), ("end", 6.0, 11.5)])),
        _done(_cli_json([("recovered", 1.0, 2.0)])),
    ]
    async with server.lifespan(server.app):
        response = await _post(client)

    assert run.call_count == 2
    assert response.json() == _cpp_response("start recovered end")
    # An all-silent piece still produces no gaps.
    assert parakeet_backend.find_speech_gaps([], np.zeros(10 * SR, dtype=np.int16), SR) == []


@pytest.mark.parametrize(
    "raw_stdout",
    [
        "{bad SECRET_PAYLOAD",
        "[]",
        '{"text":"SECRET_PAYLOAD"}',
        '{"text":123,"words":[]}',
        '{"text":"SECRET_PAYLOAD","words":["not-a-dict"]}',
        '{"text":"SECRET_PAYLOAD","words":[{"w":123,"start":0.0,"end":1.0}]}',
        '{"text":"SECRET_PAYLOAD","words":[{"w":"SECRET_PAYLOAD","start":true,"end":1.0}]}',
        '{"text":"SECRET_PAYLOAD","words":[{"w":"SECRET_PAYLOAD","start":0.0,"end":false}]}',
        '{"text":"SECRET_PAYLOAD","words":[{"w":"SECRET_PAYLOAD","start":-0.1,"end":1.0}]}',
        '{"text":"SECRET_PAYLOAD","words":[{"w":"SECRET_PAYLOAD","start":NaN,"end":1.0}]}',
        '{"text":"SECRET_PAYLOAD","words":[{"w":"SECRET_PAYLOAD","start":0.0,"end":Infinity}]}',
    ],
)
def test_parse_cli_json_rejects_malformed_payloads_without_leaking_text(raw_stdout: str) -> None:
    with pytest.raises(RuntimeError) as caught:
        parakeet_backend.parse_cli_json(raw_stdout)

    assert "SECRET_PAYLOAD" not in str(caught.value)


def test_parse_cli_json_normalizes_words() -> None:
    raw = json.dumps(
        {
            "text": "  later earlier  ",
            "words": [
                {"w": " later ", "start": 2.0, "end": 1.5},
                {"w": "   ", "start": 1.0, "end": 1.2},
                {"w": "earlier", "start": 0.5, "end": 0.9},
            ],
        }
    )
    parsed = parakeet_backend.parse_cli_json(raw)

    assert parsed == parakeet_backend.PieceTranscript(
        text="later earlier",
        words=(
            parakeet_backend.TimedWord("earlier", 0.5, 0.9),
            parakeet_backend.TimedWord("later", 2.0, 2.0),
        ),
    )
