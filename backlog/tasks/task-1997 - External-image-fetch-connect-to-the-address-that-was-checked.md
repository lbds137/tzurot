---
id: TASK-1997
title: 'External image fetch: connect to the address that was checked'
status: To Do
assignee: []
created_date: '2026-12-27T20:36:57Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1955000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: safeExternalFetch checks the resolved address, then fetch resolves the name again. The two answers can differ. Moved here from the idea list in doc-53.

What: a custom undici Agent whose connect.lookup runs the same check, or pins the connection to the checked address. Reference: https://github.com/azu/request-filtering-agent does this for the Node HTTP client. Low, because the fetch is https only, redirects are errors, the response must be an image and the size is capped.

Acceptance: a test with a lookup that changes its answer between calls shows the connection uses the checked address or fails.
<!-- SECTION:DESCRIPTION:END -->
