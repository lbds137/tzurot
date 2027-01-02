---
id: TASK-2028
title: Enable parakeet.cpp in the voice-engine image (default stays nemo)
status: Done
assignee: []
created_date: '2026-12-31T17:45:36Z'
updated_date: '2027-01-02T06:21:15Z'
field_updated_at:
  assignee: '2027-01-02T06:21:15.033Z'
labels:
  - area:voice
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1985000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: TASK-1078 (#3201, merged 2d0e3f3e) added the parakeet-cpp backend behind STT_BACKEND but the image ships server.py only — the module, binary and model never reach it, so the backend cannot run. Ordered by Deck 12-31 as the next unit after the minimatch dep PR, BEFORE TASK-2026.

What: one PR to develop. The voice-engine image gains: `parakeet_backend.py` (COPY), the pinned parakeet.cpp v0.6.1 `parakeet-cli` binary, and the tdt-0.6b-v3-q8_0 model — both downloaded at BUILD time (HF downloads must not sit on the boot path; Dockerfile cache notes) and verified against pinned sha256s at build. Binary sha256 273d9a4695edb9fa930235e219bd6b254624bbf84a8062bb8d98498a615c3a0d (3.7 MB); model sha256 4d69a4a6683f4f2d952bad794c1357ca6eb628027695b4699c5a9ad4cd07d757 (897 MB). Default STT_BACKEND stays nemo — no behavior change unless the env var flips (Deck handles flipping it on the dev test bot with Lila; this session never sets STT_BACKEND). Fold in the carried #3201 lows from docs/local/next-pr-lows.md § #3201 — the lock item is DECIDED (per-piece + release-on-child-exit, Fable second opinion 12-31, decision on the TASK-1078 card item (b)); apply it in this fold with the invariant comment, the alternation + cancel tests, and the falsifier watch on dev logs.

PR body: image size before and after (measured growth from the pinned artifacts: ~901 MB — under the ~1 GB line Deck set; if the real build shows more, tell Deck BEFORE merging), licences (MIT for the program, CC-BY-4.0 attribution for the model), rollback path (revert = image without the artifacts; backend unreachable with default env).

Acceptance: tests with pins in place; image builds; default-path behavior unchanged (nemo); Claude review; PR under 400 lines to develop. No production change or release. After it deploys to dev with nemo still default: check review finding 7 (NeMo import-time logs reaching raw stderr) in the dev logs, then message Deck. No clip lines or character names in this card or the PR.
<!-- SECTION:DESCRIPTION:END -->
