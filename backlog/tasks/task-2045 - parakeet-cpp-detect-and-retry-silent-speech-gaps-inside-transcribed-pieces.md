---
id: TASK-2045
title: 'parakeet-cpp: detect and retry silent speech gaps inside transcribed pieces'
status: Done
assignee: []
created_date: '2027-01-02T01:43:54Z'
updated_date: '2027-01-02T04:14:30Z'
field_updated_at:
  content: '2027-01-02T04:14:30.367Z'
  status: '2027-01-02T04:14:30.367Z'
  assignee: '2027-01-02T04:14:30.367Z'
labels:
  - area:voice
  - size:M
  - state:ready
dependencies: []
priority: high
ordinal: 2002000
workflow_history:
  - at: '2027-01-02T01:44:02Z'
    status: In Progress
  - at: '2027-01-02T04:14:30Z'
    from: In Progress
    status: Done
    checked: {ac: [1, 2, 3, 4, 5]}
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
High priority — ships in v3.9.0; must pass before production switches STT_BACKEND from nemo to parakeet-cpp.

Symptom & prevalence: a 162 s audio message (4 pieces at 60 s chunking) dropped ~12 s of clear speech at the end of piece 1 after a ~1.4 s pause with exit 0 and no error (reproduced 48 kHz -> 16 kHz soxr HQ -> int16; chaotic across cut shifts/padding). A follow-up scan of 27 additional voice messages (43 pieces, 60 s limit) found 0 gaps and 0 false alarms (1 gap / 47 pieces total).

Verified fix design (3/3 failing variants repaired): invoke parakeet-cli with --json --timestamps (times are float seconds from piece start on a 0.08 s grid; word key is "w" with "start"/"end"). Sort words by start; detect any >= 3 s no-word stretch (including piece head and tail) holding >= 2 s of loud audio (0.5 s blocks, RMS > half the piece median block RMS). Retry that stretch once starting from -0.2 s (clamped at 0.0), insert recovered words in timestamp order, and never loop. Log retry count and gap seconds only (never transcript text). If the retry returns empty, keep the original text and log a warning with piece number and gap length. Keep thresholds as named constants. Note: gaps < 3 s are not covered.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [x] #1 Unit tests with fake CLI output cover: loud speech hole -> single retry + timestamp-ordered insertion
- [x] #2 Silent hole -> no retry
- [x] #3 Empty retry -> warning logged (piece number + gap length, never text), existing text kept
- [x] #4 Hole at start, middle, and end of a piece
- [x] #5 Real-audio replay verified before merge and Rotzot rerun verified before prod switch
<!-- AC:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
PR #3222 merged to develop at a2818ba71a8222050e31fb555207cc520b8f1144 (round 2 e23fa8765, claude-review PASS, 26/26 CI green, cloud-test GREEN tree 5994835e51, 174 pytest passed). Real-audio replays passed on both round 1 (12ba863b8) and round 2 (e23fa8765, byte-identical: 342 -> 364 words, 1 retry / 12.05 s gap, 0 false retries across 27 other clips).

Lila's Rotzot rerun on live a2818ba71 passed at 22:08 EST on 2027-01-01 ("Looks like the missing words are back"), relayed via Deck peer message cb446bdf. AC #5 satisfied; task closed.
<!-- SECTION:NOTES:END -->
