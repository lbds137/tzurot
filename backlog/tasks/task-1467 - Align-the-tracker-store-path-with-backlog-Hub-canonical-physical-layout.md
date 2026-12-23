---
id: TASK-1467
title: Align the tracker store path with backlog/ (Hub-canonical physical layout)
status: Done
assignee: []
created_date: '2026-11-19T21:23:00Z'
updated_date: '2026-12-23T06:12:31Z'
labels:
  - area:repo
  - size:L
  - state:ready
dependencies: []
priority: medium
ordinal: 1467000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the fleet standard (Lila AUQ 11-19, via Deck) pins backlog.md via SYG_TRACKING_SURFACE, and the seyag reference keeps the store at backlog/ with config.yml; the Hub may key on the physical path. Tzurot adopted the semantics (pin landed, BACKLOG.md manifest retired, claiming via assignee) but the store stays at tracker/ — recorded as deliberate in 06-backlog.md. The opt-in hedge moved here from 06-backlog.md: SYG_TRACKING_SURFACE=backlog-md is set in settings, and no repo or pinned-CLI code reads it (plugin consumers unverified); the planning dir holds backlog/, and renaming 1200+ store files buys nothing the pin does not.

What: move planning files out of backlog/ (now.md, active-epic.md, cold/, cadence-ledger.json), git mv tracker/* to backlog/ (+ config.yml), update the tracker wiring, backlogLint/backlogDigest paths, tracker-commit BOARD_PATH_RE, pre-push, guards, hooks, rules and skills pointers, and tell Deck to re-index the Hub.

Promote when: the Hub requires the physical backlog/ path, or Tzurot adopts upstream backlog.md CLI features that assume the default store dir. Until then tracker/ is the store by recorded decision.

Owner question: should the tracker store physically move to backlog/ (seyag-canonical layout), or does the settings pin + recorded deviation satisfy the fleet standard?

Recommendation: keep tracker/ — the pin declares the surface, the format already matches, and the rename churns 1200+ files plus the tracker wiring for no semantic gain. Evidence (Deck, 11-19): the Hub is NOT path-sensitive — `lib/fleet_brief.py:204-230` (`_resolve_backlog_store`) reads `backlog.config.yml` → `backlog_directory` first (ours: `'tracker'`, `backlog.config.yml:17`), then `backlog/config.yml`, then `tracker/tasks`; our planning `backlog/` dir has no config.yml so it is never mistaken for a store.

Acceptance: store at backlog/ with config.yml; pnpm tracker, backlog:lint, backlog:digest, tracker:commit all green; Hub sees one store; zero BACKLOG.md references anywhere.
Owner ruling (2026-11-20, AUQ): keep tracker/ (the recommendation); the physical move is ruled out: the settings pin declares the surface and the Hub reads backlog_directory.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Owner ruling 2026-12-22 14:53 EST, relayed by Deck (AskUserQuestion in Deck session): 'Move it (Recommended)'. This reverses the 2026-11-20 keep-tracker ruling. Reason given: 'it keeps biting us that Tzurot stores its backlog in a different folder'; sessions checking by hand look in backlog/ and miss Tzurot. Terms: one PR of its own, after feat/forget-deleted-replies merges, with no other branch open that touches tracker/; the planning files in backlog/ move elsewhere first; card numbers and history stay the same. Also in that PR: the 06-backlog.md line that says the store stays at tracker/, SYG_PR_BODY_TASK_PATHS set to the new paths in the settings, and a fleet_brief run after the move. The Recommendation above (keep tracker/) is superseded.

Started 2026-12-22, owner ruling Move it. Two PRs because GitHub refuses to render a diff over 300 files: PR A moves the four planning files to planning/ and teaches every path list the new folders; PR B is the folder rename plus the config line. tracker/ and backlog/ are frozen on develop from the cut until PR B merges.

Shipped 2026-12-23 in two PRs: PR 3033 moved the four planning files to planning/ and taught the path lists both folders; PR 3034 moved the 1,984 store files as a pure rename (all 100 percent identical, same git tree) plus the settings and docs. PR 3034 was merged by hand after a separate review, by owner ruling, because GitHub will not serve a diff over 300 files to claude-review. Acceptance: pnpm tracker, backlog:lint, backlog:digest and tracker:commit all run green on the new path; the Hub reads one store (691 open at de42b6085). One wording difference: the config is backlog.config.yml at the repo root, not backlog/config.yml; the CLI and the Hub both read the root file first. The remaining BACKLOG.md mentions are records of its retirement and test fixtures, not live pointers. Leftovers for the next process PR are in the PR body Residue section.
<!-- SECTION:NOTES:END -->
