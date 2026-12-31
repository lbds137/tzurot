"""STT through the parakeet.cpp CLI, the opt-in alternative to the NeMo backend.

Enable (the default, STT_BACKEND=nemo, never imports this module):

- STT_BACKEND=parakeet-cpp
- PARAKEET_CPP_BIN: path to `parakeet-cli` from parakeet.cpp v0.6.1 (MIT),
  https://github.com/mudler/parakeet.cpp/releases/download/v0.6.1/parakeet-v0.6.1-bin-linux-cpu-x64.tar.gz
- PARAKEET_CPP_MODEL: path to the v3 q8_0 GGUF (CC-BY-4.0, converted from
  nvidia/parakeet-tdt-0.6b-v3),
  https://huggingface.co/mudler/parakeet-cpp-gguf/resolve/07a08a3a405d20c5434b9a1442f6e6cf571f57ad/tdt-0.6b-v3-q8_0.gguf
  sha256 4d69a4a6683f4f2d952bad794c1357ca6eb628027695b4699c5a9ad4cd07d757

The server image ships this module and the pinned binary and model at the
PARAKEET_CPP_* paths its Dockerfile sets; STT_BACKEND selects them.
"""

from __future__ import annotations

import hashlib
import io
import logging
import os
import subprocess
import wave
from dataclasses import dataclass
from typing import Any

import numpy as np
import numpy.typing as npt

logger = logging.getLogger("voice-engine")

# sha256 of the one model file this backend accepts.
PARAKEET_CPP_MODEL_SHA256: str = "4d69a4a6683f4f2d952bad794c1357ca6eb628027695b4699c5a9ad4cd07d757"
# A cut is searched for in the last this-many seconds of each window.
PAUSE_SEARCH_SEC: float = 15.0
# Length of the quietest stretch looked for; the cut lands at its middle.
PAUSE_LENGTH_SEC: float = 0.4
# Step between candidate stretches.
PAUSE_STRIDE_SEC: float = 0.05
# Loudness is summed over every this-many-th sample of a candidate.
PAUSE_SAMPLE_STEP: int = 8
# Wall-clock limit per piece; subprocess.run kills the child when it expires.
CLI_TIMEOUT_SEC: float = 120.0
# Threads handed to the CLI.
CLI_THREADS: int = 4
# subprocess.run(capture_output=True) buffers the child's whole stdout before
# this check, so the cap bounds the response size, not the child's memory.
CLI_MAX_STDOUT_BYTES: int = 2_000_000
# Most stderr characters carried into an error (and so into the log).
CLI_STDERR_LOG_CHARS: int = 500
# Read size for hashing the ~1 GB model file.
_HASH_CHUNK_BYTES: int = 1024 * 1024


@dataclass(frozen=True)
class ParakeetCppConfig:
    """A binary and model that passed startup validation."""

    binary: str
    model: str


def validate_config(binary: str | None, model: str | None) -> ParakeetCppConfig:
    """Check the binary and the pinned model; raise RuntimeError before serving on any mismatch."""
    if not binary or not model:
        raise RuntimeError("STT_BACKEND=parakeet-cpp needs PARAKEET_CPP_BIN and PARAKEET_CPP_MODEL")
    if not os.path.isfile(binary) or not os.access(binary, os.X_OK):
        raise RuntimeError(f"PARAKEET_CPP_BIN is not an executable file: {binary}")
    if not os.path.isfile(model):
        raise RuntimeError(f"PARAKEET_CPP_MODEL is not a file: {model}")
    digest = hashlib.sha256()
    with open(model, "rb") as handle:
        while chunk := handle.read(_HASH_CHUNK_BYTES):
            digest.update(chunk)
    if digest.hexdigest() != PARAKEET_CPP_MODEL_SHA256:
        raise RuntimeError(f"PARAKEET_CPP_MODEL sha256 mismatch: {model}")
    logger.info("parakeet.cpp ready, model sha256 verified", extra={"binary": binary, "model": model})
    return ParakeetCppConfig(binary=binary, model=model)


def to_pcm16(audio: npt.NDArray[np.floating[Any]]) -> npt.NDArray[np.int16]:
    """Float audio in [-1, 1] to 16-bit PCM, clipped to +/-32767."""
    pcm: npt.NDArray[np.int16] = (np.clip(audio, -1.0, 1.0) * 32767).astype(np.int16)
    return pcm


def spans(pcm: npt.NDArray[np.int16], sample_rate: int, window_sec: float) -> list[tuple[int, int]]:
    """Contiguous (start, end) sample spans of at most `window_sec`, cut at pauses, no overlap.

    Each cut is the middle of the quietest stretch in the last PAUSE_SEARCH_SEC of
    the window (the first one on a tie).
    """
    total = len(pcm)
    window = int(window_sec * sample_rate)
    pause = int(PAUSE_LENGTH_SEC * sample_rate)
    stride = int(PAUSE_STRIDE_SEC * sample_rate)

    def loudness(at: int) -> int:
        return int(np.abs(pcm[at : at + pause : PAUSE_SAMPLE_STEP].astype(np.int32)).sum())

    out: list[tuple[int, int]] = []
    start = 0
    while total - start > window:
        first = start + int((window_sec - PAUSE_SEARCH_SEC) * sample_rate)
        end = min(range(first, start + window - pause, stride), key=loudness) + pause // 2
        out.append((start, end))
        start = end
    out.append((start, total))
    return out


def encode_wav(pcm: npt.NDArray[np.int16], sample_rate: int) -> bytes:
    """Mono 16-bit WAV, in memory."""
    buf = io.BytesIO()
    with wave.open(buf, "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(sample_rate)
        out.writeframes(pcm.tobytes())
    return buf.getvalue()


def _stderr_snippet(stderr: bytes | None) -> str:
    return (stderr or b"").decode(errors="replace")[:CLI_STDERR_LOG_CHARS]


def transcribe_piece(config: ParakeetCppConfig, wav_bytes: bytes) -> str:
    """Run the CLI on one WAV fed over stdin; raise on timeout, nonzero exit or bad output."""
    argv = [config.binary, "transcribe", "--model", config.model, "--input", "-", "--threads", str(CLI_THREADS)]
    try:
        result = subprocess.run(argv, input=wav_bytes, capture_output=True, timeout=CLI_TIMEOUT_SEC)
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError(f"parakeet-cli timed out: {_stderr_snippet(exc.stderr)}") from None
    if result.returncode != 0:
        raise RuntimeError(f"parakeet-cli exited {result.returncode}: {_stderr_snippet(result.stderr)}")
    if len(result.stdout) > CLI_MAX_STDOUT_BYTES:
        raise RuntimeError(f"parakeet-cli output too large: {len(result.stdout)} bytes")
    return result.stdout.decode().strip()
