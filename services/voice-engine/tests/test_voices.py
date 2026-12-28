"""Tests for voice management endpoints."""

from __future__ import annotations

import asyncio
import threading
from pathlib import Path
from unittest.mock import MagicMock

import httpx
import pytest

import server as server_mod
from server import models, voice_cache

# Stored keys that belong to no slug in the delete tests: a different slug, a
# prefix of the slug, a longer or malformed version suffix, or a different separator.
NEIGHBOURS: list[str] = [
    "alice-bar",
    "alice_bar",
    "alicebar",
    "alice-bar_0a1b2c3d",
    "alice_0a1b2c3",
    "alice_0a1b2c3de",
]


def _seed_disk(voices_dir: Path, stem: str, ext: str = ".wav") -> Path:
    path = voices_dir / f"{stem}{ext}"
    path.write_bytes(b"RIFF" + b"\x00" * 16)
    return path


def _seed_memory(stem: str) -> None:
    voice_cache[stem] = {"state": "mock"}


async def test_list_voices_returns_cached(client: httpx.AsyncClient) -> None:
    voice_cache["alba"] = {"state": "mock"}
    voice_cache["bria"] = {"state": "mock"}

    response = await client.get("/v1/voices")

    assert response.status_code == 200
    body = response.json()
    voice_ids = [v["id"] for v in body["voices"]]
    assert "alba" in voice_ids
    assert "bria" in voice_ids


async def test_list_voices_empty(client: httpx.AsyncClient) -> None:
    response = await client.get("/v1/voices")

    assert response.status_code == 200
    assert response.json()["voices"] == []


async def test_register_voice_success(client: httpx.AsyncClient, mock_tts: MagicMock) -> None:
    response = await client.post(
        "/v1/voices/register",
        data={"voice_id": "test-voice"},
        files={"audio": ("test.wav", b"RIFF" + b"\x00" * 100, "audio/wav")},
    )

    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "ok"
    assert body["voice_id"] == "test-voice"
    assert "test-voice" in voice_cache


async def test_register_voice_rejects_path_traversal(client: httpx.AsyncClient, mock_tts: MagicMock) -> None:
    response = await client.post(
        "/v1/voices/register",
        data={"voice_id": "../etc/passwd"},
        files={"audio": ("test.wav", b"fake-audio", "audio/wav")},
    )

    assert response.status_code == 400
    assert "voice_id" in response.json()["detail"]


async def test_register_voice_accepts_longest_id(client: httpx.AsyncClient, mock_tts: MagicMock) -> None:
    response = await client.post(
        "/v1/voices/register",
        data={"voice_id": "a" * 80},
        files={"audio": ("test.wav", b"RIFF" + b"\x00" * 100, "audio/wav")},
    )

    assert response.status_code == 200


async def test_register_voice_rejects_too_long_id(client: httpx.AsyncClient, mock_tts: MagicMock) -> None:
    response = await client.post(
        "/v1/voices/register",
        data={"voice_id": "a" * 81},
        files={"audio": ("test.wav", b"fake-audio", "audio/wav")},
    )

    assert response.status_code == 400


async def test_register_voice_returns_503_when_model_not_loaded(client: httpx.AsyncClient) -> None:
    response = await client.post(
        "/v1/voices/register",
        data={"voice_id": "test-voice"},
        files={"audio": ("test.wav", b"fake-audio", "audio/wav")},
    )

    assert response.status_code == 503


async def test_register_voice_requires_auth(client: httpx.AsyncClient, mock_tts: MagicMock, api_key: str) -> None:
    response = await client.post(
        "/v1/voices/register",
        data={"voice_id": "test-voice"},
        files={"audio": ("test.wav", b"fake-audio", "audio/wav")},
    )

    assert response.status_code == 401


async def test_list_voices_requires_auth(client: httpx.AsyncClient, api_key: str) -> None:
    response = await client.get("/v1/voices")

    assert response.status_code == 401


def test_voice_cache_lru_eviction(monkeypatch: pytest.MonkeyPatch) -> None:
    """When cache exceeds MAX_VOICE_CACHE_SIZE, the oldest entry is evicted."""
    monkeypatch.setattr(server_mod, "MAX_VOICE_CACHE_SIZE", 3)

    server_mod._cache_voice("v1", {"state": "first"})
    server_mod._cache_voice("v2", {"state": "second"})
    server_mod._cache_voice("v3", {"state": "third"})
    assert len(voice_cache) == 3

    # Adding a 4th entry should evict the oldest (v1)
    server_mod._cache_voice("v4", {"state": "fourth"})
    assert len(voice_cache) == 3
    assert "v1" not in voice_cache
    assert "v2" in voice_cache
    assert "v3" in voice_cache
    assert "v4" in voice_cache


def test_voice_cache_lru_refresh(monkeypatch: pytest.MonkeyPatch) -> None:
    """Re-caching an existing voice refreshes its LRU position."""
    monkeypatch.setattr(server_mod, "MAX_VOICE_CACHE_SIZE", 3)

    server_mod._cache_voice("v1", {"state": "first"})
    server_mod._cache_voice("v2", {"state": "second"})
    server_mod._cache_voice("v3", {"state": "third"})

    # Refresh v1 — it becomes newest
    server_mod._cache_voice("v1", {"state": "refreshed"})

    # Adding v4 should evict v2 (now oldest), not v1
    server_mod._cache_voice("v4", {"state": "fourth"})
    assert "v1" in voice_cache
    assert "v2" not in voice_cache
    assert "v3" in voice_cache
    assert "v4" in voice_cache


async def test_registered_m4a_voice_is_found_on_disk(
    client: httpx.AsyncClient, mock_tts: MagicMock, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A registered .m4a voice is persisted and must be found by the lazy loader."""
    monkeypatch.setenv("VOICES_DIR", str(tmp_path))
    response = await client.post(
        "/v1/voices/register",
        data={"voice_id": "m4a-voice"},
        files={"audio": ("clip.m4a", b"fake-m4a", "audio/mp4")},
    )
    assert response.status_code == 200
    voice_cache.clear()

    found = server_mod._find_voice_on_disk("m4a-voice")

    assert found is not None
    assert found.endswith(".m4a")


# ---------------------------------------------------------------------------
# DELETE /v1/voices/{slug}
# ---------------------------------------------------------------------------


async def test_delete_removes_bare_key_and_every_version(
    client: httpx.AsyncClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("VOICES_DIR", str(tmp_path))
    keys = ["alice", "alice_0a1b2c3d", "alice_ffffffff"]
    _seed_disk(tmp_path, "alice", ".wav")
    _seed_disk(tmp_path, "alice", ".m4a")
    _seed_disk(tmp_path, "alice_0a1b2c3d", ".mp3")
    _seed_disk(tmp_path, "alice_ffffffff", ".flac")
    for key in keys:
        _seed_memory(key)

    response = await client.delete("/v1/voices/alice")

    assert response.status_code == 200
    assert response.json() == {"status": "ok", "deleted": 3}
    assert list(tmp_path.iterdir()) == []
    assert not any(key in voice_cache for key in keys)


@pytest.mark.parametrize("keep", ["alice", "alice_0a1b2c3d"])
async def test_keep_survives_in_memory_and_on_disk(
    client: httpx.AsyncClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, keep: str
) -> None:
    monkeypatch.setenv("VOICES_DIR", str(tmp_path))
    keys = ["alice", "alice_0a1b2c3d", "alice_ffffffff"]
    for key in keys:
        _seed_disk(tmp_path, key, ".wav")
        _seed_memory(key)

    response = await client.delete("/v1/voices/alice", params={"keep": keep})

    assert response.status_code == 200
    assert response.json() == {"status": "ok", "deleted": 2}
    assert {path.stem for path in tmp_path.iterdir()} == {keep}
    assert set(voice_cache) == {keep}


async def test_neighbour_names_survive_delete(
    client: httpx.AsyncClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("VOICES_DIR", str(tmp_path))
    _seed_disk(tmp_path, "alice", ".wav")
    _seed_memory("alice")
    for name in NEIGHBOURS:
        _seed_disk(tmp_path, name, ".wav")
        _seed_memory(name)

    response = await client.delete("/v1/voices/alice")

    assert response.status_code == 200
    assert response.json() == {"status": "ok", "deleted": 1}
    assert {path.stem for path in tmp_path.iterdir()} == set(NEIGHBOURS)
    assert set(voice_cache) == set(NEIGHBOURS)


async def test_disk_only_and_memory_only_entries_are_removed(
    client: httpx.AsyncClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("VOICES_DIR", str(tmp_path))
    disk_file = _seed_disk(tmp_path, "alice_ffffffff", ".ogg")
    _seed_memory("alice_0a1b2c3d")

    response = await client.delete("/v1/voices/alice")

    assert response.status_code == 200
    assert response.json() == {"status": "ok", "deleted": 2}
    assert not disk_file.exists()
    assert "alice_0a1b2c3d" not in voice_cache


@pytest.mark.parametrize("with_directory", [True, False], ids=["empty-directory", "missing-directory"])
async def test_nothing_matched_returns_zero(
    client: httpx.AsyncClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, with_directory: bool
) -> None:
    voices_dir = tmp_path / "voices"
    if with_directory:
        voices_dir.mkdir()
    monkeypatch.setenv("VOICES_DIR", str(voices_dir))

    response = await client.delete("/v1/voices/alice")

    assert response.status_code == 200
    assert response.json() == {"status": "ok", "deleted": 0}


@pytest.mark.parametrize("slug", ["bad.name", "x%20y", "a" * 81])
async def test_delete_rejects_invalid_slug(
    client: httpx.AsyncClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, slug: str
) -> None:
    monkeypatch.setenv("VOICES_DIR", str(tmp_path))
    kept = _seed_disk(tmp_path, "alice", ".wav")

    response = await client.delete(f"/v1/voices/{slug}")

    assert response.status_code == 400
    assert kept.exists()


@pytest.mark.parametrize("keep", ["bad.name", "bob_0a1b2c3d", "alice_0a1b2c3", "alice_0A1B2C3D", "alice-bar"])
async def test_delete_rejects_invalid_keep(
    client: httpx.AsyncClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, keep: str
) -> None:
    monkeypatch.setenv("VOICES_DIR", str(tmp_path))
    kept = _seed_disk(tmp_path, "alice", ".wav")
    _seed_memory("alice")

    response = await client.delete("/v1/voices/alice", params={"keep": keep})

    assert response.status_code == 400
    assert kept.exists()
    assert "alice" in voice_cache


async def test_delete_requires_auth(client: httpx.AsyncClient, api_key: str) -> None:
    response = await client.delete("/v1/voices/alice")

    assert response.status_code == 401


async def test_delete_works_without_tts_model(
    client: httpx.AsyncClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("VOICES_DIR", str(tmp_path))
    _seed_disk(tmp_path, "alice", ".wav")
    _seed_memory("alice")
    assert "tts" not in models

    response = await client.delete("/v1/voices/alice")

    assert response.status_code == 200
    assert response.json() == {"status": "ok", "deleted": 1}


async def test_delete_waits_for_register_in_flight(
    client: httpx.AsyncClient, mock_tts: MagicMock, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A delete issued while a register is between its file write and cache write must not be undone by it."""
    monkeypatch.setenv("VOICES_DIR", str(tmp_path))
    entered = threading.Event()
    release = threading.Event()

    def blocking_state(_path: str) -> dict[str, str]:
        entered.set()
        release.wait(timeout=10)
        return {"state": "raced"}

    mock_tts.get_state_for_audio_prompt.side_effect = blocking_state
    register = asyncio.create_task(
        client.post(
            "/v1/voices/register",
            data={"voice_id": "racer"},
            files={"audio": ("racer.wav", b"RIFF" + b"\x00" * 100, "audio/wav")},
        )
    )
    try:
        assert await asyncio.wait_for(asyncio.to_thread(entered.wait, 10), timeout=10)
        delete = asyncio.create_task(client.delete("/v1/voices/racer"))
        # Wait until the delete is queued on the register's voice lock, not for a fixed time.
        for _ in range(100_000):
            lock = server_mod._voice_locks.get("racer")
            if lock is not None and lock._waiters:
                break
            await asyncio.sleep(0)
        else:
            pytest.fail("delete never queued on the racer voice lock")
    finally:
        release.set()

    register_response = await asyncio.wait_for(register, timeout=10)
    delete_response = await asyncio.wait_for(delete, timeout=10)

    assert register_response.status_code == 200
    assert delete_response.status_code == 200
    assert "racer" not in voice_cache
    assert list(tmp_path.iterdir()) == []


async def test_delete_skips_symlink_pointing_outside_voices_folder(
    client: httpx.AsyncClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A stem match whose real path leaves the voices folder survives and is not counted."""
    voices_dir = tmp_path / "voices"
    voices_dir.mkdir()
    outside = tmp_path / "outside.wav"
    outside.write_bytes(b"RIFF" + b"\x00" * 16)
    (voices_dir / "escape.wav").symlink_to(outside)
    monkeypatch.setenv("VOICES_DIR", str(voices_dir))

    response = await client.delete("/v1/voices/escape")

    assert response.status_code == 200
    assert response.json() == {"status": "ok", "deleted": 0}
    assert outside.exists()
