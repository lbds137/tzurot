---
id: TASK-35
title: Wire the vision fallback loop into RAG-family paths
status: In Progress
assignee:
  - Tzurot
created_date: '2026-07-01T00:00:00Z'
updated_date: '2026-12-28T16:07:14Z'
labels:
  - area:conversation-history
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: high
ordinal: 35000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Wire the vision fallback loop into the RAG-family paths (referenced-message, history re-enrichment, current-message inline fallback)

**Why:** Phase 4 C2b shipped `describeImageWithFallback` for the two paths that hold the auth-INPUTS bundle (`ResolveVisionConfigOptions`) at the vision call site: the direct-attachment `ImageDescriptionJob` (primary) + the extended-context `processCrossProviderVisionImages`. The RAG-family paths still use single-model `describeImage`/`processAttachments` (NO fallback): (1) `ConversationInputProcessor` current-message inline fallback (`processAttachments` at :99), (2) `enrichRagHistory` conversation-history re-enrichment (`ragVisionAuth.ts:119`), (3) referenced-message images (`AttachmentProcessor.ts:255`). Source 4 (referenced-message) is a **primary** source per the routing map, so this isn't purely secondary. All three share `resolveRagVisionAuth`'s resolve-once-reuse-many structure — they thread the pre-resolved `ResolvedVisionAuth` OUTPUT, not the INPUTS the wrapper needs. **Fix shape**: have `resolveRagVisionAuth` also expose the auth-INPUTS bundle (or `ResolvedVisionAuth` carry it), thread `visionAuth` to the three sites, and switch `AttachmentProcessor` to call `describeImageWithFallback`. **Why not now**: the resolve-once-reuse restructure across ~4 files is its own cohesive slice; the two INPUTS-holding paths deliver the headline direct-attachment fallback with no regression (legacy single-model path preserved). **Promote when**: opportunistically after C2b, or when a referenced-message/history-image vision failure should auto-fall-back. Surfaced 2026-07-01 (Phase 4 C2b routing map).
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Raised to high 2026-12-28. Checked: referenced-message images, history re-enrichment and the inline current-message path still try one vision model with no fallback, so a refusal or outage there means the character cannot see the picture, and users notice that. The line numbers above have moved: AttachmentProcessor.ts calls describeImage directly, ragVisionAuth.ts and ConversationInputProcessor.ts call processAttachments.

Grounded 2026-12-28, two things the fix shape above misses. (1) Owner ruling 2026-11-09 (TASK-783 notes) keeps history images off a user's own z.ai plan, so handing these paths the plain auth bundle would reverse it: history and quoted images need the walk with the own plan blocked, and only the inline current-message path may use it. (2) By code reading, not yet confirmed at runtime: `resolveRagVisionAuth` runs on every chat turn, and for a user with no OpenRouter key it spends one of their 100 daily free image descriptions even when the turn has no image. So the pre-resolve is removed rather than extended, and the walk reads the description cache before it resolves any key.
<!-- SECTION:NOTES:END -->
