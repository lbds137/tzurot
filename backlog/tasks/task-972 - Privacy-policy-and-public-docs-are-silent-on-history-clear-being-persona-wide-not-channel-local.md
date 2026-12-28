---
id: TASK-972
title: >-
  Privacy policy and public docs are silent on /history clear being
  persona-wide, not channel-local
status: Done
assignee: []
created_date: '2026-09-13T23:23:00Z'
updated_date: '2026-12-28T19:11:53Z'
labels:
  - area:docs
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 968000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: found 2026-09-13 by the TASK-966 outward sweep. /history clear writes a context epoch keyed (user, personality, persona) with no channel column, so it hides older messages for that character in EVERY channel, including the cross-channel feed. Three public or in-app surfaces describe it without saying so: docs/legal/PRIVACY_POLICY.md (~121) calls it a soft reset with undo; docs/guides/getting-started.md (~72) says it resets the recent conversation, which reads channel-local; the Discord command description in services/bot-client/src/commands/history/index.ts (~285) says Clear conversation context (soft reset), no scope word. All three are rendered live or shown in the client. None is factually wrong, each is silent on the scope a user would most likely assume wrongly. Owner ruled 2026-09-13 that the TASK-966 PR fixes the guide and the command description only; the legal surface was held back as an owner call.
Fix shape: add a scope phrase to the privacy-policy History bullet naming that the clear applies to that character across every channel you share with it. One sentence, no policy change — the described behavior is unchanged, only stated. Verify against the shipped code at the time of writing rather than this description, since TASK-966 changes what purge does but NOT what clear does.
Acceptance: the privacy-policy History bullet states the scope of a clear; the wording matches the guide and the command description so the three surfaces agree.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Owner decision 2026-10-04 (AskUserQuestion, chose the recommendation): add the persona-wide scope phrase to the privacy policy line (accuracy fix, no policy change; bump Last updated).

Shipped in PR #3172 (b1c9c91b8). Added persona-wide everywhere scope phrase to /history clear in docs/legal/PRIVACY_POLICY.md.
<!-- SECTION:NOTES:END -->
