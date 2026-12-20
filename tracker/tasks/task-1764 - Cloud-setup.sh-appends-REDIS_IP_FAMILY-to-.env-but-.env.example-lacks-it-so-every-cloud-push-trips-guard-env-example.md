---
id: TASK-1764
title: >-
  Cloud setup.sh appends REDIS_IP_FAMILY to .env but .env.example lacks it, so
  every cloud push trips guard:env-example
status: In Progress
assignee:
  - tzurot-b
created_date: '2026-12-14T06:58:07Z'
updated_date: '2026-12-20T13:07:29Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1728000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: .claude/cloud/setup.sh:231 appends REDIS_IP_FAMILY=4 to .env; the pre-push guard:env-example then fails with "in .env but not .env.example: REDIS_IP_FAMILY". Seen on cloud unit t1760-stream-log r1, which had to comment the .env line out to push. The key is already exported by /tmp/cloud-env.sh (setup.sh:142).

What: either add REDIS_IP_FAMILY to .env.example with a comment, or stop appending it to .env (env export suffices).

Acceptance: a fresh cloud unit pushes with no manual .env edit.
<!-- SECTION:DESCRIPTION:END -->
