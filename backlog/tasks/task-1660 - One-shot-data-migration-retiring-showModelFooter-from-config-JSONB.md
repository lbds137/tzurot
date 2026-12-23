---
id: TASK-1660
title: One-shot data migration retiring showModelFooter from config JSONB
status: To Do
assignee: []
created_date: '2026-12-04T20:49:49Z'
labels:
  - area:db
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1636000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: normalizeLegacyConfigOverrides migrates a tier row only when that tier is next written, so untouched rows keep showModelFooter indefinitely and the normalizer plus its call-site discipline (call on every raw JSONB read) is permanent; AccountExportFiles dumps raw configDefaults, so exports show the legacy key to users (PR 2884 review round 2, 15:19 body finding 5). Repo rule is no backward compatibility. Fix: one-shot JSONB migration setting footerStyle from showModelFooter per the false-to-off / true-to-compact mapping, legacy key removed; then delete the normalizer and its call sites in a follow-up. Acceptance: no showModelFooter key remains in any config JSONB column and the normalizer is gone.
<!-- SECTION:DESCRIPTION:END -->
