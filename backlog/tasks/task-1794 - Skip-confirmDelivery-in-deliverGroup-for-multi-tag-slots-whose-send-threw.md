---
id: TASK-1794
title: Skip confirmDelivery in deliverGroup for multi-tag slots whose send threw
status: In Progress
assignee:
  - Tzurot
created_date: '2026-12-20T16:28:44Z'
updated_date: '2026-12-24T05:35:52Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1757000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: deliverSlot (services/bot-client/src/services/multiTagDeliveryFlow.ts:77-200) catches send failures and returns normally, and deliverGroup (:242-253) then calls confirmDelivery for every slot whose status is not timedout - recording an unsent reply as DELIVERED. Adjacent: TASK-1363 covers redundant double-confirm in the same code.

What: have deliverSlot return whether anything reached Discord (including partial deliveries) and only call confirmDelivery for slots that actually delivered. Fold TASK-1363 if clean.

Acceptance: a unit test in multiTagDeliveryFlow.test.ts verifies confirmDelivery is skipped when deliverSuccess/deliverError throws without partial delivery, and still runs on delivered and PartialDeliveryError slots.

Scope extended 2026-12-23 while grounding TASK-1793: the single-job paths have the same defect. `sendErrorViaWebhook` and `sendSlashErrorResponse` swallow both send failures, and `MessageHandler.handleJobResult` returns delivered for the message and slash branches whatever the send did, so a reply that reached nobody is recorded as DELIVERED. Fix all of them in one unit: each delivery path reports whether anything reached Discord, and only that confirms the row. A failed send stays a recorded loss and is not resent. Added acceptance: tests for a message job and a slash job where the reply and the error notice both fail, asserting the row is not confirmed.
<!-- SECTION:DESCRIPTION:END -->
