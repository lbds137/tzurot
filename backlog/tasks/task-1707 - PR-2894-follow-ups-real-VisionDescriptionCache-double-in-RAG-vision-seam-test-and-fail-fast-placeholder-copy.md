---
id: TASK-1707
title: >-
  PR #2894 follow-ups: real VisionDescriptionCache double in RAG vision seam
  test and fail-fast placeholder copy
status: To Do
assignee: []
created_date: '2026-12-07T01:46:26Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1679000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Follow-ups from PR #2894 (TASK-1667) claude-review rounds 1-2: (1) Replace the hand-stubbed visionDescriptionCache mock in services/ai-worker/src/services/multimodal/ragVisionAuthFailFastSeam.test.ts with a real VisionDescriptionCache instance backed by an in-memory Redis Map double so canonical store/getCanonical key shapes are exercised end-to-end (per 02-code-standards.md mode-contract seam test rule), and add a cross-reference comment linking MultimodalProcessor.resolveUnavailableImage and AttachmentProcessor.processImageAttachment. (2) Confirm whether visionAuthFailFastDescription (/settings apikey set prose) should remain shared or use cause-specific copy when failFast comes from VisionFallbackQuota exhaustion or piggyback guest admission denial.
<!-- SECTION:DESCRIPTION:END -->
