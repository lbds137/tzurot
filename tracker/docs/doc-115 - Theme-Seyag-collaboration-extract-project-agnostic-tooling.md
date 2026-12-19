---
id: doc-115
title: 'Theme: Seyag collaboration - extract project-agnostic tooling'
type: other
created_date: '2026-10-24 16:07'
---

# Theme: Seyag collaboration — extract project-agnostic tooling

Seeded by Lila on 2026-10-24 (via Deck). She wants project-agnostic tooling split OUT of the Tzurot codebase into reusable form, with Seyag as the suggested home — her words: Tzurot "has a wealth of that stuff bogging its codebase down, so it's a win win."

## First unit

An extraction audit: which of the in-repo helpers are project-agnostic? Coordinated with the Seyag session directly (Seyag asks stay generic — hand it configurable mechanisms, never Tzurot names, paths or Deck-only wiring; that boundary is the extraction filter).

## Ordering

Candidate next theme, queued behind the TASK-1252..1256 drain batch and doc-114 e2e scoping. No rush ordering from Deck (10-24).

## Gate: this comes before any license change (owner, 2026-12-19)

If this repo ever leaves MIT to use stricter-licensed code (doc-119 has one candidate, an AGPL-3.0 voice bot), the project-agnostic tooling moves to Seyag first, while everything here is still MIT. Owner's reason: the tooling is the part likely to be reused at a job; the bot itself probably is not. It also keeps the line clean: nothing that moves out will have been mixed with code derived from a stricter license.

This sets an order, not a date. No license change is planned.

## The audit covers the backlog too (owner, 2026-12-19)

Owner: "I bet a good chunk of Tzurot's backlog is tooling that isn't unique to Tzurot."

- **Size (2026-12-19):** 182 of 650 open tasks (28%) carry a tooling, CI, hooks, skills, docs, testing or process label. In a random 25 of those, read by title only, about half looked project-agnostic. That is a rough guess of 90 tasks, not a count.
- **Sort tasks with the code:** each tooling task follows the mechanism it is about. If the mechanism moves, its open tasks move with it; they are not closed here until they exist at the new home.
- **Not everything goes to Seyag.** Seyag takes agent behaviour (rules, skills, hooks, guards). Tooling about the machine or about running many sessions belongs to the owner's separate machine-tooling project. That project's split design owns the sorting rule, so settle the rule there before running this audit.
