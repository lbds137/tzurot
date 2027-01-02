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
import json
import logging
import math
import os
import subprocess
import wave
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

import numpy as np
import numpy.typing as npt

logger = logging.getLogger("voice-engine")

# STT engine name and version reported on /v1/transcribe responses.
PARAKEET_CPP_ENGINE_NAME: str = "parakeet-cpp"
PARAKEET_CPP_ENGINE_VERSION: str = "parakeet.cpp-v0.6.1/tdt-0.6b-v3-q8_0"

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
# Minimum no-word interval length (seconds) eligible for gap retry; gaps < 3.0 s are not covered.
GAP_MIN_SEC: float = 3.0
# Minimum cumulative loud audio (seconds) inside a candidate gap to trigger a retry.
GAP_LOUD_MIN_SEC: float = 2.0
# Non-overlapping block size (seconds) for RMS loudness measurement.
GAP_BLOCK_SEC: float = 0.5
# Fraction of the piece's median block RMS above which a block counts as loud.
GAP_LOUD_RMS_RATIO: float = 0.5
# Absolute int16 PCM RMS floor (~-40.8 dBFS): prevents quiet room hiss from
# triggering retries when median_rms is tiny, and enables detecting loud dropped
# speech even when >50% of a piece is digital silence (normal speech with
# median_rms >= 600 keeps GAP_LOUD_RMS_RATIO * median_rms unchanged). Speech
# quieter than 300.0 int16 RMS (~-40.8 dBFS) is outside retry scope.
GAP_LOUD_MIN_RMS: float = 300.0
# Pre-roll seconds subtracted from gap_start on retry (clamped at 0.0).
GAP_RETRY_LEAD_SEC: float = 0.2


@dataclass(frozen=True)
class ParakeetCppConfig:
    """A binary and model that passed startup validation."""

    binary: str
    model: str


@dataclass(frozen=True)
class TimedWord:
    """One word with start/end timestamps in seconds from piece start."""

    word: str
    start: float
    end: float


@dataclass(frozen=True)
class PieceTranscript:
    """Parsed output of one parakeet-cli JSON transcription call."""

    text: str
    words: tuple[TimedWord, ...]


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


def _as_finite_float(val: object) -> float | None:
    if isinstance(val, bool) or not isinstance(val, int | float):
        return None
    result = float(val)
    return result if math.isfinite(result) else None


def _parse_word_entry(entry: object) -> TimedWord | None:
    if not isinstance(entry, dict):
        raise RuntimeError("parakeet-cli returned invalid word entry")
    raw_word = entry.get("w")
    start = _as_finite_float(entry.get("start"))
    end = _as_finite_float(entry.get("end"))
    if not isinstance(raw_word, str) or start is None or end is None or start < 0.0:
        raise RuntimeError("parakeet-cli returned invalid word entry")
    word = raw_word.strip()
    if not word:
        return None
    return TimedWord(word=word, start=start, end=max(start, end))


def parse_cli_json(raw_stdout: str) -> PieceTranscript:
    """Parse parakeet-cli --json --timestamps stdout into a validated PieceTranscript."""
    try:
        payload: object = json.loads(raw_stdout)
    except json.JSONDecodeError:
        raise RuntimeError("parakeet-cli returned invalid JSON") from None
    if not isinstance(payload, dict):
        raise RuntimeError("parakeet-cli returned unexpected JSON schema")
    raw_text = payload.get("text")
    raw_words = payload.get("words")
    if not isinstance(raw_text, str) or not isinstance(raw_words, list):
        raise RuntimeError("parakeet-cli returned unexpected JSON schema")

    parsed_words: list[TimedWord] = []
    for entry in raw_words:
        timed = _parse_word_entry(entry)
        if timed is not None:
            parsed_words.append(timed)
    parsed_words.sort(key=lambda w: (w.start, w.end))
    return PieceTranscript(text=raw_text.strip(), words=tuple(parsed_words))


def transcribe_piece(config: ParakeetCppConfig, wav_bytes: bytes) -> PieceTranscript:
    """Run the CLI on one WAV fed over stdin; raise on timeout, nonzero exit or bad output."""
    argv = [
        config.binary,
        "transcribe",
        "--model",
        config.model,
        "--input",
        "-",
        "--threads",
        str(CLI_THREADS),
        "--json",
        "--timestamps",
    ]
    try:
        result = subprocess.run(argv, input=wav_bytes, capture_output=True, timeout=CLI_TIMEOUT_SEC)
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError(f"parakeet-cli timed out: {_stderr_snippet(exc.stderr)}") from None
    if result.returncode != 0:
        raise RuntimeError(f"parakeet-cli exited {result.returncode}: {_stderr_snippet(result.stderr)}")
    if len(result.stdout) > CLI_MAX_STDOUT_BYTES:
        raise RuntimeError(f"parakeet-cli output too large: {len(result.stdout)} bytes")
    return parse_cli_json(result.stdout.decode())


def _candidate_gaps(words: Sequence[TimedWord], piece_sec: float) -> list[tuple[float, float]]:
    if not words:
        return [(0.0, piece_sec)]
    ordered = sorted(words, key=lambda w: (w.start, w.end))
    candidates: list[tuple[float, float]] = [(0.0, ordered[0].start)]
    cursor = ordered[0].end
    for w in ordered[1:]:
        if w.start > cursor:
            candidates.append((cursor, w.start))
        cursor = max(cursor, w.end)
    candidates.append((cursor, piece_sec))
    return candidates


def find_speech_gaps(
    words: Sequence[TimedWord],
    pcm: npt.NDArray[np.int16],
    sample_rate: int,
) -> list[tuple[float, float]]:
    """Find >= GAP_MIN_SEC no-word intervals containing >= GAP_LOUD_MIN_SEC of loud audio."""
    if len(pcm) == 0 or sample_rate <= 0:
        return []
    piece_sec = len(pcm) / sample_rate
    block_samples = round(GAP_BLOCK_SEC * sample_rate)
    if block_samples <= 0:
        return []
    n_blocks = len(pcm) // block_samples
    if n_blocks == 0:
        return []
    blocks = pcm[: n_blocks * block_samples].astype(np.float64).reshape(n_blocks, block_samples)
    block_rms: npt.NDArray[np.float64] = np.sqrt(np.mean(blocks * blocks, axis=1))
    median_rms = float(np.median(block_rms))
    threshold = max(GAP_LOUD_RMS_RATIO * median_rms, GAP_LOUD_MIN_RMS)

    midpoints = (np.arange(n_blocks, dtype=np.float64) + 0.5) * GAP_BLOCK_SEC
    loud_mask = block_rms > threshold
    gaps: list[tuple[float, float]] = []
    for gap_start, gap_end in _candidate_gaps(words, piece_sec):
        if gap_end - gap_start < GAP_MIN_SEC:
            continue
        in_gap = (midpoints >= gap_start) & (midpoints <= gap_end)
        loud_count = int(np.count_nonzero(in_gap & loud_mask))
        if loud_count * GAP_BLOCK_SEC >= GAP_LOUD_MIN_SEC:
            gaps.append((gap_start, gap_end))
    return gaps


def retry_slice_bounds(gap_start: float, gap_end: float, piece_sec: float) -> tuple[float, float]:
    """Compute retry window bounds with pre-roll lead, clamped to [0.0, piece_sec]."""
    return (max(0.0, gap_start - GAP_RETRY_LEAD_SEC), min(piece_sec, gap_end))


def slice_pcm_window(
    pcm: npt.NDArray[np.int16],
    sample_rate: int,
    start_sec: float,
    end_sec: float,
) -> npt.NDArray[np.int16]:
    """Slice a [start_sec, end_sec) window from PCM, clamped to valid sample bounds."""
    total = len(pcm)
    s = max(0, min(total, round(start_sec * sample_rate)))
    e = max(s, min(total, round(end_sec * sample_rate)))
    return pcm[s:e]


def offset_retry_words(
    words: Sequence[TimedWord],
    retry_start: float,
    gap_start: float,
    prev_word: str | None = None,
) -> list[TimedWord]:
    """Shift retry word timestamps into piece coordinates and drop pre-roll overlaps."""
    prev_folded = prev_word.casefold() if prev_word is not None else None
    shifted: list[TimedWord] = []
    for w in words:
        start = w.start + retry_start
        end = w.end + retry_start
        if gap_start > 0.0:
            midpoint = (start + end) / 2.0
            if midpoint <= gap_start:
                continue
            if prev_folded is not None and start < gap_start and w.word.casefold() == prev_folded:
                continue
        shifted.append(TimedWord(word=w.word, start=start, end=end))
    return shifted


def merge_piece_words(initial: PieceTranscript, recovered: Sequence[TimedWord]) -> str:
    """Return initial text unchanged when nothing was recovered, else merge words in timestamp order."""
    if not recovered:
        return initial.text
    # Rebuilding text via " ".join(w.word ...) relies on parakeet-cli v0.6.1 --json --timestamps
    # carrying punctuation and casing on words[].w tokens (observed on real-audio replay;
    # not guaranteed across CLI versions). Any tokens omitted from a partial words list
    # do not survive a merge.
    merged = sorted([*initial.words, *recovered], key=lambda w: (w.start, w.end))
    return " ".join(w.word for w in merged if w.word.strip())
