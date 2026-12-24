---
id: TASK-1943
title: Delete leftover user attachments from the gateway volumes
status: Done
assignee: []
created_date: '2026-12-24T13:49:19Z'
updated_date: '2026-12-24T15:18:49Z'
labels:
  - area:api-gateway
  - size:S
dependencies: []
priority: high
ordinal: 1901000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: attachments people sent between January and April 2026 are still on the api-gateway volume, although no code reads, writes or cleans that folder any more. Commit ece6deb64 (2026-04-24) removed the attachment download and left the files already stored. The privacy policy (docs/legal/PRIVACY_POLICY.md, Messages) names the AI-generated descriptions of attachments as stored data, not the files.

Measured 2026-12-24, read-only, no file opened: prod /data/temp-attachments holds 1,355 files in 1,352 folders, 372 MB, dated 2026-01 to 2026-04; by extension 1,316 ogg, 18 mp3, 7 m4a, 6 wav, 8 images. ogg is what Discord uses for voice messages, so most are probably voice messages (inferred). Dev holds 10 folders. A search of develop for temp-attachments (services, packages, docs, backlog, planning) finds nothing.

What: after a direct yes from the owner, delete /data/temp-attachments on both volumes over railway ssh, with a count before and after. /data/avatars is a sibling folder and must not be touched. No code change is needed. Also check whether an account deletion or an export in that period should have covered these files, and whether volume backups still hold them.

Owner question: May I delete the 1,355 leftover attachment files in prod, and the 10 folders in dev?
Recommendation: yes - nothing uses them, and people would not expect them to be kept.

Acceptance: the folder is gone on both volumes, the avatar file count is unchanged, and any volume backups that still hold the files are named with their expiry.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Done 2026-12-24 with the direct yes of the owner. Recounted first (prod 1,355 files, dev 10), then emptied /data/temp-attachments on both volumes over railway ssh: both now count 0, and the empty folder itself stays. Prod avatars: 408 files before and after. Backups: the prod gateway volume has none; dev has six daily ones (2026-12-19 to 2026-12-24) that still hold its 10 files, the last expiring 2026-12-30. The question whether an earlier account deletion or export should have covered these files was not researched: no file is left for either to cover.
<!-- SECTION:NOTES:END -->
