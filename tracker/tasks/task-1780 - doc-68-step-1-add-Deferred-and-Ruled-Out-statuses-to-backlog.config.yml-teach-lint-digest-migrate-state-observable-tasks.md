---
id: TASK-1780
title: >-
  doc-68 step 1: add Deferred and Ruled Out statuses to backlog.config.yml,
  teach lint + digest, migrate state:observable tasks
status: Done
assignee: []
created_date: '2026-12-17T22:25:01Z'
updated_date: '2026-12-18T06:25:12Z'
labels:
  - area:backlog
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1743000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the 2026-10-12 owner ruling in doc-68 (step 1) asked for a backlog status for tasks waiting on a signal; it never landed — backlog.config.yml carries only To Do / In Progress / Done, and about 80 state:observable tasks sit in To Do. Lila re-asked 2026-12-17 (relayed by Deck): highs waiting on a signal should be deferred with a trigger.

Scope: (1) add Deferred and Ruled Out to backlog.config.yml; (2) teach backlogLint.ts both — the check list is the problems array in backlogLint.ts, not any prose enumeration; (3) teach the digest AND the drain/task-list queries to render and filter the new statuses; (4) migrate the state:observable tasks to Deferred, each with a verified trigger — read each task and confirm it is really waiting on a signal, never move by label alone. Trigger forms per the fleet convention: after:YYYY-MM-DD | upstream:OWNER/REPO#N closed | event:TEXT. Priority: highs STAY high — Deck correction 2026-12-17 ~21:4x EST (on Lila's standing 12-13 no-downgrade rule; the earlier drop-to-medium line over-derived a status-only relay). A high watch that genuinely deserves medium gets named to Deck with the reason, never silently downgraded. Tasks found done or ruled out during the read get that exit instead, with code evidence.

Name: RULED — Lila picked Deferred (2026-12-17 ~21:27 EST; she answered the ask in BOTH Deck's pane and this session's pane). The migration may land.

TRIGGER RULING (Lila 2026-12-17, relayed by Deck): every Deferred task needs a CHECKABLE trigger — `after:YYYY-MM-DD` or `upstream:OWNER/REPO#N closed`; `event:TEXT` alone never qualifies, it only rides alongside one of the two checkable forms. Dates are the default until deck-platform TASK-935 ships (aada2e8e, adds `task:<repo>:TASK-N done` + `touches:<repo>:<path>` triggers and flags event-only ones). TASK-598's 2027-02-01 date fits the rule; TASK-937's planned event trigger ("next time the appendConcreteTerminal branch fires") needs a date added when it migrates. The migration step above inherits this: a state:observable task with no checkable trigger gets one minted (usually a date) before it moves, not left as event-only prose.

MIGRATION NOTES (PR #2955 review rounds 1-2; amended by #2956 round 3): (a) strip ANY residual `state:*` label when moving a task to Deferred EXCEPT `state:owner` — a parked task may still owe the owner a decision; the residue check exempts `state:owner` (#2956 round-3, driver-decided option (a)) and the digest's Owner queue self-filters on it. Other leftovers (`state:ready`/`state:observable`) let a drain query without the mandatory `-s "To Do"` surface parked work as startable (round-2 low 2); the lint flags them, so the migration strips in the same series or the lint reddens mid-migration. (b) The carried rules sweep below lands in the same board-commit series.

Carried from #2955 (round-1 low 6): `.claude/rules/06-backlog.md` still describes three exits and neither new status — the migration slice sweeps the rules prose (three-exits paragraph, the `task list`/digest exclusion note) into the Deferred/Ruled Out vocabulary in the same series that moves the tasks.

Search note: task list + doc search for the status work found no owning entry (doc-68 is the idea doc; TASK-1538 mentions doc-68 but does not own step 1). Owning doc: doc-68.
<!-- SECTION:DESCRIPTION:END -->
