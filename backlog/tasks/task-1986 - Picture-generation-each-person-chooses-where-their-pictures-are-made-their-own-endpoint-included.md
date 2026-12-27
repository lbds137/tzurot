---
id: TASK-1986
title: >-
  Picture generation: each person chooses where their pictures are made, their
  own endpoint included
status: Deferred
assignee: []
created_date: '2026-12-27T20:14:51Z'
labels:
  - area:ai-worker
  - size:L
dependencies: []
priority: medium
ordinal: 1944000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Lila, 2026-12-27: "I want it in Tzurot", after trying a picture model running on her own machine, and "it could be per user with customizable endpoints ideally". Not before 2027-01-11 (her ruling: no new epics until then).

What exists: generate_image is Phase 2 of docs/proposals/backlog/agentic-scaffolding.md (accepted; tool only, no command, guests get none, per-character imageEnabled), under doc-11 and TASK-1347. That design has one fixed provider, OpenRouter. This card adds a choice per person of where the picture is made.

Design notes, to settle in planning (not rulings):
1. The choice is stored per person, like their API keys: a hosted service with their own key, or their own endpoint. Anything secret is encrypted, and the new data gets an account export and deletion path.
2. A machine at home has no public address and should not get one. So "own endpoint" needs a second form: a small helper on that machine that connects out to Tzurot, picks up picture jobs and sends the results back. If the helper is offline, the character says so at once instead of waiting.
3. An endpoint address typed in by a person follows the rules in services/ai-worker/src/utils/safeExternalFetch.ts, plus limits on size and time.
4. Speed on the local model tried: 9 to 11 seconds for 1024x1024 at 10 steps, inside the design's 45-second limit once the model is loaded. A graphics card shared with a language model can make a job wait, so the wait counts toward the limit.
5. A model's own licence can be non-commercial. Check it again before any shared or default endpoint is offered.
6. The design relies on the provider's moderation, which a local model does not have. Decide what replaces it: at least Discord's age-restricted channel rule.

Depends on Phases 0 and 1 of the design (the tool loop) and on 2a (the progress line).

Acceptance: the design doc covers the per-person choice, the helper, offline behaviour and moderation, and Lila has agreed what people will see, before any code.

Deferred trigger: after:2027-01-11
<!-- SECTION:DESCRIPTION:END -->
