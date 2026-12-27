---
id: TASK-1870
title: >-
  Remove the shapes.inc import and export feature, keeping everything already
  imported
status: Done
assignee: []
created_date: '2026-12-23T06:17:01Z'
updated_date: '2026-12-27T20:08:55Z'
labels:
  - area:ai-worker
  - size:L
dependencies: []
priority: medium
ordinal: 1830000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Lila, 2026-12-23 01:13 EST (relayed by the Deck session): "I deleted my shapes.inc account and everything in it. they completely changed everything there so our old shapes exporter is probably dead. we should have Tzurot delete everything related to that feature". Not urgent; scheduled after joins (TASK-1158) and the settings slice (TASK-1763 4c).

What goes: the /shapes command and all its subcommands; its gateway routes, client methods, schemas and conformance fixtures; the ai-worker import and export jobs, services/shapes, the queue job types, the fetch gate, and the import-job cleanup if nothing else uses it; README, getting-started, docs/commands.md:71, the feature page, and the shapes.inc line at docs/legal/PRIVACY_POLICY.md:107. The policy line goes live with the release that removes the feature, not before. A sweep for "shapes" also hits unrelated uses of the English word, so read each hit.

What must survive:
- Every imported character and memory. No memory row is deleted or changed. Baseline on 2026-12-23, dev and prod alike: 10,491 memories with source_system shapes-inc, all with legacy_shapes_user_id set. Recount after the change.
- legacy_shapes_user_id and source_system on memories, as the record of where each memory came from.
- shapes_persona_mappings (6 rows, 4 personas, dev and prod). services/ai-worker/src/services/reference/BatchResolvers.ts:31 reads it to resolve people by their shapes.inc ids, AccountExportAssembler.ts:458 exports it, and dev/prod sync copies it. No code writes it (searched services, packages and the schema for the model and table names). Keep it unless a separate check shows imported text no longer needs it.
- ExportJob and its cleanup: account export uses the same table. Remove only the shapes side.
- custom_fields on personalities: 69 imported characters hold shapes data there (dev and prod, 2026-12-24), such as personalityHistory and keywords.

Production data: there are no user_credentials rows at all in dev or prod, so there are no stored shapes.inc cookies to delete; recount before the release. import_jobs holds 2 completed rows in prod (1 user, last 2026-02-19) and 4 in dev. Dropping that table, or any other, needs a direct yes from Lila with fresh row counts, in a release after the code stops using it. The code removal does not wait for that.

Checked: the conversation import (TASK-1174) has its own code in packages/tooling/src/memory/import-conversation*.ts and does not name shapes anywhere, so removing the import helpers does not affect it.

Cards to settle when this ships: rule out TASK-259 and TASK-341 as obsolete; drop the shapes part of TASK-268, TASK-1719 and TASK-1720. TASK-133, 208, 273 and 958 are already Done. TASK-1176 (imported Lilith memories 4 to 5 hours late) stays open, because it is about data we keep.

Acceptance: /shapes is gone from Discord; no route, job, client method or doc offers shapes.inc import or export; account export still works end to end in dev and still includes the mappings; a person mentioned by shapes.inc id in an imported memory still resolves to their persona; the memory counts above are unchanged.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Backlog sweep 2026-12-23 (Lila asked for every related task): TASK-259 and TASK-341 are ruled out now; the shapes part is dropped from TASK-268, 1719, 1720, 1644 and 939 (939 keeps the preset page and loses the shapes provenance line only for new pins; existing pins may still have come from an import). The dead ideas in doc-2, doc-14, doc-53, doc-92, doc-94 and the shapes.inc auth-cookie idea are marked. The removal PR also deletes the shapes.inc auth-cookie idea and docs/proposals/backlog/shapes-inc-auth-cookie-migration.md, updates docs/legal/TERMS_OF_SERVICE.md:51 (it promises a shapes.inc export command; goes live with the release, like the privacy line), and updates planning/active-epic.md:25, docs/README.md:64 and docs/proposals/backlog/ux-design-system-spec.md:35,116.

2026-12-23, merged as PRs 3051 and 3053. Checked in dev after the deploy: memories by source_system are shapes-inc 10,491 (all with legacy_shapes_user_id), tzurot-v3 38,951, external-import 44; 6 mappings over 4 personas; import_jobs 4 completed; user_credentials 0. The new worker removed the cleanup-stuck-imports repeat entry at startup. The merged export code, run read-only from a checkout against the dev database for the 4 accounts that hold mappings, puts the mappings and the shapes-inc memories in every archive.

Left before Done: (1) the queue and download half of account export has not run since the change; the weekly export smoke in dev covers it on a system account and was in cooldown on 2026-12-23, so read its next result; (2) prod counts before and after the 3.2.0 deploy; (3) /shapes gone from Discord in prod.

2026-12-24 after the 3.2.0 deploy: prod counts hold (10,491 shapes-inc memories, 6 mappings) and /shapes is no longer registered, so items (2) and (3) are done. Only (1) is left: the dev export smoke was still in cooldown at 14:45 UTC; its next daily check is about 14:45 UTC on 2026-12-25.

2026-12-24, checked at the Deck session's request: does the removal keep imported custom_fields? Yes. No migration drops the column, the removal PRs 3051 and 3053 contain no schema or SQL file, and sync, the character edit routes and account export still carry it. The key customFields.sidecarPrompt never existed: 0 rows in dev and prod, and no commit ever wrote it in code. doc-26 described a plan as shipped and is corrected. The per-user text (backstory) only went into the files the old export produced.

2026-12-26: dropped both blockers (TASK-1158, TASK-1763); the removal shipped in 3.2.0 without them. Only the dev account-export smoke is left. Read from dev Redis today: the weekly cooldown was armed 2026-12-19 23:06 UTC and ends 2026-12-26 23:06 UTC, so the first real run since the removal is the next bot-client start after that, or its daily check near 2026-12-27 19:52 UTC. An earlier note elsewhere said 12-31; that was wrong.

2026-12-27: the dev export smoke passed at 2026-12-26 23:47:25 UTC, 41 minutes after the cooldown ended (dev bot-client log "Export-path smoke passed", job 6fa315ae-e93c-54f1-8c03-59989d58724f). That was the last item; all three are done.
<!-- SECTION:NOTES:END -->
