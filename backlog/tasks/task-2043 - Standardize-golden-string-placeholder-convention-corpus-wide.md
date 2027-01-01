---
id: TASK-2043
title: Standardize golden string placeholder convention corpus-wide
status: To Do
assignee: []
created_date: '2027-01-01T22:33:56Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 2000000
workflow_history:
  - at: '2027-01-01T22:34:02Z'
    status: To Do
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: extraction-goldens.json mixes The user/The assistant strings with {user}/{assistant} placeholders (65 The-form strings found by sweep); the harness compares literally and the prompt forbids the user as a subject, so extractions emit placeholders - one convention makes cosine scores predictable. Every changed string needs a cosine re-measure against its golden at threshold 0.8. From PR 3219 review round 2 finding 6. Widened per round 4 finding 2: the sweep must also catch object-position prose forms - expectFacts like {assistant} calls the user Skip where the placeholder belongs in the object slot ({assistant} calls {user} Skip, per extractionPrompt.ts:103) - so the grep needs a pattern for "the user"/"the assistant" after a placeholder too, not only leading The-forms. Measured in PR 3219 round 4: the Skip expectFact recall survives prose object position (0.9814/0.9566), so this is predictability work, not a recall fix.
<!-- SECTION:DESCRIPTION:END -->
