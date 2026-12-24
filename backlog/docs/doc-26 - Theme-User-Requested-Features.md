---
id: doc-26
title: 'Theme: User-Requested Features'
type: other
created_date: '2026-07-28 11:11'
---

### Theme: User-Requested Features

_Focus: features requested by actual users — high value._

#### ✨ Multi-Personality Per Channel

Allow multiple personalities active in a single channel. Prior design work: [`docs/proposals/backlog/multi-personality-support.md`](../../docs/proposals/backlog/multi-personality-support.md) — check before re-deriving.

**v1 simplification (user decision 2026-07-03): respond in ACTIVATION ORDER, max 5 slots** — the channel holds an ordered list of up to **5** activation slots. Activating appends to the first free slot at the end; deactivating removes that character and compacts the list (relative order preserved, freed slot opens at the END — no re-sorting, no insertion into the middle). Speaker order = slot order. This defers the hard "natural order / who speaks next" orchestration design to a v2 informed by real usage, and makes v1 build-sized rather than a design boulder. Open v1 questions are small: when does everyone respond vs only the @mentioned one, and does a direct @mention jump the queue.

- [ ] Track up to 5 ordered activation slots per channel (append on activate; compact on deactivate, freed slot at the end)
- [ ] v1 speaker order = activation order; @mention targets respond directly
- [ ] v2 (later, usage-informed): natural-order / salience-based speaker selection
- [ ] Handle @mentions when multiple personalities present
- [ ] `/channel add-personality` and `/channel remove-personality` commands

#### ✨ User System Prompts (Sidecar Prompts)

Per-user text injected into the system message, shaping how characters interact with that specific user. Shapes.inc calls this "user personalization" — a freeform backstory (~3KB) the user writes about themselves per character. During shapes.inc import, this data is preserved in `customFields.sidecarPrompt` JSONB.

- [ ] Add `sidecarPrompt` field to `UserPersonalityConfig` (per-user-per-character) or `User` (global)
- [ ] Prompt assembly: inject sidecar text into system message (after character profile, before conversation)
- [ ] `/persona` dashboard upgrade to edit sidecar prompt
- [ ] Migration: move shapes.inc imported `customFields.sidecarPrompt` to proper field

🔺 **DEMAND SIGNAL 2026-08-31 — a second user asked, and the owner steered toward prioritizing.** The ask arrived in a different shape than this entry describes: a user wanted the bots to stop emitting roleplay actions, which the owner answered needs a prompting change that keeps losing to bug fixes. Same layer, wider purpose — a user-overrides slot is not only "tell the character about me", it is also "tell the character how to behave toward me". Worth widening the framing above before the schema is picked, because a backstory field and a behavior-directive field may not want the same UI even if they share storage.

**The architecture half is TASK-110**, which now carries the grounding: the layer seam is designed (§2.1 of `docs/proposals/backlog/prompt-assembly-architecture.md`) but NOT built (`sections.ts` has tiers, no layers), and — the finding that unblocks this — the user-overrides layer is separable from the channel layer that Phase 4's deferral was actually gated on. Two open questions recorded there rather than here: the per-user-global vs per-user-per-character choice this entry leaves open (it drives the schema), and the tension with the caching epic, since S1 is inside the cacheable prefix and a per-user override fragments it per user. Read TASK-110 before scoping; do not open a third record for this feature.

🔷 **OWNER RULING 2026-09-12 — it is a CASCADE FIELD, not a global-vs-per-character
pick.** The open question above is closed: the answer is both, tiered, the way the
existing settings cascade already works. Owner's words: not wanting to pick one or
the other, and asking whether the config cascade can be standardized to carry more
than the settings it holds today — "maybe we just add this to the existing config
cascade as another field."

That reframes the architecture half substantially. TASK-110 designs a prompt layering
(platform → channel → personality → user-overrides); the config cascade already
resolves user-per-personality → user-default → personality-default → global-default,
and doc-15's accepted design (`docs/proposals/backlog/config-cascade-semantics.md`)
adds a guild tier on top. **These are two independently-designed cascades over nearly
the same tier set, in two docs that do not cite each other.** If sidecar lands as a
cascade field, most of TASK-110's layered-composition engine dissolves into work
doc-15 already owns; what survives is the channel layer, which was trigger-gated
regardless.

**The real design fork, which replaces the closed one:** a config cascade SELECTS ONE
winner (a model id, a TTL, a boolean). A prompt layer may want to ACCUMULATE —
platform and character and user text all present at once. Select-one vs concatenate
is the question to answer, and its natural home is doc-15 item 2, which is already
where cascade resolution semantics get made explicit (the off-vs-inherit
`{ kind: 'inherit' } | { kind: 'off' } | { kind: 'value' }` work).

**Sequencing consequence, owner discussion 2026-09-12:** doc-15 item 2 — standardize
the cascade UX and write the canonical pattern into `.claude/rules/` — is the SPINE
this entry waits on. With the pattern written down, sidecar is a field addition
rather than a design project, and the same is true of the guild tier and off-vs-
inherit. doc-72 (two-level dashboard navigation) is the other prerequisite by
argument rather than by dependency: every member of this cluster ADDS settings
surface, and doc-72 is what keeps that surface navigable — building it after the
cascade expands means shipping the mess first.

Two further notes from the same session:

- **Category taxonomy for what is overridable at all.** The owner's framing is two
  tiers (hard platform constraints users may never override; everything else fair
  game). Reading the assembled prompt suggests four, and the middle two matter:
  (1) platform invariants — the four in `PLATFORM_CONSTRAINTS`, never overridable;
  (2) **assembly contracts** — the nine in `OUTPUT_CONSTRAINTS`, which describe our
  own wire format (do not emit scaffolding tags, how to read the platform-stamped
  header, role attributes, image provenance). Not safety and not taste; a user
  overriding them gets visible artifacts and misattributed quotes, so they stay fixed
  for a different reason than the safety four and that reason should be stated;
  (3) behavioural defaults — response length, structural variety, narrative
  continuity, roleplay-action style. This is what the demand signal actually asked
  for, and what the cascade should carry; (4) **duty-of-care** — the User-Led
  Narrative directive, which exists to stop the model inventing details a user may
  adopt as their own memories. Whether a user can switch that one off is a product-
  ethics call rather than a taste call, and it is the only member of the set that
  wants a deliberate owner decision rather than a default.

  ⚠️ **CORRECTED the same session, after mapping the sources properly** — the owner
  pushed back on assuming which half was which, and was right. The taxonomy above
  assumed PLACEMENT matches CATEGORY. It does not. Output-format content lives on
  BOTH sides: the hardcoded `OUTPUT_CONSTRAINTS` shape output, and so do the three
  DB-side `formattingRules` (asterisks for non-dialogue actions; dialogue as plain
  text without quotation marks; no bullets/numbered lists/structured summaries
  unless asked). The current split is historical, not principled. The four
  categories are still a useful lens for DECIDING what should be overridable; they
  are NOT a description of where things currently live. Verified map below.

- **The source map, verified 2026-09-12** (`PromptBuilder.ts` section list plus
  `PersonalityFieldsFormatter.ts`): HARDCODED in
  `services/ai-worker/src/services/prompt/HardcodedConstraints.ts` —
  `platform_constraints` (S0), `output_constraints` (S0, plus three flag-gated
  real-messages constraints), and `identity_constraints` (S1, built by
  `buildIdentityConstraints(personalityName, realMessagesEnabled)`). FROM THE DB —
  only `protocol` (S1), out of `system_prompts.content`. Everything else is runtime
  (`location`, `participants`, `chat_log`) or V-tier.

- **`system_prompts.content` is JSON, not XML — and that is load-bearing for this
  feature.** The shape is `ProtocolContent { permissions, characterDirectives,
  formattingRules }`, three string arrays. The XML in the assembled prompt is
  rendered IN CODE by `formatProtocolAsXml` (`permissions` → `<permitted>`,
  `characterDirectives` → `<directive>`, `formattingRules` → `<rule>`), with every
  value passed through `escapeXmlContent`. The type's own docblock states the
  reason: JSON is preferred in the database to prevent prompt injection via XML tag
  breaking. User-authored sidecar text carries exactly that risk, so the design must
  KEEP this shape — structured JSON in storage, escaped XML at render — rather than
  inventing a text-blob field. Confirmed the Default row uses the JSON path, not the
  legacy one: the rendered element counts (6 permitted / 20 directive / 3 rule) match
  `formatProtocolAsXml`'s output exactly.

- **A legacy XML fallback path exists** (`PersonalityFieldsFormatter.ts`: content
  that does not parse as the JSON schema is passed through as raw XML with
  placeholder replacement), so two formats may be live in that table at once. Check
  which format the three non-Default rows use before any migration touches them.

- **The demand signal is one array element.** "Can the bots stop doing roleplay
  actions" is `formattingRules[0]` — the asterisks rule. It already lives in a
  per-personality-joinable JSON object with the right decomposition. So the smallest
  honest slice of this feature is not the layered-architecture epic: it is giving the
  EXISTING `ProtocolContent` object a tier dimension and a write path. The schema for
  customization is already built; what is missing is cascade resolution over it and a
  UI.
- **Precedence is the risk this design runs on.** TASK-949 records two instruction
  sources with no stated precedence between them (the voice anchor and protocol
  directive 17) producing measurably wrong behaviour — a model re-litigating one rule
  five times in a single reasoning trace and resolving it against the anchor. A
  cascade means four or five such sources. Fix TASK-949 first and read one fresh
  trace: it is the smallest available test of whether an explicit precedence
  statement actually stops the litigation, before a design built entirely on
  precedence commits to it.

#### ➡️ Channel Allowlist/Denylist — MOVED to doc-75 (Guild / Server Management), Phase 3

Its rationale ("reduces server kicks") and its command scope ("for server
admins") make it moderator-facing, not a one-off user request — it belongs with
the rest of that surface rather than among unrelated feature asks. Full sketch
lives in doc-75.

#### ✅ Multi-Character Invocation Per Message — SHIPPED (MultiTagCoordinator: fan-out, slot-ordered delivery, crash recovery)

#### ✨ PluralKit Interop — system import/sync + proxied-message persona pairing

**DESIGN ACCEPTED 2026-07-05**: [`docs/proposals/backlog/pluralkit-interop.md`](../../docs/proposals/backlog/pluralkit-interop.md) — uuid-keyed mapping table, link/import/sync (tokens never stored), name-prefilter pairing with the discard privacy contract, hold+idempotency trigger dance; phases: import → pairing → triggers. **UNFROZEN 2026-12-23 (owner)**: starts after the deletion work (TASK-1858, TASK-1800) with phases 1 and 2; phase 3 is decided after them. The design gets a refresh review first (its "proxied messages cannot trigger characters" was disproved on dev: the original does, before the proxy deletes it).

User request 2026-07-05 (recalled from earlier thinking). Three connected parts for plural systems using PluralKit alongside Tzurot:

1. **PK system export → Tzurot persona import/update**: a user exports their PluralKit system (members: names, avatars, descriptions, pronouns) and imports it to create/update matching Tzurot personas — one persona per system member.
2. **Identity stability via PK's internal IDs**: PK members carry stable internal identifiers that survive display-name changes; store the PK member ID on the imported persona so a **PK-sync** re-import updates in place instead of duplicating, and identity holds even when the proxied webhook name changes.
3. **Proxied-message → persona pairing**: when a PK member speaks (PK webhook proxy), Tzurot should attribute the message to the corresponding imported persona — so the character knows WHO is speaking, the right persona accrues memories, and multi-member conversations attribute correctly.

**Known interactions to ground**: the dormant `isProxyMessage` stub (prior intent in code); the human-users-only invariant (#1464 — PK-proxied messages are webhook/bot messages and may be filtered from context today); prompt-assembly's speaker attribution (accepted design — PK members are distinct speakers); memory's persona scoping (accepted design — memories must accrue to the right member's persona). PK's public REST API likely provides the pairing primitive (message-lookup endpoint) — verify in design grounding.

**Design session queued with the message-actions design** (shared PluralKit research wave, 2026-07-05).

#### ✨ Message-Action Affordances: edit / regenerate / delete / ping (emoji reactions + edit flow)

**DESIGN ACCEPTED 2026-07-05**: [`docs/proposals/backlog/message-actions.md`](../../docs/proposals/backlog/message-actions.md) — context-menu → ephemeral panel (no reactions v1), Info/Delete → Regenerate → Edit phasing, edit-in-place-first chunk strategy (owner-refined), permissions = triggering user + bot owner. PluralKit research done (mandate below discharged).

**🔺 PRIORITY BUMPED — owner 2026-07-30**: _"bump the priority on app context menu commands for regenerating an AI output, and maybe one for deleting bot messages or webhooks. but only accessible to the bot owner and whoever triggered that bot message or webhook reply (similar rules to inspect)."_

The re-ask matches the accepted design exactly — **Regenerate** and **Delete** are both already spec'd at `permission = triggering user (via personaId → Persona.ownerId) or bot owner`, and the design's own rationale cites `/inspect` as the precedent ("D16 already commits to message context-menu commands (Inspect) — same registration, second command"). Nothing to re-design; this is a build-order change.

Owner's named priority is **Regenerate first, Delete second** — note this INVERTS the spec's Info/Delete → Regenerate → Edit phasing, which front-loaded the cheap actions. Worth one conversation before building: Regenerate is the most valuable and the most complex (re-run generation + the three chunk-count cases + history + memory re-capture), so leading with it means the hardest slice ships first with no warm-up on the panel plumbing.

**Known dependency, unchanged**: Delete's memory propagation needs the accepted memory design's Phase-0 `messageIds` linkage. Regenerate needs `triggerMessageId` rows (Phase-0 FK) with a diagnostics fallback for pre-FK rows (that window is 7d as of 2026-08-26, was 24h — the fallback reaches back a week further than this line assumed). Neither is satisfied by a context-menu command alone — check both before scheduling.

The context-menu infrastructure itself is NOT a blocker: `services/bot-client/src/commands/inspectMessage.ts` already ships a `ContextMenuCommandBuilder` with `ApplicationCommandType.Message`, and `CommandHandler.ts:122` already routes them.

User request 2026-07-03, expanding the earlier emoji-actions idea. Inspiration is part shapes.inc (emoji-reaction support for a couple of these) and part PluralKit (proxied-message editing; 🔔 bell to ping the proxied user). **Research-first**: PluralKit is open source — study how it does webhook-message editing/reactions for one working reference (not to copy, but as information on one way of doing it). Scope should also include a brainstorming/research pass on adjacent usability improvements that would make Tzurot better.

- [ ] Research pass: PluralKit's edit/reaction mechanics + shapes.inc reaction UX + broader usability-improvement brainstorm (council candidate)
- [ ] **Edit assistant responses** (PluralKit-style, for the invoking user / character owner) — webhook message edit + authorization model
- [ ] **♻️ regenerate** a response that bugged out (re-run generation, replace the webhook message)
- [ ] **❌ delete** a response
- [ ] **🔔 ping** the user a proxied/character message relates to (PluralKit parity)
- [ ] **🚩 Report Issue** (owner idea 2026-07-27, from the GLM `<action>`-tag leak report) — panel action (and/or `/inspect` button) that posts to the owner's audit-log channel: message link, character, reporter, optional modal note. **Load-bearing detail: reporting PINS the evidence** — snapshot or TTL-extend that message's diagnostic log at report time, so a user report beats the inspect window without changing global retention. **Motivation weakened but not removed as of 2026-08-26**: global retention went 24h → 7d, and the incident this cites (the tag-leak report, which arrived >24h late with the log already gone) would now be caught. A report arriving after a week still loses the log, so pinning keeps its value for the tail — it is just no longer the only thing standing between a late report and no evidence. Rate-limit per reporter.
- [ ] Other action mappings (❤️ positive feedback, 👎 regenerate-variant, etc.)
- [ ] Hook into reaction events (reactionAdd handler) + action dispatch by emoji → action mapping
- [ ] **Consistency invariant (applies to edit/delete/regenerate alike): conversation history AND memories must be updated to match the surviving message content** — an edited/regenerated reply must not leave the old text in history/LTM, and a deleted one must not persist as if it happened

#### ✨ Denylist Duration Support

Allow `/deny` entries to have an optional expiration for temporary bans (e.g., `duration:24h`). Requires `expiresAt` column, filter check, and BullMQ cleanup job.

#### ✨ Transcript Spoiler Word List

Admin-managed list of words to auto-spoiler in voice transcripts (`||word||`). Add `spoilerWords` string array to `AdminSettings` JSONB with case-insensitive word-boundary matching.

