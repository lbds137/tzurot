---
id: TASK-104
title: Trim 7 over-cap voice references
status: Deferred
assignee: []
created_date: '2026-05-13 00:00'
updated_date: '2026-10-12 22:50'
labels:
  - 'size:S'
  - 'area:voice'
dependencies: []
priority: low
ordinal: 104000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->

Trim 7 over-cap voice references

**Why:** Blocked on owner re-uploading trimmed clips for 8 personalities (refs >30s silently fall through Mistral cloning to self-hosted): `rich-fairbank-meshavesh-astrategi` (235.63s outlier), `verosika-hi-sukubusit` (43.15s), `baphomet-ani-miqdash-tame` (39.94s), `machbiel-ani-mistori` (33.62s), `shekhinah-hi-akhat-kan` (33.38s), `ha-shem-keev-ima` (31.78s), `sir-pentious-malakh-nachash` (30.35s), plus `lilith-tzel-shani` (29.99s — at the cap). No code work — audit tool shipped 2026-05-13. **Re-run** `pnpm ops voice-refs:audit --env prod` after each trim batch. Deferred 2026-05-19 (inbox sweep).

Owner question: Do you want to schedule the trim-and-reupload batch for these 8 personalities now, or keep it filed?
Recommendation: Keep filed until you have the trimmed clips — the task states there is no code work left and the only remaining step is owner-side re-uploading, after which the re-run is a single `pnpm ops voice-refs:audit --env prod`.

Decision 2026-09-02 (owner): keep filed; the remaining step is the owner re-uploading trimmed clips, then one audit run.
Owner ruling (2026-11-20, AUQ): keep filed until the owner has trimmed clips (the recommendation); then one voice-refs:audit --env prod closes it.
Deferred trigger: after:2027-03-15 — minted review date per TASK-1780; the event line (the owner uploads trimmed clips) rides alongside. Re-look on the date; promote only if the event has fired.
<!-- SECTION:DESCRIPTION:END -->

## Comments

<!-- COMMENTS:BEGIN -->
author: digest-pass
created: 2026-09-04 19:35
---
Pass 2026-09-04 (TASK-888 half 1, priority-low digest): KEEP. Owner already ruled on this 2026-09-02 ("keep filed; remaining step is the owner re-uploading trimmed clips, then one audit run") — no code work remains, this row just confirms the decision stands. Evidence: `cat` of the task file shows the 2026-09-02 owner decision appended below the original description.
---
<!-- COMMENTS:END -->
