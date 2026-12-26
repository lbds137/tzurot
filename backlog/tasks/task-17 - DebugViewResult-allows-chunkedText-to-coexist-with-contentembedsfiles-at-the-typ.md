---
id: TASK-17
title: 'DebugViewResult: make chunkedText vs content exclusivity compiler-enforced'
status: To Do
assignee: []
created_date: '2026-07-11T00:00:00Z'
updated_date: '2026-12-26T16:33:44Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 17000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->

Surfaced 2026-07-11 — `DebugViewResult` allows `chunkedText` to coexist with `content`/`embeds`/`files` at the type level while `renderViewResult` silently prefers `chunkedText` — a discriminated union would make the exclusivity compiler-enforced. (The sibling `embeds: []` nit shipped with the rendering-hardening PR.) Converting ripples through every view builder + test, so it waits for a natural rewrite. **Promote when**: adding an /inspect view or reworking DebugViewResult. Surfaced by #1588 round-6 review.

**Why:** Latent trap for the NEXT contributor; harmless in current call graphs.
<!-- SECTION:DESCRIPTION:END -->

## Comments

<!-- COMMENTS:BEGIN -->
author: digest-pass
created: 2026-09-04 19:35

---

Pass 2026-09-04 (TASK-888 half 1, priority-low digest): KEEP. `DebugViewResult` (`commands/inspect/views.ts:37`) still lets `chunkedText` coexist with `content`/`embeds`/`files` at the type level — no discriminated union. Latent trap for the next contributor; waits for a natural rewrite (no promote-when has fired). Evidence: `git grep -n "interface DebugViewResult"` → confirmed all fields present as siblings, no union.

---

author: tzurot
created: 2026-12-26T16:33:44Z

---

Four low notes from the PR 3107 review (2026-12-26, merged as e1626b05a) ride the next /inspect PR: (1) pin escaping for the context and contextual_references bodies in PromptBuilder.test.ts, or note the limit in the redactOwnerOnlySections.ts module doc; (2) note in that doc that a turn starting with tag-like text may be hidden for non-owners; (3) optional summary-embed test beside the inspect embed; (4) tighten the layoutSections spy assertion in PromptBuilder.test.ts. Details are in the PR review.

---
<!-- COMMENTS:END -->
