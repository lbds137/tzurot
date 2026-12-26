---
id: TASK-1678
title: 'Failed: footers do not name the second route, and one failure path ignores the footer style'
status: To Do
assignee: []
created_date: '2026-12-06T09:48:57Z'
labels:
  - area:bot-client
  - size:S
  - state:owner
dependencies: []
priority: medium
ordinal: 1651000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Lila 2026-12-05: "the via part works but not for failed requests". The route matters most on a failure.
Checked 2026-12-26 on origin/develop, by reading the code (what she saw on 12-05 was not reproduced): the first route is already named. `generationFailureResult.ts`, `exhaustedResponseFailure.ts` and the catch-all in `LLMGenerationHandler.ts` all set `providerUsed`, `buildErrorResultMetadataPassthrough` keeps it, and `buildFirstLine` in `footerLines.ts` adds `via z.ai` from it. Exceptions: the `off` style hides the whole model line, the words style drops the tag when the line is over budget, and a failure before AuthStep or a synthetic job-failure result has no provider to name.
What is left:
1. When both routes fail, `buildNoticeLine` says only `, both routes`. `fallbackProviderAttempted` holds the second route and is never named.
2. The catch-all in `LLMGenerationHandler.ts` does not pass `footerStyle`, so a failure outside the generation step renders in the default style whatever the user chose. Engineering fix, no question.
Owner question: When both routes fail, should the footer name them, for example "Failed: rate limited on z.ai and OpenRouter"?
Recommendation: yes - it is one short phrase and it answers the question she asked about "both routes" on 12-05.
Source: docs/local/deck-findings-1205-pm.md section 5.
Acceptance: a both-routes failure names both routes, or the owner says no; the catch-all passes `footerStyle`; each pinned by a test proven able to fail.
<!-- SECTION:DESCRIPTION:END -->
