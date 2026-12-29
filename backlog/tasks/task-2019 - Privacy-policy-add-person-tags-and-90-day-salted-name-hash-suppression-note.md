---
id: TASK-2019
title: 'Privacy policy: add person: tags and 90-day salted name-hash suppression note'
status: To Do
assignee: []
created_date: '2026-12-29T15:54:00Z'
labels:
  - area:docs
  - size:S
  - state:owner
dependencies: []
priority: low
ordinal: 1977000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: TASK-1989 expands account deletion and extraction suppression to cover third-party `person:<name>` tags on characters the deleted user talked to, and stores per-erasure 90-day salted SHA-256 name hashes so late extraction of other users' pre-deletion episodes does not recreate erased facts. Owner ruling 2026-12-29 requires Lila's sign-off on the exact privacy-policy wording before it ships.

What: Update `docs/legal/PRIVACY_POLICY.md` (Delete everything bullet and Retention table) and bump its `Last updated` date once Lila approves the proposed wording.

Proposed Delete everything edit:
- Change "wherever they are tagged with your username, a persona name, or a preferred name." to "wherever they are tagged with your username, a persona name, or a preferred name (including third-party person tags for characters you have talked to)."
- Append "To keep erased facts from coming back when another person's older conversation is processed after you leave, we keep salted one-way hashes of those names (with no account ID) for 90 days and drop matching facts extracted from pre-deletion conversations; after 90 days those hashes are deleted, so reprocessing a much older conversation after that window could still produce one."

Proposed Retention table row:
- `| Salted name hashes from deleted accounts | 90 days (swept daily; no account ID or plaintext names) |`

Owner question: Is the proposed privacy-policy wording for person: tags and 90-day salted name-hash suppression accurate and approved to publish in docs/legal/PRIVACY_POLICY.md?
Recommendation: Approve as written — it accurately states the 90-day hash window, the talked-to character scope for person: tags, and the post-90-day limit.

Acceptance: `docs/legal/PRIVACY_POLICY.md` updated with approved wording and `Last updated` bumped.
<!-- SECTION:DESCRIPTION:END -->
