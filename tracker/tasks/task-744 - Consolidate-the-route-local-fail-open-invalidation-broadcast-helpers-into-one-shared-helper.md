---
id: TASK-744
title: >-
  Convert the remaining per-file cache-invalidation copies onto
  tryInvalidateCache
status: To Do
assignee: []
created_date: '2026-08-23T12:28:00Z'
updated_date: '2026-12-05T17:10:48Z'
labels:
  - area:api-gateway
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 744000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PR #2192 review (round 1, finding 3, not blocking). The fail-open broadcast shape - if service undefined return; try await publish; catch warn - now exists as 4 named per-file helper copies (user/persona/crud.ts + override.ts broadcastPersonaInvalidation; user/channel/activate.ts + deactivate.ts broadcastChannelActivationInvalidation) plus at least 4 older inline copies (user/persona/default.ts, user/{stt,tts,model}-override.ts). One generic helper (service, publish callback, warn logger) fits under the 2-callback ceiling per the reviewer sketch in the #2192 review.

Fix shape: add the generic helper in a shared api-gateway util with a colocated test (fail-open pinned both ways), convert all ~8 sites, grep-enumerate with a positive control before claiming the sweep complete.

Acceptance: one helper, all enumerated sites converted, no per-file broadcast helper copies remain in api-gateway routes; each converted route keeps its existing seam tests green.

Member additions from the #2192 review rounds: dbSync.ts carries two inline
copies of the shape (users + personas broadcasts) and default.ts carries two
more (user-channel + persona-channel blocks) — so the enumeration at build
time is ~10 sites across persona/{crud,override,default}.ts,
channel/{activate,deactivate}.ts, admin/dbSync.ts, and the older inline
stt/tts/model-override + AccountEraserService copies. Re-derive the count by
grep before claiming it.

Status 2026-10-12 (backlog review Batch A): retitled, size S (the label was already size:S). `tryInvalidateCache(fn, context?)` already exists in services/api-gateway/src/utils/configOverrideHelpers.ts (colocated test pins fail-open both ways) and is wired across channel/configOverrides.ts, config-overrides.ts, model-override.ts, personality-config-overrides.ts, personality/default-config.ts, stt-override.ts, tts-override.ts and services/archivePromotion.ts. No new helper is needed. Verified with `git grep` on 2026-10-12, the remaining sites to convert are:
- named per-file copies: routes/user/channel/activate.ts:33 and routes/user/channel/deactivate.ts:29 (`broadcastChannelActivationInvalidation`); routes/user/persona/crud.ts:40 and routes/user/persona/override.ts:44 (`broadcastPersonaInvalidation`);
- inline fail-open broadcasts still using the raw shape: routes/user/persona/default.ts (~lines 62-83, user + persona-channel blocks), routes/admin/dbSync.ts (~lines 186 and 212, the `invalidateAll` users + personas broadcasts), services/AccountEraserService.ts (~lines 112-117 and 184-187).
Re-derive the list by grep at build time before claiming the sweep complete.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Grounding update 2026-09-12 (drain batch 3 candidate screen): premise is
HALF-STALE, and the half that is stale is the one that sized the task.

The shared helper this task asks for ALREADY EXISTS:
`services/api-gateway/src/utils/configOverrideHelpers.ts` exports
`tryInvalidateCache(fn, context?)` — exactly the reviewer's sketch, one
callback plus a log-context object, well under the 2-callback ceiling. It
has a colocated test (`configOverrideHelpers.test.ts`) that pins fail-open
in both directions, and it is already wired at roughly 15 call sites across
seven route files (`channel/configOverrides.ts`, `config-overrides.ts`,
`model-override.ts`, `personality-config-overrides.ts`,
`personality/default-config.ts`, `stt-override.ts`, `tts-override.ts`).
Evidence: `git grep -n 'tryInvalidateCache' -- services/api-gateway/src`.

So the remaining work is NOT design-and-build plus a sweep; it is the sweep
alone — convert the four surviving named per-file copies
(`channel/activate.ts`, `channel/deactivate.ts`, `persona/crud.ts`,
`persona/override.ts`, still separate per
`git grep -ln 'broadcastPersonaInvalidation|broadcastChannelActivationInvalidation'`)
plus the older inline copies the description enumerates, onto the existing
helper. Re-derive the count by grep at build time as the description says.

The 2026-09-04 digest comment below states that no shared helper exists
anywhere under `services/api-gateway/src/utils/`. That is incorrect: its
evidence grep searched for the two per-file helper NAMES and for a
consolidated helper FILE, so a generic helper living inside an existing
util module could not match either pattern. Left in place as the record of
what was searched; this note supersedes its conclusion.

Not batched into drain batch 3: the grounding pass confirmed zero file
overlap with TASK-743 (that unit touches the gateway bootstrap and two
resolver construction sites; this one touches ~10 route files), so riding it
along would have roughly tripled the diff for a low-priority consolidation.

Member addition from ultrareview 2026-12-05 (raises this to medium: user-visible): services/api-gateway/src/routes/wallet/setKey.ts:116-117 and wallet/removeKey.ts:66 await the cache-invalidation publish with no fail-open wrapper; BaseCacheInvalidationService.publish rethrows (BaseCacheInvalidationService.ts:367-370), so a Redis publish failure after the DB write committed returns 500 (setKey also skips the notify opt-in stamp; removeKey retries then 404). Convert both onto tryInvalidateCache. Code-read only, not runtime-confirmed.
<!-- SECTION:NOTES:END -->

## Comments

<!-- COMMENTS:BEGIN -->
author: digest-pass
created: 2026-09-04 19:38
---
Pass 2026-09-04 (TASK-888 half 1, priority-low digest): KEEP. `broadcastPersonaInvalidation`/`broadcastChannelActivationInvalidation` are still separately defined in `channel/activate.ts`, `channel/deactivate.ts`, `persona/crud.ts`, and `persona/override.ts` — no shared helper exists anywhere under `services/api-gateway/src/utils/`. Real, growing duplication (the task's own member-addition note puts the count at ~10 sites); a genuine DRY debt with the 2-callback-ceiling test already passed by the reviewer's sketch. Evidence: `git grep -ln "broadcastPersonaInvalidation\|broadcastChannelActivationInvalidation" services/api-gateway/src` → 4 per-file copies, no consolidated helper file found under `utils/`.
---
<!-- COMMENTS:END -->
