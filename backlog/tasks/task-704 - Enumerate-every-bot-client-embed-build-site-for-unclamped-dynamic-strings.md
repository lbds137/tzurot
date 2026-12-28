---
id: TASK-704
title: Enumerate every bot-client embed build site for unclamped dynamic strings
status: To Do
assignee: []
created_date: '2026-08-20 17:19'
labels:
  - 'area:bot-client'
  - 'size:M'
  - 'state:ready'
dependencies: []
priority: medium
ordinal: 704000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the 2026-08-20 prod incident (owner-reported): /character edit died because one section preview exceeded the 1024-char embed field cap and discord.js throws at build time rather than truncating. PR #2161 fixed the dashboard builder structurally, the identity preview, and /character view direct sites - but bot-client builds embeds in many more places (admin commands, browse, servers, memory views, the Components-V2 view renderer) and any dynamic string interpolated into setTitle/addFields/setDescription/setFooter from user- or import-controlled data is the same class.

What: enumerate deterministically (grep addFields, setTitle, setDescription, setFooter across services/bot-client/src, minus test files), classify each site static-safe vs dynamic, and route every dynamic site through clampEmbedText (utils/embedLimits.ts) or a bounded truncation. Check the Components-V2 renderer (viewV2.ts) against its own component text caps too.

Acceptance: the enumeration (site list with per-site verdicts) is in the closing PR body; every dynamic site is clamped or has a stated boundedness argument; a canary shows at least one newly-clamped site would have thrown pre-fix.

Two members added from the #2161 review rounds: (1) clampEmbedText / truncatePreview / truncateField all slice by UTF-16 code unit, so a cut landing inside a surrogate pair leaves a broken glyph before the ellipsis - fix once code-point-safe with a boundary test straddling an astral character (cosmetic only, cannot re-throw); (2) the aggregate ~6000-char total-embed limit is NOT enforced by discord.js at build time (probed: 7x1024-char fields build fine), so it is an API-side rejection class distinct from the build-time throws - decide whether the sweep should budget totals or accept the API error as the backstop.

Further members from the #2161 round-3 review (the highest-risk four ship in the immediate clamp follow-up PR; these stay for the sweep): consolidate TEXT_LIMITS.DISCORD_EMBED_FIELD into DISCORD_LIMITS.EMBED_FIELD (pre-existing duplicate of the same 1024 cap); shapes/browse.ts:89-93 (third-party shapes.inc names, uncapped, joined list-embed description); SettingsDashboardBuilder.ts buildOverviewEmbed/buildSettingEmbed (own EmbedBuilder outside the clamped shared builder - inputs look bounded today, same exposure). Verified-safe sites from the same review (skip in the sweep): persona/view.ts, memory/browse.ts, factsBrowse.ts, deny/detailEdit.ts, character/import.ts, browse/listEmbedBuilder.ts.

Member RESOLVED 2026-08-28 (PR #2245, the ops-alert-embed enrichment): services/bot-client/src/observability/ErrorChannelReporter.ts was on NEITHER list here - not a member, not verified-safe - so it was simply unswept. Its buildEmbed now routes every dynamic field (Personality, Model, Provider, and the pre-existing Command and Request ID) through cappedInlineField; Duration and Occurrence are computed strings with bounded shapes and stay literal. Worth noting for the sweep because this site has the worst failure mode of any of them: the throw lands in reportError own fail-open catch, so the report is silently dropped, and this module is how a failure becomes visible at all. When enumerating the remaining sites, check for other build sites sitting inside a swallowing try/catch - a clamp gap there costs the whole signal rather than one broken reply. Pinned by a test asserting an over-long wire-sourced value clamps to EMBED_CAPS.fieldValue with the shared ellipsis, canaried against a pass-through.

Post-#2163 state and remaining members: (a) RESOLVED there — clampEmbedText is surrogate-safe and guards non-positive caps; strike that from the earlier member list. (b) STILL OPEN, Medium: detailCard's caller-cap branch measures by CODE POINTS (truncateByCodePoints) while discord.js validates UTF-16 .length — a 3800-code-point astral-heavy description can exceed 4096 UTF-16 units and throw; the no-cap floor branch is immune (clampEmbedText, UTF-16). The #2163 body claimed this was already noted here; it was not — that claim was wrong until this edit. (c) Small: factsDetail's Forget clamp uses a bare 3800 where EMBED_DESCRIPTION_SAFE_LIMIT exists (memory/detail.ts uses the constant) — swap during the sweep.

Member added from the #2331 round-2 review (2026-09-04): services/bot-client/src/commands/inspect/embed.ts carries two hand-rolled `substring(0, 200)` truncations ahead of toInertCodeSpan — the Error field's message and, since #2331, the finish-reason default arm (grep `substring(0, 200)` in that file). Both cut on UTF-16 code units, so a 200-boundary inside an astral character leaves an unpaired surrogate; cosmetic only (a replacement glyph, no throw — the same class as member (1) above, resolved for clampEmbedText in #2163). Swap both to clampEmbedText during the sweep; #2331 mirrored the sibling on purpose rather than introducing the helper into that file alone.
Member added from the browse-truncation PR round 3 review (2026-09-09): services/bot-client/src/commands/memory/detailModals.ts buildTruncationWarningEmbed cuts memory.content with substring(0, 200) into an embed description (grep substring(0, 200) in that file) — the same UTF-16 cut as the inspect/embed.ts pair above. Fix shape for every member of this class is now one line: the shared truncateToUtf16Units in packages/common-types/src/utils/codePointTruncation.ts (charged suffix, surrogate back-off, empty for a budget under the suffix) — the module that PR created. The (b) detailCard code-point-vs-UTF-16 mismatch above stays open and has the same fix shape.
<!-- SECTION:DESCRIPTION:END -->

Four more members from the beta.221 pre-release audit (2026-09-09), all the same UTF-16 display cut, cosmetic only: services/bot-client/src/commands/memory/detail.ts (grep: memory.content.substring(0, 200)), services/bot-client/src/commands/inspect/views.ts (grep: m.preview.substring(0, 100)), services/bot-client/src/commands/persona/view.ts (grep: contentText.substring(0, CONTENT_PREVIEW_LENGTH)), services/bot-client/src/utils/HistoryLinkResolver.ts (grep: substring(0, 497)). Enumeration command that found them: grep -rn for .substring(0, followed by a constant or literal across services/bot-client/src excluding tests. Fix shape unchanged: truncateToUtf16Units.

Member added from the #3147 review (2026-12-27): services/bot-client/src/commands/settings/data/delete.ts buildWarningDescription lists up to 12 shared and 12 unused character names (up to 255 characters each before escapeMarkdown) in one embed description with no total cap, so long names can pass the 4096 limit and the account-delete dialog would fail to open. Fix shape: keep the fixed warning and confirmation text whole, and clamp the name lists. Test with 24 names of maximum length.
