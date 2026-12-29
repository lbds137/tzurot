---
id: TASK-2018
title: Upgrade nemo_toolkit to 3.x and lift the torch<2.16.0 cap
status: To Do
assignee: []
created_date: '2026-12-29T10:01:48Z'
labels:
  - area:voice
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1976000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: services/voice-engine/Dockerfile caps torch and torchaudio below 2.16.0 (PR #3183) because PyTorch 2.16.0 removed torch.jit.script, which nemo_toolkit 2.7.3 still imports at module top (nemo/collections/common/parts/utils.py:175).

What: evaluate upgrading nemo_toolkit[asr] in services/voice-engine/requirements.txt from >=2.1.0,<3.0.0 to >=3.0.0,<4.0.0 (latest 3.1.1 on PyPI as of 2026-12-29), verify Parakeet TDT 0.6B v3 loading and NEMO_CACHE_DIR behavior (related: TASK-1078), and lift the <2.16.0 cap on torch and torchaudio in services/voice-engine/Dockerfile (also consider applying the cap via a constraints file to requirements.txt while any cap remains, PR #3183 low 1).

Acceptance: docker-build-smoke (voice-engine, services/voice-engine) passes python -c "import server" without the <2.16.0 cap, and a dev voice-engine boot loads Parakeet and serves health cleanly.
<!-- SECTION:DESCRIPTION:END -->
