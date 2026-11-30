---
id: TASK-1615
title: 'Seam test: BYOK routing opt-out from ApiKeyResolver through GenerationStep'
status: To Do
assignee: []
created_date: '2026-11-30T07:50:00Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1602000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: providerRoutingOptOut.seam.test.ts starts at invokeModelAndClean/describeImage with hand-built opts. Each hop from the DB flag (ApiKeyResolver -> ProviderRouter.resolveRoute -> buildPostRouteLlmAuth -> GenerationStep -> generateWithDuplicateRetry) is unit-tested with the next hop mocked, so a field dropped at one link passes every test (fresh-context review of the TASK-1550 PR).

What: one wiring test that runs the real chain from a resolver whose stub DB row has providerRoutingOptOut true down to the fetch body, mocking only the network/DB boundary; assert no provider block on a user-key OpenRouter attempt and the pinned block on a system-key fallback hop. Also give cases (a) and (d) in the seam file distinct titles.

Acceptance: the test goes red when the flag is dropped at any one hop.
<!-- SECTION:DESCRIPTION:END -->
