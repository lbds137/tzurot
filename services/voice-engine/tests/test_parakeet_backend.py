"""Tests for the parakeet.cpp STT backend (STT_BACKEND=parakeet-cpp)."""

from __future__ import annotations

import asyncio
import hashlib
import io
import itertools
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


def _done(stdout: bytes = b"piece\n", returncode: int = 0, stderr: bytes = b"") -> subprocess.CompletedProcess[bytes]:
    return subprocess.CompletedProcess([], returncode, stdout, stderr)


def _script(path: Path, body: str) -> str:
    path.write_text(f"#!/bin/sh\n{body}\n")
    path.chmod(0o755)
    return str(path)


def _set_audio(monkeypatch: pytest.MonkeyPatch, seconds: float) -> None:
    librosa = MagicMock()
    librosa.load.return_value = (np.full(int(seconds * SR), 0.5, dtype=np.float32), SR)
    monkeypatch.setattr(server, "librosa", librosa)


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
    assert response.json() == {"text": " ".join(["piece"] * len(lengths))}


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
    _set_audio(monkeypatch, 130)
    run.side_effect = [_done(b"one\n"), _done(b"  \n"), _done(b"three\n")]
    async with server.lifespan(server.app):
        assert (await _post(client)).json() == {"text": "one three"}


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
    assert run.call_args.args == ([*argv, "--input", "-", "--threads", "4"],)
    assert set(run.call_args.kwargs) == {"input", "capture_output", "timeout"}
    assert run.call_args.kwargs["timeout"] == 120


@pytest.mark.parametrize(
    "failure",
    [
        _done(returncode=1, stderr=b"boom"),
        _done(b"x" * (parakeet_backend.CLI_MAX_STDOUT_BYTES + 1)),
        _done(b"\xff\xfe"),
        subprocess.TimeoutExpired("parakeet-cli", 120),
    ],
    ids=["nonzero-exit", "oversize-stdout", "undecodable", "timeout"],
)
async def test_cli_failure_fails_only_that_request(
    client: httpx.AsyncClient, cpp: dict[str, str], run: MagicMock, failure: Any
) -> None:
    run.side_effect = [failure, _done(b"fine")]
    async with server.lifespan(server.app):
        assert (await _post(client)).status_code == 500
        assert (await _post(client)).json() == {"text": "fine"}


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

    def piece(_config: object, wav: bytes) -> str:
        tag = _piece_tag(wav)
        events.append(f"start {tag}")
        time.sleep(0.2)
        events.append(f"finish {tag}")
        return "piece"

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

    def piece(_config: object, _wav: bytes) -> str:
        events.append("start")
        time.sleep(0.4)
        events.append("finish")
        return "piece"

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
