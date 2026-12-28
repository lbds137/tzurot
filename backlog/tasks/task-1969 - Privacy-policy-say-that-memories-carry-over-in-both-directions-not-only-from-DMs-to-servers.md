---
id: TASK-1969
title: >-
  Privacy policy: say that memories carry over in both directions, not only from
  DMs to servers
status: Done
assignee: []
created_date: '2026-12-27T13:32:19Z'
updated_date: '2026-12-28T15:33:43Z'
labels:
  - area:docs
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1927000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PRIVACY_POLICY.md, Memories and facts, says "What you tell a character in a DM can come up when you talk to the same character in a server". The settings help text says memories can come up anywhere, so the policy covers only half of it (PR 3114 review; split from TASK-1916 on 2026-12-27).

Also: the Memory bullet still says of recent memories "that marks them deleted", which no longer explains itself now that forgotten memories are erased after about 30 days (PR 3113 review).

Also: the policy does not say that a block outlives account deletion. The denylisted_entities row keeps the blocked Discord id so that deleting an account does not lift the block (found during TASK-1974, 2026-12-27).

Also (added 2026-12-28, after TASK-1987 and TASK-1977): the policy does not say what happens for people who are only nearby. Draft paragraph for "What we collect": "People nearby. If you have never used the bot, speaking in a channel it can read does not give you an account. Characters can still see your recent messages and display name there as part of the conversation. If you have an account but have not talked with a character in the conversation, characters get only your name and pronouns, not your description, timezone or server details." The Inactive accounts section also says some accounts exist only because the person spoke in a channel the bot could read; that is now true only of older accounts.

Owner question: may the policy sentence cover both directions, may "marks them deleted" be reworded to say what happens to those memories, and is the nearby paragraph right?
Recommendation: yes to all three - for example "What you tell a character in one place, such as a DM, can come up when you talk to the same character somewhere else, such as a server", because it matches what the bot does.

What: check the settings help text and the retrieval scope first, get the wording approved by the owner, then change the sentence and the Last updated date in the next PR that touches the policy.

Acceptance: the policy sentence and the settings help text describe the same reach, and the Memory bullet says in plain words what happens to recent memories.
<!-- SECTION:DESCRIPTION:END -->

## Comments

<!-- COMMENTS:BEGIN -->
author: owner-ruling
created: 2026-12-28T13:19:31Z

---

Owner ruling 2026-12-28: all three wordings approved: both directions as written above; the Memory bullet says forgotten memories stop being used at once and are erased after about 30 days; the nearby-people paragraph as drafted. Check each sentence against the code before publishing. The block-outlives-deletion sentence was not part of the question and still needs its wording approved.

---

author: tzurot
created: 2026-12-28T13:33:59Z

---

Code check 2026-12-28 (reads on develop, not run). Both directions: holds; retrieval filters persona and character, not channel (PgvectorQueryBuilder). Forgotten memories: holds for memories (30 days in constants/timing.ts, daily job, on in production per planning/now.md); say it of memories only, because facts are hidden and their rows kept. Two sentences need more than was approved: (a) People nearby: in an activated channel a plain message makes the character reply, which does create an account (PersonalityTriggerProcessor resolves the activated character with no mention); the messages also go to the AI provider; and voice messages from anyone in a readable channel are transcribed when the voice setting is on (VoiceMessageProcessor asks for no character). Revised wording is with the owner. (b) A fact drawn from a forgotten memory is hidden along with it: not true of locked or corrected facts. Same PR: the last line of EXPORT_NOTES in AccountExportAssembler.ts still says a forgotten memory stays stored until its persona, character or account is deleted; it is now erased after about 30 days, and only the fact half is still right.

---

author: owner-ruling
created: 2026-12-28T14:31:48Z

---

Owner ruling 2026-12-28 (second): publish this corrected paragraph instead of the first draft: "People nearby. If you have never used the bot, speaking in a channel it can read does not give you an account, unless a character replies to you (in some channels a character replies to every message). Characters can still see your recent messages and display name there as part of the conversation, which is sent to the AI provider that writes the reply. Voice messages posted in those channels may be transcribed. If you have an account but have not talked with a character in the conversation, characters get your messages, name and pronouns, but not your description, timezone or server details."

---

author: tzurot
created: 2026-12-28T15:33:43Z

---

Shipped in PR 3168 (merged 2026-12-28 15:32 UTC). Lila approved the last three wordings on 2026-12-28: the corrected nearby paragraph with the Mistral and ElevenLabs line, the inactive accounts sentence, and the sentence that a block outlives account deletion. One phrase differs from the approved text: back when that alone created an account, instead of before December 2026, because TASK-1987 is not released yet and the date would have been false.

---
<!-- COMMENTS:END -->
