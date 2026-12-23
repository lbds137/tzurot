---
id: TASK-802
title: Sweep bare escapeMarkdown call sites — defaults do not neutralize masked links
status: To Do
assignee: []
created_date: '2026-08-28 23:12'
updated_date: '2026-09-24 07:28'
labels:
  - 'area:bot-client'
  - 'size:M'
  - 'state:ready'
dependencies: []
priority: medium
ordinal: 802000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PROBED against the installed discord.js, not assumed. escapeMarkdown with default options leaves masked-link syntax completely untouched:
  escapeMarkdown("[Free Nitro](http://evil.example)") returns the input unchanged
  escapeMarkdown("<@everyone>") returns the input unchanged
Only the { maskedLink: true } option escapes the opening bracket, which is what makes the string render as literal text instead of a live clickable link.

So every site that escapes a user-authored string with bare escapeMarkdown and renders it into Discord-parsed text still admits a masked link. There are 111 bare escapeMarkdown call sites in services/bot-client/src outside tests (grep for escapeMarkdown( minus maskedLink). Not all are user-authored input and not all render into a link-parsing surface, so the count is the search space, not the defect count.

Fixed already, do not re-do: the Personality field in observability/ErrorChannelReporter.ts, via a local escapePersonaName using { maskedLink: true }.

Why escape rather than strip: persona names legitimately contain parentheses. Verified escapeMarkdown("Lilith (v2)", { maskedLink: true }) returns it unchanged, while stripMarkdownDelimiters would mangle it. Use the strip only for values where delimiters are never legitimate (model and provider ids).

What: classify the 111 sites — is the value user-authored, and does the surface parse markdown — then apply { maskedLink: true } to the ones that are both. Personality names are the widest exposure since any user can set one via /character create and Personality.name is VarChar(255) with no character restriction (prisma/schema.prisma:430).

Related: TASK-800 covers the /inspect embed, which needs the strip treatment rather than this one because its exposed values are model and provider.

ENUMERATION GAP — the search space above is too narrow (found 2026-08-30 while reviewing the deny UX PR). "111 bare escapeMarkdown call sites" comes from grepping for escapeMarkdown( minus maskedLink, so it structurally cannot find a site that applies NO escaping at all — and that site is strictly worse than a bare-escapeMarkdown one, since bare escaping at least neutralizes the other delimiters. Confirmed instance: services/bot-client/src/commands/deny/detailTypes.ts renders entry.reason raw in the Reason field, while services/bot-client/src/commands/deny/browse.ts wraps the SAME field in escapeMarkdown for its metadata line — one field, two treatments, in one command family. Low severity on its own (reason is authored by whoever ran /deny add, which requires moderator permissions, so it is not open to arbitrary users) but it is evidence the method misses a whole class.

When this sweep runs, widen the enumeration to BOTH shapes: sites that escape insufficiently AND sites that do not escape at all. The second needs a different search — enumerate the values interpolated into embed fields and ask which are externally authored, rather than grepping for the helper. TASK-704 does not cover it either; that one is about unclamped length, not escaping.

Acceptance: the classification is in the closing PR body, every user-authored site rendering into a parsing surface passes maskedLink, and one test pins a masked-link input rendering inert at a representative site.
Member added from PR 2369 review: the two-arg form escapeMarkdown(x, { maskedLink: true }) is now inlined at five bot-client sites (ErrorChannelReporter escapePersonaName, confirmDestructive createHardDeleteConfig, confirmAction buildDeleteConfirmation, SettingsDashboardHandler reset confirm, history/purge not-found) with no shared helper; the sweep should extract one (e.g. escapeEntityName in a bot-client util) so a future site cannot forget the option.

- [ ] TASK-1042 (folded in 2026-12-23): ArchivePromotionScheduler.buildPromotionEmbed passes promotion.slug raw into cappedInlineField.
  Acceptance: a scheduler test with a slug carrying an underscore or asterisk shows the escaped form in the field; no other embed field changes.
<!-- SECTION:DESCRIPTION:END -->

## Comments

<!-- COMMENTS:BEGIN -->
created: 2026-09-24 07:28
---
New members from the beta.229 split release review (2026-09-24). The settings-dashboard overview (buildOverviewEmbed) is fixed in the release-review PR. The main edit dashboard (DashboardBuilder.ts getTitle/getDescription callbacks) still interpolates user-chosen names with no escaping at all: services/bot-client/src/commands/character/config.ts (Editing: displayName title), services/bot-client/src/commands/preset/config.ts (Preset: data.name title), services/bot-client/src/commands/persona/config.ts (Persona: data.name title; the preferredName line in the description). Titles vs descriptions: whether Discord renders a masked link in an embed TITLE is unverified; the persona description line renders markdown. Fix with escapeMarkdown(name, { maskedLink: true }) at each site, with a test per site.
---
New member (post-merge audit of PR 2717, 2026-11-07, driver-verified by reading): services/bot-client/src/commands/deny/view.ts wraps escapeMarkdown(target.trim()) INSIDE a backtick code span on the two miss lines (~62 and ~71). Backslashes do not escape inside a code span (CommonMark; Discord rendering not runtime-confirmed), so a target like 12_3 shows a literal backslash and a backtick in the target still closes the span. The multiple-matches line (~91) interpolates the target unescaped. Owner-only command, targets are normally digit snowflakes, so low impact. Fix shape: drop escapeMarkdown inside code spans and strip or replace backticks in the target instead (or render it outside a code span, escaped); the view.test.ts backtick case builds its expected string with escapeMarkdown itself, so it must assert the literal rendered string.
---
<!-- COMMENTS:END -->
