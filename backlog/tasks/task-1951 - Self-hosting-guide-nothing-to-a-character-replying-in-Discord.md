---
id: TASK-1951
title: 'Self-hosting guide: nothing to a character replying in Discord'
status: Done
assignee: []
created_date: '2026-12-25T05:25:20Z'
updated_date: '2026-12-27T15:13:34Z'
labels:
  - area:docs
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1909000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: issue #3024 (2026-12-22) shows outsiders read the README status line ("Live. Bring your own key or use the free tier") as a hosted service on offer. Lila ruled 2026-12-25 (relayed by Deck): the source code is so people can host their own, not so she gives invites to her hosted instance — those are different concerns entirely, and the self-hosting docs probably need a lot of work. The issue stays open; the hosted-instance terms/privacy pages are unaffected.

What:
- One guide, `docs/self-hosting.md`, from nothing to a character replying in Discord; the README points to it. One supported path first (one machine, containers), Railway as a second section.
- README fixes ride this task (land in the guide PR): the status line stops reading like a service on offer — say this repo is the source for running your own instance; free models and guest mode are features the person hosting it can offer; no wording suggesting a hosted bot opens later.
- Say what costs money, what works for free, and which data stays on the hoster machine.
- Cheap honesty check if it fits: every command in the guide exists, every required variable is in `.env.example` — look at TASK-868 (README drift guard) before adding a new check.
- Fold in TASK-1067 (compose/README drift).

Proof (the bar for done): a fresh agent with no Tzurot knowledge follows ONLY the guide in a clean cloud VM and records every place it had to guess. Success = services up, migrations applied, health checks green. The real Discord token step cannot be done there: list it as the one unproven step. Never use dev or prod keys for this.

Suggested owner: Tzurot B on Gemini after its current queue — all of it is public. When the guide lands, tell Deck so a follow-up comment can be drafted on #3024 for Lila to approve.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Shipped in PR #3124 (bb8bb6a3c). Clean VM proof v2 passed (services up, migrations applied, health green); unproven Discord/voice/cold-cache steps listed in docs/self-hosting.md. Deck notified for #3024 draft comment. Unfixed R4 lows logged on TASK-1776.
<!-- SECTION:NOTES:END -->
