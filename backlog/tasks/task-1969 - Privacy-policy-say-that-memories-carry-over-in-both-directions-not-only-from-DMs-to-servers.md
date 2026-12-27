---
id: TASK-1969
title: >-
  Privacy policy: say that memories carry over in both directions, not only from
  DMs to servers
status: To Do
assignee: []
created_date: '2026-12-27T13:32:19Z'
labels:
  - area:docs
  - size:S
  - state:owner
dependencies: []
priority: low
ordinal: 1927000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PRIVACY_POLICY.md, Memories and facts, says "What you tell a character in a DM can come up when you talk to the same character in a server". The settings help text says memories can come up anywhere, so the policy covers only half of it (PR 3114 review; split from TASK-1916 on 2026-12-27).

Also: the Memory bullet still says of recent memories "that marks them deleted", which no longer explains itself now that forgotten memories are erased after about 30 days (PR 3113 review).

Also: the policy does not say that a block outlives account deletion. The denylisted_entities row keeps the blocked Discord id so that deleting an account does not lift the block (found during TASK-1974, 2026-12-27).

Owner question: may the policy sentence cover both directions, and may "marks them deleted" be reworded to say what happens to those memories?
Recommendation: yes - for example "What you tell a character in one place, such as a DM, can come up when you talk to the same character somewhere else, such as a server", because it matches what the bot does.

What: check the settings help text and the retrieval scope first, get the wording approved by the owner, then change the sentence and the Last updated date in the next PR that touches the policy.

Acceptance: the policy sentence and the settings help text describe the same reach, and the Memory bullet says in plain words what happens to recent memories.
<!-- SECTION:DESCRIPTION:END -->
