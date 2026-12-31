"""Rollback-surface pins for the TTS stack in requirements.txt.

The pocket-tts 4.x model load and the tokenizers cap that keeps it importable
are a pair: loosening either one silently changes the voice engine's model or
its tokenizer API. These tests read the requirement lines themselves.
"""

from __future__ import annotations

from pathlib import Path

REQUIREMENTS = Path(__file__).resolve().parents[1] / "requirements.txt"


def _requirement_lines() -> list[str]:
    return [line.strip() for line in REQUIREMENTS.read_text(encoding="utf-8").splitlines()]


def test_pocket_tts_is_pinned_to_4x() -> None:
    assert "pocket-tts>=4.0.1,<5.0.0" in _requirement_lines()


def test_tokenizers_is_capped_below_1() -> None:
    assert "tokenizers<1.0.0" in _requirement_lines()
