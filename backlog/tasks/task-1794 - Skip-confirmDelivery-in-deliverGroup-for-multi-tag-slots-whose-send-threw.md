---
id: TASK-1794
title: Skip confirmDelivery in deliverGroup for multi-tag slots whose send threw
status: To Do
assignee: []
created_date: '2026-12-20T16:28:44Z'
labels:
  - area:bot-client
  - size:S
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
<!-- SECTION:DESCRIPTION:END -->
