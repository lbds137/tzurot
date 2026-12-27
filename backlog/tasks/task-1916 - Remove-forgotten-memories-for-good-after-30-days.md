---
id: TASK-1916
title: Remove forgotten memories for good after 30 days
status: Done
assignee: []
created_date: '2026-12-23T20:32:27Z'
updated_date: '2026-12-27T13:32:49Z'
labels:
  - area:db
  - size:M
  - state:ready
dependencies: []
priority: high
ordinal: 1875000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: forgetting a memory hides the row (visibility = deleted) and nothing ever removes it, while chat rows go after 30 days. The screens say the delete is permanent. Owner ruling 2026-12-20: "Yes, after 30 days" - hidden right away, removed for good after 30 days like chat messages.

What: a daily sweep that deletes memories whose visibility is deleted once they have been hidden for 30 days, plus the screen texts and the PRIVACY_POLICY.md retention row to match.

Settle first:
- Age. A memory row has no deletion time, only updated_at, which any Prisma write bumps. Check every writer that can touch a deleted row, or add a column.
- Facts. A forgotten fact row is what stops the fact being learned again (services/ai-worker/src/services/extraction/FactStore.ts:447), and the fact screen promises that. The ruling names memories; whether a fact row keeps its text is a separate owner question.
- Facts that cite a removed memory: memory_facts.source_memory_ids is an array with no foreign key.
- Sync. memories is a synced table with a delete trigger, so a sweep in one environment removes the row in the other at the next sync.
- TASK-1595: a reroll revive can bring back a deleted memory; the sweep must not race it.

Owner ruling 2026-12-23: build it. Memories are erased about 30 days after they are forgotten. Forgotten facts keep their row, because it blocks relearning, and the policy says so. The /memory screens stay as they are. It ships switched off until the owner has seen the row count and said yes. The switch stays off in dev too: a delete in dev reaches prod at the next sync.

Before the first prod run: count the rows it would delete (counts only), report the number to the owner, and wait for a direct yes. It is a prod data deletion.

Before the switch goes on, in this order:
1. Done 2026-12-23 (PR 3069): TASK-1931 is merged, so a rerun of an import cannot bring an erased memory back.
2. Counted 2026-12-26 21:36 UTC with the owner's yes to the count: 862 forgotten memories are older than 30 days in prod (dev shows the same number). Owner ruling 2026-12-26: yes to the erase, switched on right after 3.4.0 is live and the policy text is public; count again just before, and ask again if the number is far from 862. Dev stays off.
3. (Wording approved by the owner 2026-12-26; public with 3.4.0.) PRIVACY_POLICY.md says that forgotten memories are erased by a daily cleanup about 30 days later, in the retention table and in the Memory bullet, merged in PR 3113. Between the 3.4.0 merge and the switch the policy is briefly ahead of the code, so the switch (or taking the text back, if the owner says no at the recount) is a required step of the 3.4.0 release (PR 3113 review).
4. Review leftover, needs the owner's wording approval, ride the next policy change: the Memory bullet still says of recent memories "that marks them deleted", which no longer explains itself (PR 3113 review).
5. Same, from the PR 3114 review: the new policy sentence names only DM to server ("What you tell a character in a DM can come up when you talk to the same character in a server"), while the settings help text says memories can come up anywhere. Offer the owner a version that covers both directions.

Acceptance: a PGLite test where a memory hidden 31 days ago is gone, one hidden 29 days ago stays, and a visible old one stays; the screens and the policy say what happens.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Done 2026-12-27. First prod erase ran at 09:10:01 UTC: "Erased forgotten memories" due=862 erased=862 daysToKeep=30, and cleanup-conversation-retention completed with enabled=true. The count matches the 862 the owner approved. Both wording leftovers (items 4 and 5) moved to TASK-1969.
<!-- SECTION:NOTES:END -->
