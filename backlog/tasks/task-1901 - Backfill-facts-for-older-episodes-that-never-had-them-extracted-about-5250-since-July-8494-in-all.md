---
id: TASK-1901
title: >-
  Backfill facts for older episodes that never had them extracted (about 5,250
  since July, 8,494 in all)
status: To Do
assignee: []
created_date: '2026-12-23T10:46:11Z'
updated_date: '2026-12-29T03:22:10Z'
labels:
  - area:ai-worker
  - size:M
  - state:dependent
dependencies:
  - TASK-1910
priority: medium
ordinal: 1860000
blocked_on:
  - owner:"Lila confirms a clean link reply on 3.6.0, then re-confirms backfill before queueing or taking undo records"
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: facts are what a character looks up about a person. Read-only prod count 2026-12-23: 8,494 live episodes have no extraction stamp (1,680 windows of the backfill command, 205 characters). About 5,250 of them date from 2026-07-01 to 2026-12-12, when 24 to 57 percent of each month was left uncovered. October 2025 to June 2026 runs 7 to 16 percent. Episodes since 2026-12-18 are healthy (TASK-1779). Counts: docs/local/task-1779-coverage.ts, local only.

First step: of the 8,494, separate episodes skipped on purpose (too short, opted out, older than the feature) from episodes that failed.

Cause of the July to December gap: not established. Candidates: the 10-fact schema cap that dropped whole responses (fixed by TASK-1781 on 2026-12-17), and groups that never reach the 6-episode threshold. Split the count by those two before running anything.

What: measure tokens per window from the 84 groups completed since 2026-12-18, state the total as a share of one z.ai plan week, then run pnpm ops memory:backfill-facts in prod with a small --limit first. Decide TASK-1788 (duplicate fact rows) first or confirm the covered-skip from TASK-1787 is live in prod, so a run cannot add duplicates. doc-40 is the July design of the command.

Once the cause and the cost are recorded here, switch this to state:owner and ask Lila whether the bot may run the backfill in prod. Current lean: yes, in small batches, because the memories are already stored and this only makes them findable as facts.

Acceptance: the cause split and the plan cost are recorded here; after an approved run, the uncovered count is only groups under the threshold.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Cause split, read-only prod counts 2026-12-23 (scripts docs/local/task-1901-split.ts, -cap.ts, -windows.ts, -dev.ts; local only). 8,499 live episodes without a stamp:
- 3,301 are older than the live feature (first prod extraction call 2026-07-11): 2,664 bot episodes, 630 imported, 7 chunked. The July dev backfill already went over that history (7,031 calls in dev, 797 left no fact, median 543 output tokens, so mostly empty answers), and its facts synced to prod. The stamp migration of 12-19 marks only episodes that a fact cites, so an empty answer from before then looks the same as never run.
- 5,198 since then: 2,875 had a call but no surviving fact, 2,269 sat in a chat that never reached six episodes in seven days (TASK-1911), 33 have no call found, 21 are chunked (also TASK-1911).
- Why the 2,875 calls left nothing is inferred, not logged: from September on, calls without facts wrote about 8,000 output tokens at the median against about 5,000 for calls with facts, which fits the 10-fact cap throwing away the longest answers (fixed by TASK-1781). July looks more like real empty answers (median 622). Since the fix, 41 of 89 groups hold exactly 10 facts.
- How the match was made: the trigger was replayed over episode metadata and each full window matched to a usage row of the same owner and character within 24 h. Control: the same rules put 117 of 7,465 covered episodes in the under-six group, so the split is off by a few percent.

Cost: calls since 12-18 average 4,561 tokens in and 10,089 out. Since 2026-07-11: 1,042 windows, about 15M tokens, roughly 0.3 to 0.5 percent of a z.ai plan week (week taken as 3 to 5 billion tokens, the 12-18 calibration). Everything: 1,718 windows when split at that date, about 25M tokens. The worker runs one job at a time, live jobs first.

Scope lean: only episodes since 2026-07-11. memory:backfill-facts has no date option, so it needs a --since flag first.

Blocked by TASK-1910: extraction does not compare evidence dates, and 640 of the 1,042 windows are older than an active fact of the same pair, so a run today could retire newer facts. The covered-skip of TASK-1787 is live in prod, so finished episodes are not run twice; TASK-1788 does not block this.

The acceptance line on groups under the threshold is out of date: the command groups across channels and also sends windows under six.

Corrections 2026-12-23, same day:
- The 2,875 is weaker for July and August: usage rows had no character then, so about 1,330 of those episodes were matched by owner alone. The control shows that calls are found when they happened, not that every match is right, so read "a few percent" as covering September onward only.
- That the July dev backfill already tried the 3,301 older episodes is an inference from totals, not a per-episode check.
- Forgotten facts: 6 in prod, all 6 in 2 of the pairs a backfill would touch. Extraction sees forgotten facts neither in its context list nor in the similarity search, so it could write one again in new words. TASK-1910 covers this too.

Checked 2026-12-23 (docs/local/task-1901-older.ts): the July dev backfill did try the older episodes. All 3,301 exist in dev, and for 48 of the 49 owners dev made at least as many extraction calls as there were windows (6,805 calls, 5,651 windows). One owner fell short (150 calls, 191 windows; 67 uncovered episodes). This compares totals per owner, since July usage rows name no character.

DECISION (Lila, 2026-12-23, question tool): "Yes, and the older ones too". The prod backfill may run once TASK-1910 is live in prod: a small batch first, check the counts, then the rest, all 8,499 episodes, about 25M tokens. No --since flag is needed.

2026-12-27: TASK-1910 is live in prod (v3.2.0 onward), so the blocker is cleared. First small batch queued in prod 14:04 UTC with the owner yes: one character, 13 windows, 73 episodes, provider z.ai. A snapshot of its fact metadata was saved first, and the undo was tested on a throwaway local database. The remaining episodes need their own yes after the after-counts.

HOLD 2026-12-27 14:47 EST: v3.5.2 (TASK-1972) is live, but Lila may want facts from quoted text such as song lyrics, and from forwarded messages. Nothing is queued. The run waits for that rule to be settled and live, and for a fresh yes from her.

Legacy forwards finding (2026-12-27, verified during TASK-1985): `memories.content` and the `memories` table carry no `isForwarded` flag or wrapper for historical rows (`RawEnvelopeBuilder.ts:219` -> `PromptBuilder.ts:213` -> `MemoryPersistenceService.ts:57`). `conversation_history.message_metadata.isForwarded` has been stored since 2026-02-06 (`951a82b2d`) and `memories.message_ids` since 2026-07-05 (`33668a0e6`), but `CLEANUP_CONVERSATION_RETENTION` hard-deletes `conversation_history` rows older than 30 days (`CLEANUP_DEFAULTS.DAYS_TO_KEEP_HISTORY = 30`). Result: >30-day unextracted episodes have no history row and no marker in `memories.content`, so TASK-1901 will feed legacy forwards older than 30 days to extraction as bare `{user}: <text>` typed text. No 30-day history join was added in TASK-1985; carry this nuance into the TASK-1901 ask to Lila.
<!-- SECTION:NOTES:END -->
