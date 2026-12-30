---
id: TASK-1971
title: 'Public README: say what the repo is, who it is for, and where to start'
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-27T15:15:25Z'
updated_date: '2026-12-30T08:29:01Z'
labels:
  - area:docs
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1929000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the README opens with architecture instead of what the bot does, and a newcomer cannot tell which part is for hosting, using or changing it. TASK-1951 fixed the setup half with docs/self-hosting.md; this is the rest.

What (one PR to develop, no release needed for it):
- New README top: what it is, that the repo is source code and not a hosted bot, adults only, and three entry points (run it, use it, change it).
- Setup and container sections shrink to a link to docs/self-hosting.md. Architecture and integrations move to docs/architecture.md. Project structure and test lanes move to a new CONTRIBUTING.md.
- guard:readme reads the package and service lists, prerequisites and slash commands from the README by heading (packages/tooling/src/dev/check-readme-classes.ts), so its target moves in the same change. README anchors linked from docs/README.md and scripts/README.md move too.
- Correct what the code contradicts: chat runs on OpenRouter or a Z.ai coding plan (CHAT_CAPABLE_PROVIDERS), settings have five tiers (docs/commands.md), model counts disagree (300+ and 400+).
- docs/self-hosting.md: keep the known gaps, drop the story of the VM proof.
- docs/README.md: group links by reader first.
- Owner-approved GitHub description, set when the README reaches main: "Self-hosted Discord bot for AI characters with long-term memory, voice and a choice of model providers". The name in LICENSE and README stays.

Acceptance: guard:readme passes against the new targets and still fails on a removed package entry; every relative link in the changed files resolves; the first screen answers what, for whom, what it needs and where to start.

Related: TASK-1951 (guide), TASK-1067 (done), doc-25 (its quick start is linked from the new README), doc-30, doc-58 (pass already executed).
<!-- SECTION:DESCRIPTION:END -->
