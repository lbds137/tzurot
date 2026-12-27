---
id: TASK-1678
title: >-
  Failed: footers do not name the second route, and one failure path ignores the
  footer style
status: Done
assignee: []
created_date: '2026-12-06T09:48:57Z'
updated_date: '2026-12-27T00:16:32Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1651000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Lila 2026-12-05: "the via part works but not for failed requests". The route matters most on a failure.
Checked 2026-12-26 on origin/develop, by reading the code (what she saw on 12-05 was not reproduced): the first route is already named. `generationFailureResult.ts`, `exhaustedResponseFailure.ts` and the catch-all in `LLMGenerationHandler.ts` all set `providerUsed`, `buildErrorResultMetadataPassthrough` keeps it, and `buildFirstLine` in `footerLines.ts` adds `via z.ai` from it. Exceptions: the `off` style hides the whole model line, the words style drops the tag when the line is over budget, and a failure before AuthStep or a synthetic job-failure result has no provider to name.
What is left:
1. When both routes fail, `buildNoticeLine` says only `, both routes`. `fallbackProviderAttempted` holds the second route and is never named, and the second route's own reason is not carried at all (`attachFallbackFailure` keeps a log-only summary). The quota-fallback runner sets the same field for a second OpenRouter model, so an OpenRouter-only failure also says `both routes`, which is wrong.
2. The catch-all in `LLMGenerationHandler.ts` does not pass `footerStyle`, so a failure outside the generation step renders in the default style whatever the user chose. Engineering fix, no question.
Ruling (Lila 2026-12-26): each route gives its own reason: `Failed: z.ai rate limited, OpenRouter out of credit`. Matching reasons read `Failed: rate limited on z.ai and OpenRouter`. When OpenRouter was the only route and two models failed, it says `both models` in place of `both routes`.
Source: docs/local/deck-findings-1205-pm.md section 5.
Acceptance: the three wordings above render from real worker results, the strip pattern in `discord.ts` matches each of them, the catch-all passes `footerStyle`, and each is pinned by a test proven able to fail.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
2026-12-26: shipped in PR 3117. The three wordings are pinned from real worker results (GenerationStep.test.ts), the strip pattern matches each, and the catch-all passes footerStyle; each test was seen red with its code broken. Not forced live in Discord. Review leftovers are on their own card.
<!-- SECTION:NOTES:END -->
