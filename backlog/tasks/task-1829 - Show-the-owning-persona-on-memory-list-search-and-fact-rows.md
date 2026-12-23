---
id: TASK-1829
title: Show the owning persona on memory list, search and fact rows
status: To Do
assignee: []
created_date: '2026-12-21T07:53:32Z'
labels:
  - area:api-gateway
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1792000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: with memory controls spanning every persona a user owns, rows in /memory browse, search and facts do not say which persona they belong to, so two personas with similar memories are indistinguishable.

What: add persona name to the list, search and facts row payloads (gateway) and render it as a short label in bot-client browse, search and facts views.

Acceptance: each row names its persona; unit tests cover the payload and the rendering; carried from the persona-coverage work (PR 2996 re-review).
<!-- SECTION:DESCRIPTION:END -->
