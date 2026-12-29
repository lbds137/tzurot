---
id: TASK-1640
title: 'PR #2879 round-6 review remainder: Cloud-dispatch prose fixes'
status: Merged
merged_into: TASK-1894
assignee: []
created_date: '2026-12-03T19:36:53Z'
updated_date: '2026-12-23T06:39:36Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1621000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PR #2879 merged at the review-response step-back cap (8 review cycles); the round-6 review found 1 Important + 4 Minor + 3 Nit, all prose-class in the Cloud-dispatch section of tzurot-orchestration SKILL.md. Design endorsed, premises verified - the remainder is filed here, not fixed in a round 7.

Members (r6 review, verbatim intent):
1. IMPORTANT - weaken the missing-ref rule: a missing r<N> ref means never-ran OR stopped on a no-push path (setup_rc=2 refusal per step0 item 0; cloud-guard.sh usage-gate deny). Before any relaunch the driver checks the session in the claude.ai sessions list (the same rule the UNKNOWN launch outcome uses).
2. Spec item 3 must require the literal wording that it REPLACES step 0 item 3 and the Delivery branch push on a setup stop - which instruction wins must not depend on VM-model arbitration.
3. Chain the report path with && (push, then switch, then branch -D); define the push-failure case (branch -D after a failed push loses the only report copy); say one push per round, not no-fast-forward-ever.
4. Require the report push even when the feature-branch push fails, with the failure stated in the report - else a gate-failed round reads as never-ran.
5. Strip history from the skill (the PR #2879 round-6 pointers and the this-replaces sentence) - constraint plus one why sentence, per the 07-documentation lifecycle rule.
6. Nit: rewrite spec item 3 final sentence (its parenthetical and its until-TASK-1637 tail attach to different clauses).
7. Nit: qualify the two step 0s (worker step 0 vs cloud step 0).
8. Nit: consider a numbered driver-lifecycle list (launch, read r<N>, classify ok / SETUP STOP / missing, PR, cleanup) replacing the two long paragraphs - member 1 gets its obvious home there.

Members 1 and 2 overlap TASK-1637 (stop-path generalization, To Do) - coordinate there; the rest are standalone. Promote when: the next touch of the Cloud-dispatch section, or with TASK-1637. Related: TASK-1637, TASK-1556, TASK-1091.

Folded into TASK-1894 (2026-12-23): same code as its sibling cards, so they ship in one PR. The work is not done yet; TASK-1894 tracks it.
<!-- SECTION:DESCRIPTION:END -->
