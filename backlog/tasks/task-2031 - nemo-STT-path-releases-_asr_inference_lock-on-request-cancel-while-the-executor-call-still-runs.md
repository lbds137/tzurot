---
id: TASK-2031
title: >-
  nemo STT path releases _asr_inference_lock on request cancel while the
  executor call still runs
status: To Do
assignee: []
created_date: '2026-12-31T19:49:23Z'
updated_date: '2026-12-31T19:49:23Z'
labels:
  - area:voice
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1988000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PR #3203 round-1 claude-review finding 7 (medium), pre-existing on the nemo default path — deliberately NOT widened into #3203, whose promise is that the default path stays unchanged. Reviewer claim: on a client cancel mid-inference, `_asr_inference_lock` (server.py) is released while the `run_in_executor` NeMo call keeps running, so a follow-up request can start inference while the orphan still runs. Same overlap class the cpp path fixed per-piece in #3203 (acquire per piece, release tied to child exit, `await asyncio.shield(fut)`). Likely mechanism to verify first: `async with lock:` releases on CancelledError during unwind, but the executor thread ignores cancellation, so the lock frees while inference runs. Verify by reading the acquire/finally structure in server.py and a targeted test before building anything.

Fix shape: hold the lock until the executor work actually finishes — mirror the cpp invariant (shield the executor await so cancel unwinds the request at once, release only on executor completion), invariant comment beside the lock. If verification shows the executor overlap is bounded by something else (an internal NeMo lock), record that and close as ruled out with the evidence.

Acceptance: a cancelled nemo request cannot overlap a follow-up request's inference, pinned by a cancel-mid-inference test; invariant stated in a comment beside the lock.
<!-- SECTION:DESCRIPTION:END -->
