---
id: TASK-1655
title: >-
  Admission-deny reason never stored - free-tier fallback hours are queryable
  only as a provider-flip proxy
status: To Do
assignee: []
created_date: '2026-12-04T01:32:58Z'
labels:
  - area:ai-worker
  - area:db
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1631000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the free-tier z.ai piggyback admission drops its deny reason at the wire boundary (guestModeOverrides.ts:56-58 - the boolean piggybackSkipped crosses, never the reason: headroom vs kill-switch vs window-exhausted vs quota vs disabled). Nothing durable records admission denials, so the owner question how many hours per week free users spent above zaiHeadroomPercent and fell back to OpenRouter can only be answered today by the proxy query: usage_logs rows with request_type=llm_generation, byok=false, provider=openrouter (admitted turns write provider zai-coding, denied turns the free floor). That proxy cannot distinguish headroom denials from kill-switch closures or from a guest whose configured model was already free.
What to build: persist the deny reason on the generation result metadata (new optional field beside piggybackSkipped, schema generation.ts:240 region) or into llm_diagnostic_logs, so fallback-hours-by-reason become one aggregate query. Feeds the z.ai berth decision (Fable band plan adopted 2026-12-03).
Acceptance: a denied piggyback turn stores its deny reason durably; an aggregate query returns fallback hours split by reason; the proxy-vs-reason delta documented.
<!-- SECTION:DESCRIPTION:END -->
