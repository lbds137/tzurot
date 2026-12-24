---
id: TASK-1938
title: The memory delete confirm button is answered by two handlers at once
status: In Progress
assignee:
  - Tzurot
created_date: '2026-12-24T04:37:22Z'
updated_date: '2026-12-24T06:16:59Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1896000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: a click on the confirm or cancel button of /memory delete reaches two listeners. The command waits for it with awaitMessageComponent (services/bot-client/src/commands/memory/batchDelete.ts), and the global router also gets it. The prefix memory-batch-delete is not in componentPrefixes of commands/memory/index.ts, so handleComponentInteraction in handlers/CommandHandler.ts answers with "Unknown interaction!". Its replied/deferred check does not help: discord.js sets deferred only after the network call returns (InteractionResponses.js deferUpdate). If the router answers first, the acknowledgement in the command throws and the person is told the deletion failed; nothing is deleted.

Evidence: code reading only. Not seen at runtime: on 2026-12-23 the current dev and prod deployments had no matching log line, but they had no button clicks at all either, so that shows nothing.

What: prove the race first with a test that runs the real CommandHandler beside a waiting confirmation. Then add one shared helper in utils/confirmation that waits for a confirm or cancel click and records the message id while it waits; the router leaves a click alone when its message is being waited on. Move batchDelete onto it. A click after a restart, when nobody waits, gets a message that says to run the command again.

Acceptance:
- A test with the real router shows exactly one acknowledgement per click, for confirm and for cancel; it fails without the fix.
- A click on a confirmation nobody is waiting on gets the run-it-again message.
- /memory delete behaves as before otherwise.

Related: TASK-567 lists other edge paths in the same function. TASK-1923 needs the helper.
<!-- SECTION:DESCRIPTION:END -->
