---
id: TASK-2005
title: Accounts that already exist for people who were only nearby
status: Done
assignee: []
created_date: '2026-12-28T07:30:09Z'
updated_date: '2027-01-01T00:03:24Z'
labels:
  - area:identity
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1963000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: until PR #3157 the bot created an account, a persona and server details for people who were only in a channel, reacted, or were mentioned. New ones are no longer created. The rows made before that still exist for people who may never have used the bot.

What: a read-only count in production of accounts with no sign of own use (no messages to a character, no usage records, no characters, keys, settings or commands). Then decide what happens to them. Check first in the code whether the inactivity cleanup reaches these rows by itself now that being nearby no longer refreshes the clock, and whether last_active_at can be trusted on them: being nearby used to refresh it.

Owner question: May I run one read-only count in production of accounts that show no sign of own use?
Recommendation: yes, count first - it changes nothing, and the number decides whether a cleanup is worth building.

Acceptance: the count and its exact rule are on this card, and the owner has decided to remove the rows or leave them to the inactivity cleanup. Any deletion is a separate ask.
<!-- SECTION:DESCRIPTION:END -->

## Comments

<!-- COMMENTS:BEGIN -->
author: owner-ruling
created: 2026-12-28T13:19:33Z

---

Owner ruling 2026-12-28: one read-only production count is approved. What happens to the rows is a separate question once the number is known.

---

author: agent
created: 2026-12-31T23:54:06Z

---

Count run 2026-12-31 (owner-approved in session; read-only SELECT, 60s timeout; exact rule and query: `docs/local/task-2005-nearby-count.sql`). Rule: NOT DELIBERATE_USE (the eight arms verbatim from `services/api-gateway/src/services/retention/eligibility.ts:106-115`) AND no row in any wider own-use signal (user_credentials, user_personality_configs, user_persona_history_configs, command_events by discord_id, job_results, preset_change_notices, import_jobs, export_jobs), excluding superusers and retention-exempt.

Results: nearby_only_total **61** · purge_eligible_now **0** · created_before_3157 **60** · already_notified **0**.

Reading: the legacy population is 61 accounts (60 pre-#3157, one newer edge). None has crossed the 180-day inactivity bar yet and none was ever notified (bystanders are never notified by design). Grounding found the retention cleanup already reaches exactly this cohort by itself — the bystander arm purges without notice, cascading the persona and guild-info rows — so each row clears within 180 days of its last nearby touch. A dedicated cleanup would remove at most 61 rows.

---

author: owner-ruling
created: 2027-01-01T00:03:24Z

---

Owner ruling 2026-12-31 (in session): leave the rows to the inactivity cleanup — no early deletion, nothing to build. Card acceptance met; Done.

---
<!-- COMMENTS:END -->
