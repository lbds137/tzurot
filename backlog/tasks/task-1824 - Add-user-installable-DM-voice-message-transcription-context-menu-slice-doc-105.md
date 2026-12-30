---
id: TASK-1824
title: >-
  Add user-installable DM voice message transcription context-menu slice
  (doc-105)
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-21T02:49:16Z'
updated_date: '2026-12-30T06:10:19Z'
labels:
  - area:voice
  - size:M
  - state:ready
dependencies: []
priority: high
ordinal: 1787000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Lila asked (2026-12-20) to scope user-installable app usage in DMs with voice message transcripts in DMs as her primary concern, linked to `doc-105` (`docs/proposals/backlog/user-installable-app.md`). A standalone ephemeral "Transcribe Voice Message" message context-menu command (`ApplicationCommandType.Message`) is decoupled from `doc-105` Phases 1 and 2 (no `SurfaceKind`, no character embed renderer from `TASK-1003`, no public follow-ups, no Wave 2 consent card) and can ship directly after a minimal Phase 0 setup.

What:
1. Minimal Phase 0 prerequisites:
   - Enable `USER_INSTALL` (`applications.commands`) in the Discord Developer Portal.
   - Add `userInstallable?: boolean` to `defineCommand` / `ContextMenuCommandDefinition` (`services/bot-client/src/utils/defineCommand.ts:166-195`), applying `setIntegrationTypes` and `setContexts` on builder data before `deployCommands.ts:64` calls `.toJSON()`.
   - Run a targeted dev `PRIVATE_CHANNEL` manual probe confirming `resolved.messages[target_id]` carries `attachments` (`url`, `content_type`, `duration_secs`), `flags` (`IsVoiceMessage`), and optionally `message_snapshots` in 1:1 friend DMs and group DMs.
2. DM voice-transcript slice:
   - Extract a channel-agnostic transcription helper from `VoiceTranscriptionService` (`services/bot-client/src/services/VoiceTranscriptionService.ts`) using existing predicates (`hasVoiceMessageFlag`, `isVoiceAttachment`, `classifyBotAudio`, `voiceTranscriptCache`) and calling `transcribe(attachments, interaction.user.id)` (`services/bot-client/src/utils/gatewayServiceCalls.ts:546`) against `POST /api/internal/ai/transcribe?wait=true` (`services/api-gateway/src/routes/ai/transcribe.ts:71-176`, which already requires no `guildId`, no `personalityId`, and writes zero Postgres rows).
   - Register the ephemeral `ApplicationCommandType.Message` command (7th of 15 global slots), routing STT billing through the caller's `SttResolver` cascade (BYOK Mistral/ElevenLabs or self-hosted `voice-engine`).
   - Add a user-keyed Redis rate limit on free `voice-engine` STT (`docs/proposals/backlog/user-installable-app.md:74`), exempting BYOK keys.
   - Add a short disclosure to `docs/legal/PRIVACY_POLICY.md` covering user-installed interactions and on-demand transcription of third-party audio (zero Postgres persistence; 1-hour Redis cache).

Acceptance:
- Phase 0 dev probe confirms attachment hydration in 1:1 friend DM and group DM.
- Right-clicking a voice message in a DM, group DM, or server returns an ephemeral transcript billed to the caller's STT cascade with zero Postgres writes; non-voice messages return a clear ephemeral validation message.
- Free `voice-engine` STT enforces a per-user Redis rate limit; BYOK keys bypass it.
- `docs/legal/PRIVACY_POLICY.md` updated; unit + component tests green.

Owner question: Confirm four rulings for the `doc-105` DM voice-transcript slice — (1) allow ephemeral transcription of another person's voice message with a Privacy Policy line, (2) add a per-user Redis rate limit on free `voice-engine` STT (BYOK exempt), (3) limit v1 to Discord voice messages (`isVoiceAttachment`), and (4) keep transcripts ephemeral-only.

Recommendation: Yes to all four — ephemeral third-party transcription writes zero DB rows and matches the 2026-09-17 Consistency ruling, per-user rate limiting protects self-hosted `voice-engine` CPU on global installs, voice-only v1 avoids multi-minute audio-file jobs, and ephemeral-only decouples the slice from Phase 0 follow-up probing and Wave 2 consent cards.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
2026-12-20 (Lila): TARGET CHANGED to DM-visible transcripts (the other party in the DM sees the transcript), not ephemeral-only. Ruling (4) becomes: public/visible response, gated by the Phase 0 probe. Probe: docs/local/task-1824-dm-visible-probe.mjs (throwaway app; three variants: initial public reply / defer+editReply / defer+followUp x2, in 1:1 friend DM and group DM, plus hydration log). Doc-105 row 42 flags forced-ephemeral DM follow-ups as UNVERIFIED. If only the initial response is visible, the slice uses a single-response transcript (no follow-ups). Guilds with Use External Apps off force ephemeral regardless. Needs a human invoking the context menu in a real DM: Lila + a second account.

RULINGS (Lila, 12-20): (1) yes + Privacy Policy line; (2) yes, per-user Redis rate limit, BYOK exempt; (3) voice messages only; (4) DM-visible, probe-gated (ephemeral fallback where forced). Blocked on Phase 0 probe run (Needs Lila).

2026-12-29 (Deck reprioritization & Lila verbatim Privacy Policy approval): Moved to NEXT ahead of TASK-1847, TASK-1991, and TASK-1971; ships in its own release once green (prod release yes is Lila's). Engineering call: do NOT wait for the throwaway-app probe — build on initial response only (public `deferReply` + `editReply`, NO follow-ups; attach full transcript as a file on that same response if too long; stay ephemeral/private where Discord forces it). Probe becomes one check of the finished command on the dev bot (have exact install link and steps ready for Lila; reply 1 line to Deck when starting and when dev check is ready). Keep on dev bot only until prod release yes. Zero transcript text in Postgres or logs (1-hour Redis cache only). Per-user Redis rate limit on free `voice-engine` STT with BYOK exempt; voice messages only. Discord API verified: `PATCH /applications/@me` accepts `integration_types_config` with Bot Token (`"1": { "oauth2_install_params": { "scopes": ["applications.commands"], "permissions": "0" } }`, preserving `"0"` for Guild Install; check `GET /applications/@me` first).

Lila's verbatim approved Privacy Policy wording (2026-12-29, picked "Yes, use this text (Recommended)" — use word for word; if finished code makes any clause untrue, report the clause to Deck instead of changing text):
> **User-installed voice transcription.** If you add Tzurot to your Discord account and use "Transcribe Voice Message" on someone's voice message (in a DM, group DM, or server), Discord sends the bot only that one message; the bot cannot read the rest of the conversation. The audio goes to our own voice engine, or to Mistral or ElevenLabs if you set up your own key with them. The transcript is posted in that conversation, where the others in it can see it, unless Discord limits it to you. We never save it to the database or write it to logs; a temporary copy is kept for up to an hour so the same clip isn't transcribed twice.

2026-12-30 (PR #3195 merged @ `a0889c331`, commit `e0422d5c4` passed 26/26 CI + `claude[bot]` PASS):
- Shipped `"Transcribe Voice Message"` (`ApplicationCommandType.Message`, `userInstallable: true`, `deferralMode: 'none'`, initial response only via `editReply`, `transcript.txt` overflow attachment, `allowedMentions: { parse: [] }`, `enforceQuota: true` scoped to the context-menu command only at 60/60min rolling window — auto-transcription and LLM-pipeline stay unlimited; folded `#2986 (a)`).
- Railway `development` `bot-client` deployed cleanly (`cb587008`, `2026-12-30 00:07 EST`).
- Remaining before close-out: enable Discord User Install on the **dev bot only** (blocked from agent by `agy-command-guard` on `railway variables`; handed safe one-shot dev-only command to owner/Deck), owner dev DM try-out, and explicit owner yes for solo prod release (`develop → main`).
- Privacy policy review note (PR #3195 round 2 #3): `"Discord sends the bot only that one message; the bot cannot read the rest of the conversation."` is inexact in servers where Tzurot is also guild-installed (verbatim text left untouched; flagged to Deck/owner for optional qualifier e.g. `"in DMs and servers the bot isn't in"`).
- Follow-up abuse-alert card filed as `TASK-2022` (updated 2026-12-30: the installable command keeps its 60/hr refusal for good).

2026-12-30 (dev DM check PASSED — relayed by Deck 00:35 EST): Lila tested `"Transcribe Voice Message"` on the dev bot in a real DM. Fresh transcriptions appeared in the bot log at 00:27, 00:30, and 00:34 local with no failure (the 00:34 run was after Lila ticked age-restricted labels on the test app). Dev DM check AC is met. Production release (`develop → main`) still waits for Lila's explicit yes (Deck asks after 08:00). Age-restricted label decision for the prod app filed as `TASK-2023`.
<!-- SECTION:NOTES:END -->
