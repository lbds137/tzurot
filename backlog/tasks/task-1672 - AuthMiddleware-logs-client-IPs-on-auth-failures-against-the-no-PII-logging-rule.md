---
id: TASK-1672
title: >-
  AuthMiddleware logs client IPs on auth failures, against the no-PII logging
  rule
status: To Do
assignee: []
created_date: '2026-12-05T17:09:02Z'
labels:
  - area:api-gateway
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1645000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: services/api-gateway/src/services/AuthMiddleware.ts:80, :137 and :487 put ip: req.ip in warn logs; .claude/rules/00-critical.md (Logging, No PII) forbids IPs. Verified by grep in the main checkout.

What: drop the ip field at all three sites; consider extending @tzurot/no-raw-log-content to flag req.ip so the class is lint-enforced.

Acceptance: no req.ip in any log call (grep, positive-controlled), lint rule or recorded reason for not adding one.

Source: cloud ultrareview of a 32-file slice (2026-12-05); mechanism spot-checked by code reading in the main checkout, not runtime-confirmed.
<!-- SECTION:DESCRIPTION:END -->
