---
id: TASK-1620
title: claude-role --set refuses in fleet-relaunched headless sessions
status: To Do
assignee: []
created_date: '2026-11-30T19:01:00Z'
labels:
  - area:deck-platform
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1606000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: a fleet-relaunched session (SYG_ROLE_HEADLESS=1) cannot stamp its own role file; on 11-30 the stamp fell back to a hand edit copying the format of the tool, one wrong copy away from format drift.
What: decide the mechanism (a flag or env the tool accepts for non-interactive stamping, or route headless stamping through the Deck), implement it, extend or add the probe if the guard registry covers it.
Acceptance: claude-role --set succeeds from a SYG_ROLE_HEADLESS=1 session with no hand edit.
Promote when: the next fleet relaunch needs a stamp, or the next deck-platform touch.

## Finding 2026-12-02 (tzurot-b session): premise false — propose obsolete

Recovered the 11-30 incident from this project's session log (3e5c80f9, 18:17Z) and probed the current tool:

- The original command was `claude-role --set tzurot-b status="…" 2>&1 | tail -1; …` — the bogus positional `tzurot-b` made --set print "unknown argument 'tzurot-b'" + usage, and `| tail -1` kept only the usage's last line ("…sets SYG_ROLE_TASK=<name>."), which was misread as a headless-env refusal. The env var was inherited but innocent.
- Neither the 11-30 tool version (5d98f88) nor today's has any headless check in the --set path (SYG_ROLE_HEADLESS appears only in hook mode).
- Probes today, both exit 0 with correct status/updated/status_at stamps: `SYG_ROLE_HEADLESS=1 claude-role --set status=…` (resolvable role file) and `SYG_ROLE_HEADLESS=1 claude-role --set status=… --file <path>` (flag AFTER the verb; before the verb it hits the main dispatch as unknown argument). --file exists since 11-17 (0.3.176), i.e. it predated the incident.
- Acceptance ("--set succeeds from a SYG_ROLE_HEADLESS=1 session with no hand edit") is already met by the tool as-is → obsolete, no mechanism to build. Archive with this evidence.
- Real residual class filed separately: a lossy pipe on a state-changing non-git command hid its error and triggered the hand edit (see the lossy-pipe-guard widening task).
- Note: today's relaunch does NOT set SYG_ROLE_HEADLESS on role sessions (printenv rc=1 in a relaunched session); the 11-30 source of the inherited var was not chased further — moot once the refusal premise fell.
<!-- SECTION:DESCRIPTION:END -->
