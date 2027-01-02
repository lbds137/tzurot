---
id: TASK-2047
title: Remove nemo and the STT_BACKEND switch
status: Deferred
assignee: []
created_date: '2027-01-02T06:21:15Z'
updated_date: '2027-01-02T06:21:39Z'
field_updated_at:
  status: '2027-01-02T06:21:39.526Z'
labels:
  - area:voice
  - size:M
dependencies: []
priority: medium
ordinal: 2004000
workflow_history:
  - at: '2027-01-02T06:21:21Z'
    status: To Do
  - at: '2027-01-02T06:21:39Z'
    from: To Do
    status: Deferred
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Trigger: after:2027-01-09

Condition: a week of production traffic on STT_BACKEND=parakeet-cpp (enabled 2027-01-02 06:09Z) without trouble. Before starting, verify Hebrew and other non-English voice messages behave no worse on parakeet-cpp than nemo.

Why: v3.9.0 shipped parakeet.cpp behind STT_BACKEND=parakeet-cpp with nemo kept as the fallback. Once parakeet-cpp proves stable for a week in production, carrying nemo_toolkit, its torch<2.16.0 pin, and the dual-backend switch adds image size, dependency caps, and maintenance surface for no benefit.

What: remove the nemo STT backend and the STT_BACKEND env-var switch from services/voice-engine (server.py, Dockerfile, requirements.txt, tests), lift any nemo-only torch/torchaudio caps if no longer needed, and update self-hosting and voice docs (docs/self-hosting.md, docs/architecture.md, docs/steam-deck/VOICE_ENGINE_PYTHON.md).

Related cards:
- TASK-2018 (upgrade nemo_toolkit to 3.x and lift torch<2.16.0 cap), TASK-1078 (nemo_toolkit NEMO_CACHE_DIR check — note owner-approval cleanup of ~/.cache/tzurot-voice-smoke/huggingface on that card), and TASK-2031 (nemo STT lock release on cancel) become obsolete when this lands (flip them to Ruled Out with rationale).
- Review TASK-2028 (already Done; added parakeet.cpp image wiring with nemo default — keep its parakeet.cpp binary/model pins while removing the nemo path and STT_BACKEND toggle).

Acceptance: nemo backend and STT_BACKEND switch removed; voice-engine image builds and tests pass with parakeet-cpp as the sole built-in STT backend; self-hosting docs updated; TASK-2018, TASK-1078, and TASK-2031 dispositioned.
<!-- SECTION:DESCRIPTION:END -->
