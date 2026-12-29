---
id: TASK-2019
title: 'Privacy policy: add person: tags and 90-day salted name-hash suppression note'
status: Done
assignee: []
created_date: '2026-12-29T15:54:00Z'
updated_date: '2026-12-29T18:45:33Z'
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
Why: TASK-1989 expands account deletion and extraction suppression to cover third-party `person:<name>` tags on characters the deleted user talked to, and stores per-erasure 90-day salted (pseudonymous) SHA-256 name hashes alongside the salt and the list of surviving characters talked to so late extraction of other users' pre-deletion episodes does not recreate erased facts. Because the salt sits next to the hashes in the same row, a guessed name can be tested with DB access (pseudonymous, not anonymous). Owner ruling 2026-12-29 requires Lila's sign-off on the exact privacy-policy wording before it ships. **Hard release gate:** do not cut a release carrying TASK-1989 / migration `20261229155453_add_erased_entity_suppressions` until this wording is approved and published.

What: Update `docs/legal/PRIVACY_POLICY.md` (Delete everything bullet and Retention table) and bump its `Last updated` date once Lila approves the proposed wording.

Proposed Delete everything edit:
- Change "wherever they are tagged with your username, a persona name, or a preferred name." to "wherever they are tagged with your username, a persona name, or a preferred name (including third-party person tags for characters you have talked to)."
- Append "To keep erased facts from coming back when another person's older conversation is processed after you leave, we keep temporary salted (pseudonymous) hashes of those names — with each hash's salt and the IDs of surviving characters you talked to, and no account ID — for 90 days and drop matching facts extracted from pre-deletion conversations. Because the salt is stored alongside the hashes so our extractor can check candidate names, someone with database access could test a guessed name against them during that window. After 90 days those records are deleted, so reprocessing a much older conversation after that window could still produce one."

Proposed Retention table row:
- `| Salted (pseudonymous) name hashes and talked-to character IDs from deleted accounts | 90 days (swept daily; no account ID; salt stored with hashes) |`

Owner question: Is the proposed privacy-policy wording for person: tags and 90-day salted (pseudonymous) name-hash suppression accurate and approved to publish in docs/legal/PRIVACY_POLICY.md?
Recommendation: Approve as written — it accurately states the 90-day window, the pseudonymous nature of the salted hashes (salt stored alongside hashes), the surviving talked-to character IDs, the talked-to scope for person: tags, and the post-90-day limit.

Acceptance: `docs/legal/PRIVACY_POLICY.md` updated with approved wording and `Last updated` bumped.
<!-- SECTION:DESCRIPTION:END -->

## Comments

<!-- COMMENTS:BEGIN -->
created: 2026-12-29T18:45:33Z

---

Closed 2026-12-29: Lila approved the plainer final wording via AUQ in the Deck session (`~/Projects/deck/tzurot-privacy-2019.md`, 2026-12-29 13:30: "Yes, use this text (Recommended)"). Published word-for-word in `docs/legal/PRIVACY_POLICY.md` with `Last updated: 2026-12-29` in PR #3189 (merged to `develop` at `8f0983e0c`, `claude[bot]` PASS, 28/28 CI checks green). Clears the privacy-policy prerequisite for releasing PR #3188 (`TASK-1989` / `20261229155453_add_erased_entity_suppressions`); the release itself still waits on `TASK-2010` and Lila's OK.

---
<!-- COMMENTS:END -->
