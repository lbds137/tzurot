---
id: TASK-1617
title: >-
  Opt-out lookup costs one uncached read per job for users with no OpenRouter
  key
status: To Do
assignee: []
created_date: '2026-11-30T12:52:00Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1604000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: ProviderRouter.resolveRoute calls ApiKeyResolver.resolveProviderRoutingOptOut on every job that has a user. A user with no OpenRouter key never populates the userId-openrouter cache entry (a null result is not cached, per the docstring above resolveProviderRoutingOptOut in ApiKeyResolver.ts), so that user pays one findFirst per job. Raised by the PR #2848 reviews (round 1 item 2, round 2 item 3).

What: the obvious skip (resolve only when effectiveProvider is OpenRouter or a fallback is set) is UNSAFE. AuthStep.applyProactiveQuotaFallback via retargetRoute.ts resolveRetargetRoute moves a z.ai-direct route onto the user own OpenRouter key with keyProvenance user, and llmAuth.providerRoutingOptOut is spread from route.providerRoutingOptOut (postRouteLlmAuth.ts). A skip would silently re-pin an opted-out user on that hop. Two candidate shapes: (a) resolve the opt-out lazily at the point a user OpenRouter key is chosen (route decision AND retarget), or (b) negative-cache the no-key result in the shared entry, which changes resolveApiKey cost for every keyless user and needs the setKey invalidation path verified.

Acceptance: a keyless user costs zero extra DB reads per job on a warm cache; an opted-out user on a retargeted hop still gets no provider block (a test pins the retarget case); cost measured before and after.
<!-- SECTION:DESCRIPTION:END -->
