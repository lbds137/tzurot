---
id: TASK-1739
title: A/B-test a post-history instruction against GLM 5.x ledger and finance imagery
status: To Do
assignee: []
created_date: '2026-12-10T02:02:37Z'
labels:
  - area:prompting
  - size:S
  - state:dependent
dependencies: []
priority: medium
ordinal: 1709000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: a Reddit thread (r/SillyTavernAI, shared by Lila 12-09) says GLM 5.x drifts into financial, ledger, filing and record-keeping imagery for intimacy and emotional stakes. A post-history line reportedly cuts that down but does not eliminate it. The cause the thread gives (finance-heavy training data) is a Redditor guess, unverified.

What: candidate line, to be appended as a post-history instruction: [Write dialogue in plain, spoken, human cadence. Express intimacy, debt, or emotional stakes solely through physical action, breath, and direct feeling. Never through financial, numerical, filing, auditing, or record-keeping imagery.]

Acceptance: run the same scenes on one GLM-backed personality with and without the line. Count ledger-type imagery AND breath and body-beat tics, since the line may trade one tic for another. Adopt the line only if ledger imagery drops and nothing else gets worse. Run after z.ai returns (Thu AM per the Deck relay).
<!-- SECTION:DESCRIPTION:END -->
