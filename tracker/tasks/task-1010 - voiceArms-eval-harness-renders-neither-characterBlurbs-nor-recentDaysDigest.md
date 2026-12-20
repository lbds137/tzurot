---
id: TASK-1010
title: voiceArms eval harness renders neither characterBlurbs nor recentDaysDigest
status: Done
assignee: []
created_date: '2026-09-18T03:17:00Z'
updated_date: '2026-12-20T08:45:42Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1006000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PR #2446 review (round 3): services/ai-worker/src/services/eval/voiceArms.ts calls buildVolatilePrefix without wiring characterBlurbs (pre-existing) or recentDaysDigest (new), so an eval run for a personality that has roster blurbs or the digest enabled renders a prompt that diverges from real traffic — a voice/register comparison made with it would be measuring a prompt prod never sends. Not a prod defect; a measurement-validity gap in the harness.
Fix shape: give voiceArms an optional fetch of both enrichments through the same ContextDataSource path ContextStep uses (or accept them as inputs from the caller), so an arm can be run with or without them and the run records which; pin with one test that the prefix carries a supplied digest.
Acceptance: an eval arm for a digest-enabled pair renders the same <recent_days> block the pipeline would, or the run output states the enrichments were omitted.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Shipped in PR #2973 (1ce477980 + fd3dfbb17, 2026-12-20): added fetchVoiceEnrichments, describeEnrichmentStatus, and formatEnrichmentStatus in voiceArms.ts mirroring ContextStep gates & per-field fail-soft; wired into voiceReplay.eval.test.ts and pinned in voiceArms.test.ts.
<!-- SECTION:NOTES:END -->
