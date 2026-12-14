---
id: TASK-1763
title: Settings dashboards read as internal vocabulary to users other than the owner
status: To Do
assignee: []
created_date: '2026-12-14T06:17:33Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1727000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the owner (2026-12-14, screenshot of the channel Memory page) judged the settings dashboard confusing for other users. Observed on that page: each setting shows a value line and a source line with no labels ("Enabled" / "Set here", "10" / "Auto (default)"), so it reads as two settings or as a contradiction; names are pipeline vocabulary (Verbatim Exchanges, This-Channel Content: Every turn, Cross-Channel Content: Both sides, Share Chat History: Always Shared); numbers have no direction (Memory Relevance 0.5); "Auto (follows Max Messages)" points at a setting on another page; one emoji marks several different things (scroll for This-Channel Content, Share Chat History and the value Always Shared); "Set here" never says whether here is the channel, the character or the user.

What (owner ruling 2026-12-14, AskUserQuestion: plain wording + help, no regrouping, no behaviour change): plain-language names; a one-line description per setting (embed line and/or the edit select menu option description); a labelled source line (e.g. Source: this channel / Default); numbers carry their direction and meaning; cross-references name the page they point at; one distinct emoji per concept. Applies to every settings dashboard sharing the builder (channel, character, defaults, admin system), not only this page.

Where: services/bot-client/src/utils/dashboard/settings/settingsConfig.ts and SettingsDashboardBuilder.ts (labels and source rendering), settingsIndexView.ts.

Acceptance: a reader who has never seen the code can say what each setting does, what its current value means and where it was set, from the dashboard alone; snapshot or builder tests pin the new labels; seyag:accessibility pass (source marker is not colour alone).
<!-- SECTION:DESCRIPTION:END -->
