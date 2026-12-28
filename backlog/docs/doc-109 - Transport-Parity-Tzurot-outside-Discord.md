---
id: doc-109
title: Transport Parity - Tzurot outside Discord
type: specification
created_date: '2026-09-30 04:32'
---

# Transport Parity — Tzurot outside Discord (doc-109)

Theme kickoff: Lila via Deck management, 2026-09-30 ~00:30; deputy driver while she is away:
Deck management (`dev-docs-66`). Fleet: **Tzurot driver** (this repo), **Spacebar server fork**
(`~/Projects/spacebar-server`; instance behind Caddy `:8443`, tailnet-only), **Machloket client**
(`~/Projects/machloket`). Goal: Tzurot runs against a non-Discord transport at feature parity.

This doc is the **Tzurot-side requirements artifact** the other two build against. Facts marked
**[as-exposed-today]** describe what the fork exposes as of 2026-09-28 (reported by the Spacebar
fork session, TASK-1137 notes) — the canonical API-contract home is decided separately when the
three analyses land (deputy ruling 2026-09-30).

Requirement IDs: **TR-n.m**. Owner tags: **[S]** Spacebar server fork · **[C]** Machloket client ·
**[S+C]** both · **[T]** Tzurot-side work (ours). Each section ends with what verifies it.

**Key structural fact (from the Appendix A inventory, 2026-09-30): bot-client is the ONLY process
that speaks Discord.** ai-worker has zero discord.js imports (it consumes DB-persisted message
envelopes + attachment URLs); common-types has only type-level/pure-helper imports; and there is
**no Discord voice-gateway code anywhere** — voice is voice-message attachments in, TTS files out.
Every [S]/[C] requirement below is therefore about ONE client process's surface (discord.js 14.27,
discord-api-types 0.38.55).

## What "runs outside Discord" means here

- Per-process, additive `DISCORD_INSTANCE_ORIGIN` — shipped as #2554 (`62962798e`, TASK-1137):
  a bot-client process with the origin set talks to the instance; unset = byte-for-byte Discord.
  "Both at the same time" (owner requirement, 2026-09-27) = two bot-client processes.
- Joint-boot topology (TASK-1137): REST base `<origin>/api` v10 **[as-exposed-today]**, gateway
  discovered via `/gateway/bot`, CDN at the origin root on the same port as `/api`
  **[as-exposed-today]**. Deck-local run: local containers, DB `tzurot_spacebar`, Redis `/1`.
- Tzurot's own surfaces do not move: api-gateway, ai-worker, voice-engine, and the DB are
  transport-agnostic except where TR-5 (CDN) touches ai-worker.

## TR-1 — Gateway & events

- **TR-1.1 [S]** The event set (Appendix A group 1 is authoritative): MESSAGE_CREATE,
  INTERACTION_CREATE, READY (complete: user, application, guilds **with channels and DM channels**),
  GUILD_CREATE, client Error, GUILD_MEMBER_UPDATE, GUILD_MEMBER_REMOVE, raw dispatches (the
  GatewayWatchdog timestamps every raw event), and shard-lifecycle payloads (ShardResume's
  replayed events, ShardReady's unavailableGuilds). A liveness probe does
  `guild.members.fetch({ query: '', limit: 1 })` and waits for the GUILD_MEMBERS_CHUNK response —
  query-based member fetch must work. READY-completeness **fork-verified 2026-09-30**: full
  READY in ~200 ms for both bot tokens, through the Caddy twin and direct, zero-guild bots
  included; Tzurot's own retry confirms at the boot.
- **TR-1.2 [S]** Message payload field parity for the fields handlers read (Appendix A group 1
  tallies): author identity incl. `.bot`, channel + channel.type (14 channel types consumed),
  embeds (incl. `image.proxyURL` preference — see TR-5), content, `messageSnapshots` (26 read
  sites — forwards are load-bearing), `reference` (22 sites; `mentions.repliedUser` keys
  reply-personality resolution; TASK-954 documents it), guildId, components, attachments (10
  sites), createdAt/createdTimestamp (derived from the snowflake id — see TR-6.1), member,
  webhookId, type (13 MessageType members consumed), mentions, flags, stickers, poll,
  applicationId, partial.
- **TR-1.3 [S]** DM delivery. Two stacked mechanisms: (a) discord.js v14's MessageCreateAction
  **silently drops DM MESSAGE_CREATE when the channel is not cached** (`DMCacheWarmer.ts:4-15`
  documents it) — so READY (or an equivalent early point) must deliver the bot's DM channels;
  (b) Discord does not re-subscribe a bot to existing DM channels after gateway reconnect —
  `StartupDMPrewarmer` + `DMCacheWarmer` carry that on Discord today. The fork must pick and STATE
  one of: replicate Discord's shape exactly (warmers keep carrying it), or re-deliver DM channel
  subscriptions on READY/resume (root-cause fix; warmers become redundant but harmless). Silent
  divergence reproduces the "DMs silent" failure class (`.claude/rules/04-discord.md`).
  **Fork decision 2026-09-30: option (b)** — READY already builds DM channels from the
  recipients list (`Identify.ts:232,:626`), resume replays per-session buffered events incl.
  DMs (patch `7c69a3f10`, unit-tested); warmers redundant but harmless. Code-read; boot
  verifies the runtime shape.
- **TR-1.4 [S]** Resume + fresh IDENTIFY both deliver without loss: transient drops resume
  (session_id + resume gateway); process restarts IDENTIFY-fresh (deploys) and rely on TR-1.1's
  complete READY plus the startup warmers. Partials `[Channel, Message, User]` are configured
  specifically so DM MESSAGE_CREATE fires after restart — the server side must not assume the
  client holds pre-restart cache.
- **TR-1.5 [C]** DM interactions must reach the server with correct DM context (Machloket
  self-reported 2026-09-30: their client sent `guild_id "@me"` and the server refused; being fixed
  client-side). `DMSessionProcessor` + `nsfwVerification` depend on DM INTERACTION_CREATE **and**
  MESSAGE_CREATE both working. DMs are this bot's primary home — high priority.
- **TR-1.6 [S]** Intents configured: Guilds, GuildMessages, MessageContent, GuildWebhooks,
  DirectMessages, **GuildMembers (privileged)**. The server must emit everything these gate —
  content-bearing guild+DM messages, member add/update/remove — and must accept the privileged
  intent at IDENTIFY.

## TR-2 — Interaction lifecycle

- **TR-2.1 [S]** Interaction tokens with Discord-shaped validity: ack (defer) accepted within the
  3-second window; token usable for editReply/followUp ~15 minutes after. Tzurot's ack-state
  machine reads `interaction.deferred`/`replied`/`createdTimestamp` (18/13 reads) and its
  autocomplete handler self-budgets at 2500 ms against the 3 s ack — AI generation legitimately
  runs minutes, so post-defer validity is load-bearing. If fork windows differ, state numerically.
- **TR-2.2 [C]** Deferred state renders ("thinking…"); ephemeral responses (`MessageFlags.
  Ephemeral`, 255 uses) visible only to the invoker — server stores/delivers flags, client honors.
- **TR-2.3 [S+C]** The classified component/modal surface (Appendix A group 3): buttons; **string
  select menus only** (no user/role/channel-select interactions are used); modals with
  TextInputStyle Short/Paragraph **only** (no modal FileUpload input); message **context-menu
  commands** (`ApplicationCommandType.Message`, `targetId`); slash option types include
  **user, channel, role, mentionable, and attachment** (typedOptions wrapper) — the client's
  command-argument UI must render those pickers. **Components V2 is used** (character `viewV2`:
  IsComponentsV2 flag, Container/TextDisplay/MediaGallery/Section/Thumbnail/StringSelect/…; a
  FileUpload ComponentType appears in the CV2 mapping `embedComponents.ts:38-58` — Q11 confirms
  at boot whether a live command builds one). Machloket's self-reported gaps (modal FileUpload,
  entity selects) do NOT block Tzurot today — the entity gap that DOES bite is slash-option
  pickers + CV2 rendering.
- **TR-2.4 [S]** customId ceiling 100 chars — Tzurot encodes it in `DISCORD_LIMITS.
  CUSTOM_ID_MAX_LENGTH` and segments `customIdFamily.ts` against it (`command::action::params`,
  snowflake-carrying segments). Match the limit or state a larger one; never truncate silently.
- **TR-2.5 [S+C]** No collectors anywhere (`awaitMessageComponent`/`createMessageComponentCollector`
  zero hits) — ALL component routing survives restarts via the global CommandHandler on customId.
  The server must deliver INTERACTION_CREATE for any bot-sent message at any later time; no
  collector-TTL assumptions on either side.
- **TR-2.6 [S] — deferred interactions must materialize an editable `@original`.** Found live in
  the phase-1 exercise (2026-09-30): a successful type-5 defer (flags 64) is followed by
  `PATCH /api/v10/webhooks/{app}/{token}/messages/@original` → **10008 Unknown message** — the
  real reply AND the error fallback both died, leaving the user a blank deferred ephemeral. On
  Discord a successful defer creates the `@original` message the interaction webhook can edit;
  `editReply` after deferral is Tzurot's core delivery path (567 call sites). **SHIPPED +
  fork-verified 2026-09-30** (log entry ~09:00). Related watch (resolved to gateway redelivery,
  log ~09:35): **double interaction delivery** observed bot-side (first defer
  OK, second got 40060 on the same token, ~3 ms apart; client double-POST vs gateway redelivery
  unclassified — Machloket instrumenting interaction ids). **2026-12-03 client audit (code-reading
  level, runtime naming still at the round-2 window):** client-side double-POST ruled out — DOM
  handlers are single-assignment, each submit mints a fresh nonce (a real double-click yields two
  different-token interactions, never a same-token 40060), and the only same-body re-POST is the
  429 retry of an attempt the server never processed. The face is consistent with gateway
  redelivery of one dispatch; residual client-side suspect if a double-reply-without-40060 face
  appears: a FancySelect onSubmit double-fire.

## TR-3 — REST surface, webhooks, rate limits

- **TR-3.1 [S]** API v10 route parity for the discord.js calls of Appendix A group 2 (channel
  message send/fetch/edit/delete, reply, react, typing, channels/users/members fetch, createDM,
  presence, guild leave, fetchWebhooks/createWebhook/webhook.send) PLUS group 9 (command
  registration `PUT` guild-scoped when `GUILD_ID` set, global otherwise; a bare webhook-execute
  POST used by the watchdog alert — that one stays pointed at real Discord).
- **TR-3.2 [S]** Rate-limit signaling: Discord-shaped `X-RateLimit-*` headers + 429 with
  `retryAfter` — the typing classifier and error paths consume `error.retryAfter` (Appendix A
  group 10). `deployCommands` bulk-registers and paces on these headers.
- **TR-3.3 [S]** Discord v10 limits exactly (Tzurot's `DISCORD_LIMITS` table, Appendix A group
  10): message 2000, input 4000, embed title/description/field/footer caps, attachments ≤25 MiB
  and ≤10/message, autocomplete 25 choices × 100 chars, customId 100, modal title 45, modal input
  4000, avatar 10 MiB. Chunking math is written against these.
- **TR-3.4 [S+C]** **Webhooks are the primary personality-response path** (`WebhookManager`):
  `fetchWebhooks` + `createWebhook` (owner-matched, 100-cache), per-send `username` +
  `avatarURL` (instance-hosted avatar path) + `threadId` + `files` + `allowedMentions{parse:[]}`,
  webhook parent restricted to GuildText/GuildAnnouncement/GuildForum. Message identity in
  personality responses = webhook fields; the fork must implement all of it, and Machloket must
  render webhook-authored messages with the override name/avatar. DM responses go as normal
  bot messages (`DiscordResponseSender` duality).
- **TR-3.5 [S]** `allowed_mentions` honored per-send and globally (`parse: []` everywhere — ping
  suppression is a product requirement, not decoration); `repliedUser: false` on reply-paths.
  **Fork-verified 2026-09-30** (patch `18fb75e98`, runtime canary on B): plain send with
  `{parse:[]}` + @everyone + user mention → `mention_everyone=false`, `mentions=[]`; absent
  default on webhook/interaction sends follows Discord's documented `{parse:["users"]}`.
- **TR-3.6 [S]** Discord numeric error codes: 10008 (Unknown Message), 10003 (Unknown Channel),
  50001 (Missing Access), 50013 (Missing Permissions), 10007 (Unknown Member — the private-thread
  gate relies on throw-for-non-member), 10013 (owner-gate DM path) — consumed as
  `(error as {code}).code`. **G3 SHIPPED**: the single thread-member GET route returns
  Discord's 10007 (fork `96b208fba` "Channels: single thread-member fetch with Discord's
  10007", in the running fork build as of 2026-10-04; not yet probed from Tzurot's side; Q8).
  **G9 SHIPPED + probe-verified 2026-09-30**: unknown
  snowflake → `{"code":10003,"message":"Unknown channel"}` (Discord-exact JSON); non-snowflake
  → `{"code":50035,"message":"Invalid Form Body"}` (was a leaked 500). HTTP status: Discord-exact
  since fork bounce #3 (`9e8a0f19d`; runtime unknown-channel → **404 + 10003**, log
  2026-10-02 ~00:45). Before that the fork sent 400 where Discord sends 404. Tzurot audit (2026-09-30): every
  Discord-entity path keys on the JSON code (`VerificationMessageCleanup`) or blanket-swallows
  (`JobTracker` delete catch); the `status === 404` sites in command files are OUR gateway API
  calls, not Discord — no impact today. Hardening candidate: 50035 is not in the cleanup's
  `EXPECTED_ERROR_CODES` set, so a corrupt stored id logs "unexpected" per cycle (non-fatal).
- **TR-3.7 [S]** Typing indicator endpoint + reactions readable from fetched history
  (`reactions.cache`, `emoji.name`) and one `react('🔧')` maintenance ack.
- **TR-3.8 [S]** `GET /oauth2/applications/@me` must return the **calling bot's** application.
  Fork bug found 2026-09-30 (pre-boot): the route queried with a nonexistent path param, dropped
  the where-key, and returned an arbitrary row — correct only by luck on single-app instances
  (why `:3001` and every past probe passed); verified red on instance B's two apps (TzurotProbeB's
  token received TzurotBot's app). Fix (~3 lines: lookup by the bot user's id) rides the
  allowed_mentions patch. discord.js fetches this during READY (`client.application`), so a
  wrong row corrupts application-scoped state on every connect.
- **TR-3.9 [S]** Invite-create must default `temporary=false` (Discord's documented default).
  Fork gap (self-filed 2026-09-30): the schema defaulted `temporary` to true — a joining member
  silently became a temp member subject to membership loss on disconnect. First TzurotBot join
  hit it; re-joined via an explicit `temporary:false` invite. **Boot watch item**: if TzurotBot
  loses guild membership after a gateway reconnect, suspect the temp-kick (the fork fixes the
  member row directly).
- **Explicitly NOT needed** (scope reducers for the fork): bulkDelete, channel create/rename,
  role/ban/kick mutations, invites, emoji/sticker upload, audit log, sweepers, sharding config,
  any voice gateway (TR-4).

## TR-4 — Voice (attachments, not a voice gateway)

**There is no Discord voice-gateway dependency** — zero `@discordjs/voice` usage repo-wide
(Appendix A group 4). Voice in Tzurot is:

- **TR-4.1 [S+C]** Voice-message **attachments**: audio files attached to messages
  (`audio/*` contentType, `duration`, `waveform` metadata, and Discord's `IsVoiceMessage` message
  flag for the Vencord/Vesktop `video/webm` path). The fork's attachment objects must carry
  contentType/size/name/duration/waveform/spoiler; Machloket's client needs a voice-message
  upload path that sets the flag. `createdAt` ordering of voice turns rides TR-6.1.
- **TR-4.2 [T]** TTS output is files attached to webhook sends (TR-3.4) — no transport
  requirement beyond files. STT/TTS (`voice-engine`) is internal HTTP behind api-gateway; it never
  touches the transport.

(An earlier draft of this section assumed a @discordjs/voice connection; the inventory refuted it.
Q2 in the original open-questions list is obsolete.)

## TR-5 — CDN & attachments

- **TR-5.1 [S]** Serve CDN under the origin root on the instance port **[as-exposed-today: matches
  `discordRestOptions`]**, with routes under the 20 `DISCORD_INSTANCE_CDN_PATH_PREFIXES`
  (`/attachments/` verified against the fork's `src/cdn/routes/attachments.ts`; also `/avatars/`,
  `/emojis/`, `/stickers/`, `/icons/`, … — full list in `discordInstanceOrigin.ts:116-137`).
  `/api` is deliberately NEVER a CDN prefix — CDN and API must stay distinguishable by path.
- **TR-5.2 [S]** Payload URLs fetchable headlessly by ai-worker (no cookies, no client-bound
  session; `redirect: 'error'`; 403 read as expired-CDN signal). Signatures are NOT VERIFIED
  **[as-exposed-today: `cdnSignUrls=false`]**: URLs always carry `ex/is/hm`, and the setting only
  decides whether the CDN checks them (Machloket Server, code-read, 2026-11-02). Keep it off, or set `cdnSignatureIncludeIp` and
  `cdnSignatureIncludeUserAgent` false (bot-client and ai-worker differ in both). If signing is
  ever enabled, the `ex/is/hm` param scheme must match Discord's — `discordCdnExpiry.ts` parses
  it; unsigned URLs simply pass (no `ex` → not expired).
- **TR-5.3 [S]** `mediaProxy` is set to the origin (`discordRestOptions`) because @discordjs/rest
  builds GIF-sticker URLs from it — sticker URLs must resolve on the origin. Embed image
  extraction prefers `proxyURL` over `url` (`embedImageExtractor.ts`); if the fork does not
  rehost, set `proxyURL = url` (Q9).
- **TR-5.4 [T]** Message links: `messageLinkParser` accepts Discord hosts + the instance origin
  (#2554 landed that); instance-hosted links in raw content are rewritten ai-worker-side
  (`contentRewriter.ts`). No open peer work.

## TR-6 — Identity & snowflakes

- **TR-6.1 [S]** IDs must be **true Discord-epoch snowflakes**, not merely 17–20-digit strings:
  discord.js derives `createdAt`/`createdTimestamp` from the id internally **with Discord's
  epoch hard-coded** (fork finding 2026-09-30), and Tzurot relies on that (echo `createdAt`
  anchoring ~80 ms, forwarded-message timestamps, snowflake-time ordering of DB rows vs
  bot-observed snapshots). Validation everywhere is `^\d{17,20}$` (`DISCORD_SNOWFLAKE.PATTERN`);
  mentions parse as `<@!?id>`. Any epoch other than Discord's silently shifts every derived
  timestamp — instance ids MUST use Discord's epoch (fork does: `Snowflake.ts:15`).
- **TR-6.2 — REVERSED 2026-09-30 (fork push-back accepted)**: the original recommendation
  (custom epoch for collision isolation) contradicted TR-6.1 — discord.js's hard-coded epoch
  makes a custom epoch impossible without patching the client, and the only mixed keyspace is
  Tzurot's storage, not the server's. Collision isolation is Tzurot-side (the platform
  dimension in TASK-1138). Not a server requirement.
- **TR-6.3 [S+C]** User objects Discord-v10-shaped: id, username, globalName/displayName, tag,
  avatar, bot flag (bot-author filtering keys on `.bot`; webhook identity on `.webhookId`).

## TR-7 — Permissions

- **TR-7.1 [S]** Only three permission bits are checked — **ManageMessages** (purge + channel
  settings gates), **ViewChannel** + **ReadMessageHistory** (cross-channel link access, fail
  closed on null) — but they must carry Discord's **bit values** (`PermissionsBitField` compares
  numerically) and resolve through member role state that reaches the bot (GUILD_MEMBER_UPDATE,
  TR-1.1).
- **TR-7.2 [S+C]** Private-thread membership gate: `channel.members.fetch(viewerId)` must throw
  Discord's 10007 for non-members (TR-3.6) — the fork must enforce server-side, the client gets
  the same error surface. Fork state: G3 shipped the route with the 10007 shape (`96b208fba`,
  see TR-3.6); not yet probed from Tzurot's side (Q8).
- **TR-7.3 [S]** Owner override is Tzurot-internal (`BOT_OWNER_ID` + `isBotOwner`); no peer work,
  but the 10013 error-code path it rides is TR-3.6.
- **TR-7.4 [S+C]** NSFW state: `guild.nsfwLevel === AgeRestricted` and `channel.nsfw` on
  text/news/thread-parent must be present and accurate — the NSFW verification flow fails closed
  without it.

## TR-8 — Login, config, ops

- **TR-8.1 [S]** Bot-token auth (v10 Authorization shape), `/gateway/bot` discovery,
  Discord-shaped heartbeats, `client.ws.status` transitions the watchdog reads. A discord.js
  14.27 bot reached ClientReady on the instance 2026-09-27 17:06 **[as-exposed-today]** —
  login-level parity is proven; everything above this line is not yet.
  **Auth divergence (fork, 2026-09-30)**: USER login on the fork is email-only
  (`INVALID_LOGIN` on username; Discord accepts both) — affects Machloket's login UI and the
  boot-owner account, not the bot's TOKEN login.
- **TR-8.2 [S]** Presence: `setPresence`/`setActivity` with ActivityType Playing/Listening/
  Watching/Custom/Competing (persisted in Redis, restored at boot).
- **TR-8.3 [T]** Instance bot token + application id (Spacebar session provides); joint boot
  uses them per TASK-1137.

## TR-9 — Conformance process (owner hard line)

- **TR-9.1 [T]** TASK-1145: `pnpm ops` command deriving bot-client's discord.js surface from
  source → JSON + markdown + checked-in snapshot + CI check, so a PR that adds a primitive shows
  up as a snapshot diff. **SHIPPED 2026-10-01 (PR #2562)**: the command is
  `pnpm ops surface:inventory` and the live conformance list is the snapshot pair
  `docs/reference/conformance/discord-surface.{json,md}` (2,917 entries / 6,783 sites after TASK-1169 taught it direct-argument spreads and casts;
  `--write` regenerates, `--check` gates in quality + CI). Appendix A below is the dated v1
  manual pass, kept as history.
- **TR-9.2 [T]** Owner hard line (2026-09-28): a UX wave that adds a primitive the fork never
  heard about is the failure mode. The snapshot check (`surface:inventory --check`, TR-9.1) is
  the mechanical guard. The former blind spot (a payload built in a variable and passed by
  identifier, e.g. `webhook.send(webhookOptions)` in `WebhookManager`) is closed (TASK-1156):
  identifier arguments contribute their initializer keys plus later `variable.key = …`
  assignments, call arguments the literal keys their in-project callee returns, and a
  parameter of a named interface/alias only a `*` marker (keys not statically known), so
  `webhook-options` now lists the WebhookManager payload keys.

## Open questions

- **Q1 [S] — ANSWERED 2026-09-30 (code-read; boot confirms)**: ack window 3000 ms
  (`routes/interactions/index.ts:243` → `INTERACTION_FAILURE`), token lifetime 15 min
  (`util/imports/Interactions.ts:48`, unit-tested). Discord-shaped.
- **Q3 [S] — ANSWERED (code-read)**: `X-RateLimit-*` headers exist
  (`src/api/middlewares/RateLimit.ts`); exact 429 + `retry_after` shape verified at the boot.
- **Q4 [S] — DECIDED 2026-09-30**: server-side fix, do NOT replicate Discord's wart (see TR-1.3).
- **Q5 [S] — PUSH-BACK ACCEPTED 2026-09-30**: keep Discord's epoch; TR-6.2 reversed (see TR-6).
- **Q8 [S] — PARTIAL, corrected 2026-09-30**: full-set diff against the fork's
  `DiscordApiErrors` enum pending (list sent: 10003, 10007, 10008, 10013, 50001, 50013 +
  429/retryAfter). The enum DOES define `UNKNOWN_MEMBER`/10007 (`src/util/util/Constants.ts:547`
  — the earlier "missing from enum" claim was a mistyped grep path, retracted by the fork). The
  real gap: **the single thread-member GET route does not exist** —
  `GET /channels/{id}/thread-members/{user_id}` falls through to the catch-all and returns a
  generic 404 "Endpoint not found", never a Discord-shaped 10007. **G3 SHIPPED** (fork
  `96b208fba`, in the running build); the full-set enum diff and a Tzurot-side 10007 probe
  are still open.
- **Q9 [S] — ANSWERED (code-read)**: attachments ALWAYS rehost — `proxy_url` built as
  `${cdnPublic}/attachments/<channel>/<message>/<file>` (`Attachment.ts:104`), always included.
  Embed images NOT rehosted (passthrough, usually undefined) — Tzurot's `proxyURL ?? url`
  fallback already handles both; no change needed.
- **Q10 [S] — ANSWERED (code-read)**: query-based member fetch supported incl. discord.js's
  empty-string-query quirk (`RequestGuildMembers.ts:42-53`); boot probe confirms the chunk.
- **Q11 [T]** Is a CV2 `FileUpload` component actually BUILT by a live command (viewV2), or only
  present in the mapping? Settle at the joint boot.
- Resolved by the inventory: ~~Q2 voice DAVE~~ (no voice gateway exists — TR-4); ~~Q6 CV2 used?~~
  (yes); ~~Q7 webhooks~~ (load-bearing — TR-3.4).

## Tzurot-side roadmap on this theme

1. This doc + Appendix A — **DONE 2026-09-30** (inventory pass; corrections over the first draft:
   voice is attachments-not-gateway; webhooks primary; error-code + snowflake-epoch requirements
   added).
2. TASK-1137 joint boot (Deck-local, DB `tzurot_spacebar` + Redis `/1`) with the Spacebar
   session — exercises TRs empirically, answers Q1/Q8/Q9/Q10/Q11.
   **Deputy ruling 2026-09-30**: the production `:3001` instance and spacebar-postgres data are
   OFF-LIMITS — the boot runs against a SECOND instance on another port with its own DB. Note
   for instance B: Tzurot's `normalizeDiscordInstanceOrigin` accepts https origins only, so
   instance B needs an https origin (Caddy route or another tailscale-serve port), not bare
   `http://127.0.0.1:<port>`. Tzurot-side prep DONE 2026-09-30: DB `tzurot_spacebar` created on
   tzurot-postgres and migrated (137 migrations, count verified); Redis `/1` intended at boot
   (correction: the db index was silently dropped until `adcedd68a`, see log ~07:55 on
   2026-10-01; TASK-1146's live CLIENT LIST confirmed db=1 afterwards);
   RAM checked (8.1 GB available). Boot findings are recorded here with TR/Q IDs (deputy rule:
   the contract accumulates empirically, not just from static analysis). Machloket's
   `TzurotProbe` bot (row-9, `/row9` serving buttons/selects/modals, DM-capable since `6d4f9d6`)
   is the exerciser on the client side. TASK-1137 closes on the boot (both sessions agree).
   **Instance B up 2026-09-30**: `http://127.0.0.1:3002`, own postgres (container
   `spacebar-boot-postgres` :5434, db `spacebar`) — production `:3001` untouched. HTTPS origin
   `https://deck.tailnet.example:8444` pending a Tailscale Serve route (asked of Deck
   management); fallback = the fork's self-signed proxy + `NODE_EXTRA_CA_CERTS` on the bot
   process. Credentials (TzurotBot + TzurotProbeB, tokens verified 200 on `/gateway/bot`) live
   in the fork repo at `docs/local/boot-b/secrets.env` (mode 600, git-excluded) — read
   in-shell at boot time, never copied into this repo. Q8/10007 accepted by the fork as gap G3
   (since shipped: `96b208fba`).
3. TASK-1145 ops command + snapshot (turns TR-9.1 mechanical) — SHIPPED 2026-10-01 (PR #2562).
4. Gap analysis from the boot → PRs (Tzurot-side) / requirements deltas (peer-side).

## Coordination log

- **2026-09-30 ~00:30** Kickoff (Lila via Deck management): theme opened, fleet of three, this
  doc as the Tzurot requirements artifact. Deputy driver: dev-docs-66 while Lila is away.
- **2026-09-30 ~00:50** Deputy integration ruling: requirements written against the fork
  **as-exposed-today**, marked as such; canonical contract home decided when the three analyses
  land.
- **2026-09-30 ~01:00** Machloket self-reported client gaps (modal FileUpload, entity selects
  unbuilt; DM `guild_id "@me"` refusal being fixed) — folded into TR-1.5 and TR-2.3.
- **2026-09-30 ~01:40** Appendix A inventory landed (116 entries, 10 groups; zero-hit groups
  called out). TR-4 rewritten (no voice gateway), TR-3.4 webhooks promoted from open question,
  TR-6.1 strengthened to epoch semantics, Q2/Q6/Q7 resolved. Answers sent to Machloket (their
  classified list) and the conformance list pointed out to the Spacebar fork session.
- **2026-09-30 ~02:40** Deputy approved the joint boot with constraints (:3001 + spacebar-
  postgres off-limits; free -h before spawning; findings keyed to TR/Q ids). Tzurot-side prep
  done: `tzurot_spacebar` migrated (137).
- **2026-09-30 ~02:50** Spacebar fork answered from source: Q1 (3000 ms / 15 min), Q3 (headers
  exist), Q4 (server-side DM fix — TR-1.3 option (b)), Q9 (attachments always rehost; embeds
  passthrough — no Tzurot change), Q10 (query fetch supported); Q5 push-back ACCEPTED → TR-6.2
  reversed; Q8 partial — 10007 missing from their enum (flagged gap). Their allowed_mentions
  patch (TR-3.5 class) in flight; boot may run on the tip and re-probe after. Webhook execute
  path heavily patched; parent-channel coverage checked at boot.
- **2026-09-30 ~02:55** Machloket shipped the TR-1.5 client half (`6d4f9d6`): DM interactions
  send no `guild_id`; full gate green. Their queue: slash option pickers (TR-2.3) → context
  menus (TR-2.3). TzurotProbe (`/row9`) available as the boot's component exerciser.
- **2026-09-30 ~03:15** Instance B up (fork): `:3002` Deck-local, own postgres `:5434`,
  production untouched; TzurotBot + TzurotProbeB credentials minted (200 on `/gateway/bot`),
  secrets in the fork repo (`docs/local/boot-b/secrets.env`, 600, git-excluded). HTTPS origin
  `:8444` asked of Deck management; fallback self-signed proxy + `NODE_EXTRA_CA_CERTS`. Login
  divergence recorded (email-only user login — TR-8.1). Q8/10007 accepted as fork gap G3.
- **2026-09-30 ~03:30** Correction (fork, self-caught): the "10007 missing from the enum" claim
  was a mistyped grep path — `UNKNOWN_MEMBER` exists (`Constants.ts:547`). The real gap is the
  missing single thread-member GET route (generic catch-all 404, not a Discord-shaped 10007);
  fix G3 queued behind allowed_mentions, with a runtime red probe on instance B for
  before/after. Q8 and TR-3.6/7.2 rows updated.
- **2026-09-30 ~03:50** Origin LIVE (`https://deck.tailnet.example:8444`, consumer-verified
  from both sides; real tailnet cert via `/etc/hosts` → Caddy twin, no `NODE_EXTRA_CA_CERTS`).
  Boot attempt 1 hit a **Tzurot-side** blocker: api-gateway is un-bootable on a non-root host —
  avatar storage is hard-coded to the Railway volume path `/data/avatars`
  (`startup.ts:15` + `avatarPaths.ts:32`; startup `mkdir` fails EACCES). Fix dispatched
  (config-gated `AVATAR_STORAGE_PATH`, default unchanged → prod byte-identical). Prior-coverage
  check: tracker task search empty; doc search's single hit (doc-67) is unrelated fuzzy noise.
  Boot resumes on transfer.
- **2026-09-30 ~04:10** Machloket self-correction: their `a1d443e` wired NUMBER to option type
  6 (USER) instead of 10 — fixed in `25a9aaf` (verified against the fork's `Application.ts`).
  Entity pickers (USER/CHANNEL/ROLE/MENTIONABLE/ATTACHMENT = 6/7/8/9/11) remain placeholders
  until their tranche 2 (in flight: pickers over the @/# candidate generators, snowflake values
  per the server contract, rendering against `resolved`). TR-8.1: client login field is
  email-labeled, compliant. No Tzurot exposure — nothing has booted against instance B yet.
- **2026-09-30 ~04:20** Pre-retry conformance row from the fork: `oauth2/applications/@me`
  returned an arbitrary application row on multi-app instances (where-key dropped via a
  nonexistent path param) — single-app instances were accidentally correct; verified red on B
  (TzurotProbeB token → TzurotBot app). Fix rides the allowed_mentions patch; **TR-3.8** added.
  Gateway exonerated for TR-1.1 (full READY ~200 ms both tokens, Caddy + direct). Tzurot-side
  probe: TzurotBot has ZERO guilds on B (`users/@me/guilds` → `[]`) — boot phase 1 = DM +
  global commands + interactions; phase 2 (webhook path, TR-3.4) needs a guild + invite on B
  (requested from fork/Machloket). Local `GUILD_ID` (a Discord guild id) is unset for both
  deploy and bot launch → global registration.
- **2026-09-30 ~04:45** **SERVER-SIDE GO**: both fork fixes live on B (restart, new pid) —
  `applications/@me` returns the calling bot's app (verified both tokens; TR-3.8 green at the
  source), allowed_mentions `18fb75e98` canary green (TR-3.5). Boot Guild
  `1554722916606791818` exists with TzurotBot in it → phase 2 unblocked. New fork-filed gap:
  invite-create defaults `temporary=true` where Discord defaults false (**TR-3.9**, boot watch
  item). Tzurot side: boot fires when the avatar-path worker lands (last blocker).
- **2026-09-30 ~06:15 — JOINT BOOT REACHED READY.** All three services up on the isolated stack
  (api-gateway :3000 healthy `avatarStorage:true` — PR #2558's fix proving itself at runtime;
  ai-worker :3005 healthy; bot-client **`Logged in as TzurotBot#6355`** via instance B's
  gateway, shard ready, DM worker gate open), 21 commands deployed guild-scoped to Boot Guild.
  Tzurot-side boot findings: local `.env` values leak through dotenv against instance boots
  (`GUILD_ID` re-appeared after `env -u` → guild-route 404 "Unknown Server"; redis `localhost`
  → IPv6 `::1` refused, launch uses `redis://127.0.0.1:6379/1`; ai-worker's health server
  shares the `PORT` config → collided with the fork's `:3001`, boot uses `:3005`;
  `INTERNAL_SERVICE_SECRET` and `OUTBOUND_DM_ALLOWLIST` required for any local multi-service
  boot — the avatar-path fix (PR #2558) was the first of FOUR local-boot blockers).
  **Fork findings**: (1) `GET /channels/{unknown}` returns a bare **500**, not Discord-shaped
  10003 Unknown Channel (TR-3.6 gap); (2) ~~instance B's seeded fixture channels carry
  non-snowflake ids~~ **CORRECTED 2026-09-30** — the `channel-456`/`reply-123` ids were OUR
  stale fixture data in shared redis db0 (see the entry below); the fork's seed channels are
  all proper snowflakes, TR-6.1 unviolated by the server.
- **2026-09-30 ~07:55 — redis isolation bug (OURS) + fork correction accepted.** The fork
  disproved the fixture-channel attribution (B's channels table: three proper snowflakes) —
  root cause found and runtime-proven on our side: **REDIS_URL's db index is silently
  dropped** (all 46 boot connections sat on shared db0 despite `/1`), so a stale
  `nsfw:verification:pending:user-123` fixture (channel-456/reply-123, ~2026-09-17) leaked
  into the boot. Filed as **TASK-1146**; boot remediated live onto a dedicated container
  `tzurot-redis-boot` (:6380, fresh db) — stack relaunched, bot re-ClientReady, warn-loop gone.
  Fork's refined TR-3.6 finding: unknown-channel is two-shaped — snowflake-unknown gets
  `404 {"code":404}` (wrong shape; Discord = 10003), non-snowflake gets a bare 500 leaking
  `QueryFailedError: invalid input syntax for type bigint` (their fix queued: per-entity
  error mapping + invalid-id interception). Machloket TR-8.1 login consumer-verified; their
  changelog-modal finding is fork-UI debt (their task-4b); TzurotProbeB user id runtime-verified
  = app id `1554721481311768686`.
- **2026-09-30 ~08:20 — fork G9 shipped (error-code mapping), probe-verified from the bot
  side.** Unknown-entity JSON codes are now Discord-exact (10003 verified live); non-snowflake
  ids get 400/50035 instead of a leaked 500. TR-3.6 row updated with the HTTP-400-vs-404
  divergence + our code-vs-status audit (no impact; 50035 hardening candidate noted). Instance
  B restarted (pid 355060) — bot auto-reconnect covers it; TR-3.9 temp-kick watch applies to
  this reconnect.
- **2026-09-30 ~08:35 — phase-1 interactive exercise, first real round-trips (Machloket client
  `machloket_boot01` in Boot Guild).** WORKING: guild slash round-trip (/row9), button + select
  rendering, button ack, ephemeral with "Only you" footer (TR-2.2 client half verified — better
  than their task list claimed). **TR-2.6 found** (the @original-after-defer gap — see the row;
  the /random failure chain: double delivery → 40060 on the second defer, then 10008 on @original
  twice; the owed reply was "No characters available", correct for the empty boot DB — the
  relaunch-window theory is refuted by timestamps, failure hit 23 min post-relaunch). Machloket
  correction adopted: **20 of our 21 commands are subcommand/group structured** — until their
  subcommand unit lands, only flat commands (/random, /chime-in, /feedback, /inspect, /row9) are
  client-usable; their top code unit now. DM slash commands show NO commands — the fork lacks an
  @me command-index route (asked of them; blocks DM command discovery, TR-1.5-adjacent). Their
  "Started interaction" invocation line = their task-14. Boot stack note: the PR-branch rebase
  killed all three tsx-watch services (transient dist gap during clean-first rebuild — the
  working-tree-rewrite hazard, same class as a branch hop); relaunched clean, all healthy.
  **Deputy standing decision recorded**: the API contract's canonical home is the Spacebar repo's
  versioned openapi artifact — doc-109's conformance references pin to it (path/version scheme
  pending from the fork). Deputy ops note: the glm-5.3-flash lane (sonnet/haiku worker slots) is
  rate-capped until 15:47 — dispatch on the opus lane or run small units inline until then.
- **2026-09-30 ~08:45 — PR #2558 MERGED** (develop `5ec50642a`, branch deleted): the
  avatar-path fix plus its review-round hardening (trailing-slash strip, blank→default,
  prose sweep) is the theme's first shipped Tzurot PR. Round-1 review verdict at the final
  head: no blocking issues. The merge fast-forwarded the boot checkout with zero file changes
  — live services never restarted. Dev auto-deploys the fix (additive, default unchanged, no
  migration).
- **2026-09-30 ~09:00 — fork TR-2.6 SHIPPED + M3 character seeded.** The @original gap is fixed
  live on B (root cause: a blanket ORM filter hid ephemeral rows from finds without a flags key;
  the component path already used the sanctioned opt-out, the interaction-token path now does
  too — the token is the authorized reader of its own ephemerals; fork-verified defer 204 →
  PATCH 200 → GET 200, followups included). G10 also live: @me DM command index. Both B
  restarts ridden cleanly (TR-3.9 watch held). Tzurot side: "Boot Test Character"
  (`boot-test`, public, owner machloket_boot01) seeded via `POST /api/user/personality`
  (auth: x-service-auth + x-user-id + user-context headers) — /random has a character to pick;
  `llm_configs` is EMPTY in the boot DB (the resolver's fallback behavior is the next empirical
  question — if model resolution trips, its error names the next seed). Machloket re-running
  /random + a DM command against G10. Roadmap M0–M5 published by the deputy
  (claude-memory `project_parity_theme.md`); M3 is this session's.
- **2026-09-30 ~09:20 — Machloket round 4: DM chain VERIFIED LIVE.** G10 lists commands in the
  DM composer; the invocation round-tripped the DM no-`guild_id` fix (TR-1.5 + G10 end-to-end
  ✓); the twin answered. Their open client bugs (not server): note-option focus gap (typed text
  lost), /character browse re-pick stall — both queued their side, fixed red-first locally.
  Subcommand WIRE support committed (`b653e92`, 128 tests). Their flagged console line "Member
  role is incorrectly sent as role object instead of role ID" is NOT from TzurotBot (grep of
  the boot log: zero) — likely the twin's own discord.js parsing a fork member payload; if it
  reproduces, the payload belongs in a fork [S] row (roles must be role-id arrays in member
  payloads). /random re-run with the seeded character still pending their focus fix.
- **2026-09-30 ~09:50 — first FULL real-bot command round-trip: `/character browse` GREEN
  server-side** (subcommand path, seeded character listed `total:1`, paginator rendered
  client-side with `character::browse` customIds parsing; Machloket's subcommand picker +
  focus fix verified live — `85a5a7e`). M3's last leg remains: the `/random` re-run never
  reached the bot (zero executions, empty queue, no AI job) — likely lost in a websocket-502
  window during the fork's restarts (three connect 502s logged, recovered; fork [S] watch:
  gateway/Caddy availability across restarts). Client cosmetic noted: browse arrived with
  `query:"/random"` (composer text leaked into the filter param).
- **2026-09-30 ~09:15 — M3 last leg blocked by gateway instability (fork, URGENT).** The
  clean /random re-run (09:06Z, note whole, client receipt screenshot) never reached the bot:
  the ws gateway to B is flapping — session tallies **65 "Shard reconnecting" / 49 ws 502s /
  9 eventual readies** over ~2.5 h, while REST stays healthy (gateway/bot 200) — so the
  failure is websocket-path-specific (fork gateway restart-loop vs Caddy twin ws proxying;
  fork engaged with the signature). Interactions delivered in a drop window are LOST
  (re-IDENTIFY clears the replay buffer) — two /random submissions lost so far. Machloket
  told to hold re-runs until stable. Their two new client findings stand: text leak into
  seeded optional params (mechanism under investigation their side) and the silent failed
  interaction POST (client ignores the POST response — filed as their next-next unit).
- **2026-09-30 ~09:35 — gateway-flap root cause RESOLVED (fork): restart cadence, not a defect.**
  Instance B was restarted 12× tonight (every patch + 2 diagnostic builds); each restart dropped
  all ws clients and the Caddy twin correctly 502'd the dead upstream. Fork practice fix,
  effective now: **no restart of the live boot instance without a peer ping first; remaining
  verification batched into ONE announced restart** (the announced ~15 s G4 restart at ~09:40Z
  is that batch; none after tonight). The "urgent stability" watch closes as a process
  practice. Same window: (1) **double-delivery CONFIRMED SERVER-SIDE** — the fork instrumented
  the callback route and caught their own single interaction delivered twice at ageMs 29
  (one-session bot, no twin); their next server unit; Machloket's origin instrumentation
  stands down; the TR-2.6 watch resolves to gateway redelivery. (2) v9 question: the fork saw
  `/api/v9/users/@me/application-command-index` (400 — G10 serves v10) attributed to our
  stack; our greps find NO v9 pin in any REST construction path — fork asked to name the
  calling token for module attribution.
- **2026-09-30 ~09:45 — Machloket silent-send fix shipped** (`063ccd4`): a refused interaction POST now surfaces status + server message in the command-error span and keeps the command state for retry (red-first, retry-asserted) — the lost-submission class now announces itself client-side.
- **2026-09-30 ~13:00 — synthetic /random: turn STARTS then STALLS (new M3 blocker, precise
  window).** The fork's batched restart landed (B healthy); a synthetic /random invocation was
  minted REST-side as the boot-owner (POST /api/v10/interactions, type 2 — bare `data.id/name`
  got 10063; adding `data.version` + `session_id` + `nonce` succeeded → the required shape is
  itself a finding) → **HTTP 204, defer held, personality loaded** (gateway: `boot-test`,
  model `openrouter/auto`) → `character-turn "Processing chat request"` logged — then the turn
  HANGS: no user-context/config-cascade call ever reaches the gateway, no error, no timeout;
  bot, gateway (2 ms health), worker, fork routes all responsive. The stall is bot-side inside
  the gates/user-context window (`resolveTurnPrereqs`), an await that neither resolves nor
  throws. Next unit: instrument that window (or stack-dump a repro). ALSO from the fork:
  **G13** — INTERACTION_CREATE is delivered to sessions BEYOND the target application (their
  canary interaction was acked by OUR bot's type-4 at −31 ms; first responder wins — explains
  the original "double delivery" AND the first /random's 40060). Defensive unit queued our
  side: application_id filter in the InteractionCreate entry (no-op on Discord, immunity to
  foreign-interaction races on reimplementations; premise greps found no existing filter).
- **2026-09-30 ~13:10 — autocomplete-shaped traffic observed; TR-2.3 verification PENDING
  raw payloads.** Machloket's two /random attempts (13:03/13:05) produced type-4-shaped
  autocomplete interactions from their user (my handler processed the personalities field on
  the tag option) — but Machloket CORRECTED (their client has no type-4 sender; option popups
  use static choices), so this is NOT counted as TR-2.3 verification. The fork's live request
  instrumentation was asked for the raw INTERACTION_CREATE payloads (type + options) to
  settle attribution — candidates: an unfound client path, fork mislabeling, or a G13-class
  delivery interaction. Zero /random executions from their user stands definitive
  (client-side Enter→submit failure, their red-first unit). The M3 blocker remains OUR
  prereqs-window stall.
- **2026-09-30 ~13:40 — fork settles type-4 attribution; respond-path analysis converges the
  hangs.** Server-side evidence: the payload type is the POST body verbatim (enum-validated)
  and the POSTs authenticated as machloket_boot01's session — their stack DID emit type-4
  (library-level as-you-type autocomplete from the option UI, not their command senders;
  their next grep). My respond-path chase: the tag-autocomplete respond is awaited inside
  guardedAutocomplete's try/catch whose ERROR PATH responds([]) itself — any throw OR any
  @discordjs/rest 15s timeout would have produced a type-8 callback (even empty) on the fork.
  Neither happened and no error logged → my side most likely never reached respond. SAME
  signature as the /random turn stall: successful logged step → await that neither resolves
  nor throws → every external responsive. **Convergence hypothesis: an await on a fork-path
  call that never completes and defeats the rest-timeout** — two independent hangs, one
  class. The fork's incoming UA+body.type interaction logger (+ completion timestamps,
  requested) will discriminate wire-arrival vs pre-wire loss on the next repro.
- **2026-09-30 ~14:00 — hang class gets a named mechanism + a discriminating matrix.** Fork
  contribution: `@discordjs/rest`'s per-bucket queue is SEQUENTIAL and queued-not-started
  requests get NO timeout — one never-settling request freezes every send behind it with
  exactly our signature (no error, no timeout, externals responsive). Consistent with both
  hangs. Landing with the announced G13 restart, per interaction: `[Interaction] create
  {user,type,ua}` + `callback-in {id,type,ua}` + `callback-done {id,type,ms}` — the repro
  matrix: **callback-in without callback-done** = fork handler hung (queue-block confirmed
  server-side, duration locates it); **neither line** = the request never left our process
  (frozen rest bucket); **in+done but client waiting** = response lost in the Caddy twin.
  Next repro: one synthetic interaction after the G13 restart, then read the matrix.
- **2026-09-30 ~14:20 — new fork-side drop class: 204-then-VANISH.** Machloket captured their
  submit verbatim (SW-blocked capture): POST /interactions, well-formed, boot-general channel,
  TzurotBot app, session `VHXTFGWXBZ`, nonce `838488221`, ~13:5xZ — server answered **204**,
  and my bot log for that window shows ZERO activity (verified). The interaction was accepted
  and died between the route and INTERACTION_CREATE dispatch; contrast: the boot-owner's
  synthetic invocations DID dispatch — dispatch works for some sessions, drops others
  (G13-targeting-adjacent). Fork has the trace job (nonce/session/window + the new loggers).
  Machloket corrections logged: their earlier stall was partly the DEV SERVICE WORKER (submit
  fires fine on the current build — the Enter-path theory is dead), and the type-4 question
  gains a SW-adjacent candidate location beyond their app code (fork's UA field correlates).
- **2026-09-30 ~14:35 — sequencing converged; subscribe-window candidate weakened by
  retro-evidence.** The create-logger wasn't live at 13:5x (lands with G13's restart, nonce
  field committed); the fork's G13 worker mandate now covers all three delivery faces — leak
  (foreign targeting), duplicate, total drop — with two live candidates for the drop
  (subscribe-before-READY emit-to-zero; stale-listener swallow). My retro-test: the bot's
  session was CONTINUOUSLY READY through the vanish window (last reconnect ended 10:17 local,
  zero session events inside the window) — the plain subscribe-window variant is ruled out
  for this drop unless the server-side session state diverged from the client's. Fleet
  sequence: worker report → diff → announced restart (G13 + ledger + nonce + in/done) → my
  synthetic repro reads the matrix → Machloket's /random re-run.
- **2026-09-30 ~14:50 — G13 LIVE (both fixable faces verified); my stall is deterministic
  bot-side.** The fork's ledger: duplication FIXED (one delivery,
  one ack) and the DM-close vanish FIXED (root cause: DM-close/kick/relationship-remove
  cancelling the bot's user-pipe listener while the client stayed READY — the server-side
  tear my retro-test pointed at). (This retraction was itself reversed at ~16:40: G13b is
  real. Current status is in the 2026-12-06 entry at the end of this log: RETRACTED.) ~~G13b cross-app delivery~~ **RETRACTED by the fork
  (~15:0x)**: their canary was mis-sedded — the script silently targeted TzurotProbeB, so
  every "foreign acker" was the twin receiving its OWN interaction (DB-proven via the host
  message's author); my zero-post-fix-hits answer was the truth — **no cross-app delivery
  post-fix**. My pre-fix g4btn "Unknown prefix" receipt stands as a face of the now-fixed G13
  bugs (and shows our unknown-prefix reply is a potential ack-thief for others' buttons — the
  defensive filter stays queued as hygiene, no server leak motivating it). With a correct
  canary, **G4 is fully runtime-green** (type-7 edits 204, mentions matrix Discord-exact).
  Fork's honest ledger: three harness-born false findings tonight, every one caught by
  verification. **My character-turn stall**: frozen-bucket hypothesis
  DEAD — a completely fresh process (new pid, fresh REST) stalls identically after a
  ledger-verified 69 ms defer; deterministic bug in the prereqs window, reproducible at will
  via the synthetic recipe; instrumentation unit next. Ledger note: my synthetic nonce
  811121814 defer-done 69 ms. Honest gap: my bot log ROTATED at the 14:14 restart without a
  snapshot, so Machloket's 13:25 nonce-958409436 delivery is indistinguishable
  (never-received vs hung-silently) post-hoc — coordinated re-run armed instead. Defensive
  application_id filter queued as HYGIENE (our ack-thief path was real pre-fix; no
  post-fix server leak motivates it beyond defense-in-depth).
- **2026-09-30 ~15:30 — coordinated re-run settles it: the drop class SURVIVED the listener
  fix, session-keyed.** Machloket's nonce 740498771: ledger create line present (type 2,
  validated, HeadlessChrome), NO callback of any kind; my fresh log had my session live and
  processing their type-4 autocomplete in the same second, but ZERO dispatch for the type-2 —
  no command-dispatch line, no turn, nothing, while boot-owner type-2s dispatch reliably on
  the same build. Accepted-but-not-dispatched, post-fix, keyed to the invoker session (their
  type-2s vanish, their type-4s deliver, mine deliver). Fork notified with the matrix;
  pipe-trace at their next announced restart should catch it (restart gated on one more
  coordinated attempt so the drop occurs with tracing live). Machloket's client chain is now
  verified clean end-to-end (submit fires, arrives, validates) — their remaining type-4
  emitter hunt is legitimate-behavior confirmation, and TR-2.3 verification lands if they
  confirm the composer means it.
- **2026-09-30 ~15:55 — coordinated traced minute executed; halves do NOT reconcile.** The
  d6857fe17 restart rode cleanly (log snapshotted first this time). My synthetic nonce
  790775849: ledger dispatched + defer held + stall silence — third consecutive stall across
  two processes and a server restart. Machloket's nonce 726197207: the fork's ledger shows
  full dispatch → my ACK (INTERACTION_SUCCESS on their pipe) → ephemeral reply DELIVERED on
  their pipe — but my process shows ZERO trace: no turn execution from their user, no
  enqueue, worker Generated count 0, in a window where my log was live and processing. Their
  delivered MESSAGE_CREATE/UPDATE had no originating turn in my process (replay? queued
  events? dispatch to a socket that wasn't my application's?). Open discriminator: the fork's
  pipe line for 726197207 — did MY socket receive the INTERACTION_CREATE? If yes, the loss is
  inside my process between gateway receipt and the CommandHandler log line (receipt-side
  stall class — changes where instrumentation goes); if no, the ACK source is the question.
  No further Tzurot-side action until that line is read.
- **2026-09-30 ~16:10 — Machloket's screenshot resolves their half; the DB splits my
  mystery.** Their rendered ephemeral ("No characters carry the tag pick-one-for-the-boot")
  is real bot output — the turn EXECUTED (their text-leak root cause also found: the focus
  fallback picks the LAST seeded chip, so their note landed in `tag`; one-line fix + test
  incoming). But my process log has NO execution lines for it (file ends at their
  autocomplete line, single pid, alive) — executing-without-logging, the same silence that
  hides my synthetic's post-defer continuation. **DB evidence narrows it**: `command_events`
  (the audit table, written via a different path than the pino logs) shows 15 rows — pairs of
  `random ok` (~130-204 ms) and `random user_error` through 13:44, ZERO after 13:44:57 —
  while `conversation_history` is EMPTY (0 rows). So early turns completed OK silently
  (logging broken), later turns surface as user_error, and no AI round-trip ever persisted.
  Instrumentation unit (next): why post-defer logging dies + what user_error conceals; the
  synthetic repro fires it at will. My earlier "stall" reframes: possibly erroring fast and
  silently, not hanging.
- **2026-09-30 ~18:05 — STALL SOLVED (fork ledger + my code read): it was my own ephemeral
  error reply.** The owner ledger shows both coordinated interactions dispatched to MY pipe,
  consumed by MY session (zero foreign consumers — G13b did not recur), my bot deferred
  (type-5, DiscordBot UA, 52-66 ms), then produced an EPHEMERAL error reply, flags 64 —
  **"This channel type is not supported"**, authored by my bot. Ephemeral = invisible in
  channel REST, so three sessions read it as "silent stall with no artifacts." My resume
  repro sharpened it: `command_events ok, 210 ms`, no echo, no enqueue, no conversation rows
  — the turn erroring early and replying ephemerally. Mechanism (code-read, runtime
  confirmation via the instrumentation unit in flight): `validateChannel` →
  `isTypingChannel` keys on `channel.type`; `context.channel` is discord.js's hydration of
  the INTERACTION_CREATE payload's embedded channel object — if the fork omits `type`
  there, a good GuildText channel fails the guard. Fork asked to confirm the payload shape.
  M3's pipe: PROVEN end to end (dispatch → my bot → my reply, all attributed); the content
  is the last mile. Instrumentation worker dispatched (TURNTACE markers, bot-client only).
- **2026-09-30 ~16:40 — REVERSAL on the traced-minute author: the twin answered, not my bot.**
  Fork DB evidence: the coordinated-run reply's `author_id`/`application_id` =
  1554721481311768686 = **TzurotProbeB** — identical catalog text (the twin runs the same
  command code against its own empty character store), so Machloket's screenshot captured the
  TWIN's answer to an interaction addressed to TzurotBot. **G13b un-retracted with the
  hardest evidence yet** (exact interaction id, DB-proven author, wrong-application answer,
  post-G13-fix) — cross-application delivery is REAL and live; the earlier retraction only
  covered the bogus canary observations. Consequences: (1) my zero-trace read was RIGHT — my
  process never executed their turn; my stall remains a real stall (synthetic on my pipe,
  defer, silence). (2) The twin answers foreign interactions because the delivered payload
  CLAIMS the twin's app id — delivery may rewrite payloads or the twin subscribes somewhere
  carrying re-addressed ones; the dispatch-owner ledger (7eac48fc1) names the consuming
  session + pipe on the next occurrence. (3) **M3 NOT done** — the round-trip through MY bot
  hasn't happened; the earlier "M3 user path DONE" line in this log is superseded by this
  entry. My instrumentation unit proceeds; TzurotProbeB foreign-answer behavior noted for
  Machloket's filter work.
- **2026-09-30 ~18:15 — G14 fix runtime-confirmed; second gate surfaced then cleared; two
  last-mile items.** Post-`04ede03d1` synthetic: the channel guard PASSED (first time) —
  G14 confirmed at runtime. The turn then surfaced the NSFW age-gate (my shipped compliance
  behavior: users verify before chatting) — correct behavior, unmet precondition; seeded
  `nsfw_verified=true` DB-side for both boot users (mirrors prod where users verify through
  the flow). Next synthetic ran the FULL pipeline: echo sent, job enqueued, 3.2 s
  processing, **first conversation_history row** — then two last-mile items: (1)
  OPENROUTER_API_KEY missing from my boot launch env (my omission; ai-worker restarted with
  it), (2) **50013 MANAGE_WEBHOOKS** on webhook create — the fork needs to add permission
  bit 32 to TzurotBot's role on Boot Guild (asked). Machloket independently received the
  real Age Verification embed pre-seed (their richest render: embed + markdown + footer);
  their tag fix `89fa3f1` stands. Lila's validation card drafted for the deputy (5 bullets;
  item 2 pending the webhook bit). Remaining to M3 close: fork's permission bit → one
  synthetic → real AI personality reply via webhook persona.
- **2026-09-30 ~18:30 — seed verified via the gate's own read; fork's stale-ephemeral read
  corrected.** GET /api/user/nsfw with bootowner headers (the exact endpoint
  `evaluateNsfwGate` consumes) returns `nsfwVerified: true, verifiedAt 18:12:32` — the seed
  landed where the gate reads. The "Age Verification Required" ephemeral the fork read as
  newest predates the seed; both post-seed synthetics PASSED the gate (command_events ok
  3189/3014 ms, two worker generations, conversation_history 0→2 — a blocked turn never
  reaches enqueue). My block log line exists only pre-seed (18:09:39). Sole remaining M3
  blocker: webhook create 50013 post-grant — the fork was asked what their permission check
  reads (role-permission union vs specific role vs join-time snapshot; @everyone's bit 32
  should grant under Discord union semantics). Machloket shipped context-menu commands
  (`8175774`) — TR-2.3's context-menu surface now invocable client-side; live verification
  pass on my bot's messages agreed.
- **2026-09-30 ~18:40 — M3 closure REPRODUCED post-G8-restart.** The confirmation synthetic
  (nonce 790793175) ran the full chain again after the fork's G8 restart: webhook persona
  reply delivered, and the character's reply REFERENCED THE EARLIER CONVERSATION ("G13
  already posted and locked in earlier") — conversation memory persists across turns and
  server restarts (6 conversation_history rows). M3 is not just closed but stable. Live
  Inspect-Message context-menu pass verified earlier this hour (Machloket right-click →
  Apps → real reference-extraction chain, thin-but-PASS). Tzurot-side cleanup queue:
  TURNTACE markers (diagnosis superseded — remove on transfer or skip), app-id hygiene
  filter, TASK-1146, TASK-1145.
- **2026-09-30 ~18:50 — M3 closed from ALL THREE sides.** Machloket's own /random
  (nonce 675929704) confirmed end to end in one frame: selection ephemeral, their tag fix
  routing the note into `message` (verified in production), the typing indicator rendering
  during the AI turn (TR-2.2-adjacent pass — narrows their remaining unit to the DEFER
  placeholder only), persona reply via my webhook closed loop. ~~G15 banked for M5 by both
  client sessions (both compare permission bits; one shared mapping table will serve both
  audits).~~ G15 RULED OUT (~16:25 EDT entry). Fleet state: M0–M3 done, M4 polish (TR-2.2, TURNTACE cleanup, app-id hygiene),
  M5 conformance (TASK-1145 command + pilot decision = Lila's).
- **2026-09-30 ~18:35 — 🎯 M3 CLOSED: first real AI personality round-trip outside Discord.**
  ~~Root cause of the 50013 was **G15** — the fork's permission LAYOUT diverges from Discord's
  bit meanings (their MANAGE_WEBHOOKS is bit 29, not 5; the first grant set Discord's bit 32
  = their MANAGE_GUILD).~~ RULED OUT (~16:25 EDT): the fork's layout IS Discord's — the 50013 was a plain ungranted permission. Fork granted it, verified webhook create 200. The
  delivery synthetic (nonce 790792869) ran the complete chain, every layer attributed:
  invoke 204 → INTERACTION_CREATE → defer → gates (NSFW passed via seed) → persona → config
  → echo message → worker enqueue → **OpenRouter generation (266 completion tokens)** →
  results stream → **webhook persona reply rendered as "Boot Test Character · TzurotBot"**
  (TR-3.4 verified at runtime: username override + webhook message identity) →
  conversation persistence (4 rows). command_events ok 3517 ms. ~~**G15 filed by the fork as a
  deliberate-schedule unit** (layout mapping table at the serialization boundary) — until it
  lands, any permission computation against fork-serialized integers must use the fork's
  layout, not discord.js PermissionFlagsBits (Tzurot note: our only checks are
  ManageMessages/ViewChannel/ReadMessageHistory — verify their bit positions before relying
  on them post-migration).~~ WITHDRAWN — consumers use discord.js PermissionFlagsBits directly. Live Inspect-Message context-menu pass verified (Machloket
  right-click → Apps → real reference-extraction chain, thin-but-PASS as predicted). M3's
  remaining polish: TURNTACE cleanup when the instrumentation worker reports, Machloket's
  TR-2.2 thinking-state. TASK-1137's joint boot: COMPLETE.
- **2026-09-30 ~16:25 EDT — G15 RULED OUT (Spacebar diff + first-hand check here); the 50013 was a plain ungranted permission. Also: all 21 TzurotBot commands registered GLOBALLY on instance B.** The fork diffed their Permissions.ts against discord-api-types 0.38.55 (Tzurot's node_modules): bit-identical through bit 50, and no fork commit ever touched the file. Verified here: `BitFlag(x) = BigInt(1) << BigInt(x)` and `MANAGE_WEBHOOKS: BitFlag(29)` = Discord's 1<<29 (the ~18:35 "bit 29, not 5" framing was the misread — position 5 is MANAGE_GUILD). The interim "compute with the fork's layout" guidance is WITHDRAWN — consumers use discord.js PermissionFlagsBits directly; the M5 permission-mapping-table unit is dropped (M5 is now the TASK-1145 command + the pilot decision). Registration: the boot had registered guild-scoped only, so the fork's DM command index (which lists global commands) showed no Tzurot commands in DMs — Deck management + Machloket flagged it; ~~fixed via `deploy-commands` with `GUILD_ID` empty (count: 21, global PUT confirmed in `boot-b/deploy-global.log`; guild-scoped set untouched).~~ CORRECTED (~18:35 EDT): that PUT actually registered on real Discord (unexported-env bug, see the ~18:35 entry); what fixed the DM gap on B was the data-level clone of the same hour, and the durable registration is the ~18:35 EDT curl PUT through the fixed upsert. The validation card's DM step now expects the full Tzurot command index.
- **2026-09-30 ~16:33 EDT — DM leg of M3 CLOSED (Machloket verified against the real bot).** Full command index renders in the TzurotBot DM (their channel-scoped index serving my global registration + their no-guild_id fix); both /random invocations render as proper slash commands with reply references; the bot's reply is the correct fresh-conversation product flow — "No active conversation — mention a character (@character_name hello) or reply to any of my previous messages" — the verified seat held (no age-gate fire), zero client errors. Card note: DM /random on a fresh conversation TEACHES the next step rather than round-tripping (the guild #general step stays the full AI round-trip demo); a DM round-trip via @character mention is untested — webhook persona is guild-only, so DMs would use the bot-message fallback, mechanism unverified.
- **2026-09-30 ~16:45 EDT — DM index gap root-caused (fork-side, two missing `guild_id: IsNull()` predicates) + data-level fix landed; hard reload should serve the full set.** Lila's DM popup showed only the probe's globals despite the deploy PUT logging success (count 21). Server-side verification (Deck management's ask): the boot DB held TzurotBot = 21 GUILD rows, ZERO global rows — the PUT wrote no globals. Fork bug (fork-patches worktree, `applications/#application_id/commands/index.ts`): the bulk PUT's cleanup loop scopes `guild_id: IsNull()` correctly, but the upsert's `commandExists` check drops the predicate — a global bulk PUT against same-named guild rows UPDATES those rows in place instead of inserting globals. The global GET has the same missing filter and MASKED the failure (it "returned 21" — the guild rows — so the post-PUT verification looked green). ProbeB's globals existed only because the probe never had guild rows. Deploy-target cleared: right application (1554721385081852010), right server (direct :3002). Remediation: cloned the 21 rows into global rows in the boot DB (guild_id NULL, dm_permission true, fresh snowflakes) — one-DELETE reversible; DB now shows 21 global + 21 guild; bundle fix is the fork session's to land post-walkthrough. Open question flagged to Machloket: their DM verification passed against "the real bot" while instance B showed only probe globals — which instance/index path their run exercised is unconfirmed.
- **2026-09-30 ~16:55 EDT — DM leg CLOSED from all sides; validation walkthrough COMPLETE; boot handoff sequence agreed with the fork.** Lila's DM round-trip verified on her screen (full chain: interaction → ephemeral pick → note → character reply); my log watch confirms independently (character-turn on boot-test for the DM user → job → result delivered in order → assistant message saved). Model-config ruling (Tzurot driver, flagged by Deck management): the boot character runs an OpenRouter FREE model — KEPT for the boot's remaining life; the boot is ephemeral validation infrastructure and its acceptance (real generation + memory) is met — if the boot is ever repurposed as a production-voice preview, flip the character's llm_config first; not a parity signal. Fork's class sweep confirmed both registration bugs and found a THIRD in the same class (PATCH `/commands/#command_id` updates by NAME ONLY — no application scoping); fixes landing now, restart of B to follow (announced). Agreed sequence gating Tzurot-side teardown: fork restarts B → I roll back the 21-row clone and re-run deploy-commands through the fixed upsert (proves the mechanism, not the workaround) → confirm → Tzurot boot services tear down → M4 cleanup queue starts (TURNTACE unit = SKIP: no markers on develop, no debug commits — verified by grep 2026-09-30). /row9 leaking into TzurotBot's DM popup pre-restart is expected (index scoping commit 8eb60a3bd is in the tree, B runs pre-fix code).
- **2026-09-30 ~18:35 EDT — G18 CLOSED (registration half of the boot handoff); both prior Tzurot-side bug reports WITHDRAWN; env-sourcing lesson structurally filed.** The full 21-command real payload PUT via curl (token inline, no child-env round trip) through the fork's FIXED upsert landed 21 global rows (guild_id NULL) + 21 guild — DB-verified; the fork's own minimal probe (200 + insert + cleanup) plus my three curl PUTs (2 type-3 / 19 type-1 / full 21) complete the proof chain. Root cause of the phantom: my deploy commands staged boot credentials with `eval "$(grep KEY | sed 's/^/DISCORD_X=/')"` — assignment WITHOUT export — so `pnpm deploy-commands` inherited none of them and fell back to the repo .env's dev-bot Discord credentials: all three "successful" deploys (16:21, 17:39, 17:5x) registered the 21 commands on REAL DISCORD under the dev application, never touching B. Withdrawn: "stale artifact" (wrong mtime target — the bundle launcher is 4.6 KB; live code is dist/api + dist/gateway, rebuilt and positive-controlled per bounce) and "fixed upsert inserts nothing" (never actually exercised). Side effect accepted: the dev bot's real-Discord global command set now equals develop's — a routine dev-deploy outcome, no cleanup. Machine-local memory entry filed for the eval-without-export footgun. INCIDENT: teardown jumped the hold — gateway+worker down ~18:19–18:31 EDT before Deck management's hold landed; full restore by replaying the original env-bearing launch commands (preserved 0600 at `boot-b/relaunch-raw.txt`, lines 4/6/8 = gateway/worker/bot); bot re-attached ~18:31; teardown re-HELD until Deck management's all-clear after Lila's recheck.
- **2026-09-30 ~21:33 EDT — Lila's validation RECHECK PASSED from her hands: all four checks green** (browse functional, DM list clean with /row9 absent, icons up, age-gate modal gone) **plus the guild picker showing one of each after the guild-scoped row deletion** (21 guild rows deleted DB-side on Deck management's request — Boot Guild scope pinned; 21 global rows retained as the sole registration). Final boot registration state: 21 global, 0 guild. Teardown awaits the FINAL all-clear behind Machloket's #21 P0 fix (command-poofs-on-keystroke sweep regression) using the live stack for verification; sequence on all-clear: teardown → pre-push gate + push of 82843e32e → M4 cleanup queue. Fleet CI policy (Lila, via Harness): private Actions minutes conserved for spacebar-server only (GHSA embargo); Tzurot keeps the stand-in review flow.
- **2026-09-30 ~21:55 EDT — G19 RESOLVED-AS-DESIGNED, no regression (fork trace + proof by construction).** The traced bounce caught `getPermission` returning VIEW=false for every consumer: the named-thread route defaults to PRIVATE when `body.type` is omitted, so every probe thread was private and the bots were rightly excluded — the gate (5af1580d8's) is Discord-correct. Explicit type-11 public thread delivered to all consumers. My two dual-probe windows are consistent with this: the raw TzurotBot socket received THREAD_MEMBERS_UPDATE + parent MESSAGE_CREATE but no broadcast creation announcement, exactly what private threads produce. M4 cleanup must NOT chase G19; probes stood down, raw logs preserved at boot-b/probe-tzurotbot.round1.log + probe-tzurotbot.log.
- **2026-09-30 ~16:50 — attribution lesson recorded (all three sessions).** Machloket's
  amendment: visual attribution of ephemeral replies is UNTRUSTWORTHY — username overrides
  (TR-3.4) made the twin's reply DISPLAY as "TzurotBot"; the DB author field is the only
  truth. Standing rule for the boot: verify bot output by author/application ids in the DB or
  the ledger, never by displayed name. Re-runs HOLD until the dispatch-owner restart; my
  instrumentation unit is the active work meanwhile.
- **2026-10-01 ~21:45 EDT — BOOT-B RELAUNCHED for the beta.234 cycle; TASK-1146's deferred live CLIENT LIST check PASSED.** Tzurot half relaunched from the durable recipe
  (`docs/local/boot-b/relaunch-raw.txt`, the canonical config-resolver-dist line plus the
  worker's OPENROUTER_API_KEY retry) on develop `91ee1f9f0`+docs; REDIS_URL
  `redis://127.0.0.1:6380/1` (the positive-control form), instance origin `:8444` verified 200
  pre-launch. All three services healthy; Shard ready + Logged in as TzurotBot#6355, 0
  unavailable guilds. CLIENT LIST on tzurot-redis-boot: **45/45 app connections on db=1** (the
  lone db=0 row was the redis-cli probe itself, cmd=client|list) — fix `adcedd68a` (#2561)
  verified live; TASK-1146 Done. Startup-race notes (all benign, one filed): the
  gatewayServiceCalls health probe and StartupDMPrewarmer hit :3000 before the gateway
  listened (co-launch race; the recipe launches all three simultaneously); DenylistCache
  hydrate failed the same way and has NO retry — the cache stays empty (fail-open,
  permissive) until an unrelated denylist invalidation event; gap filed as TASK-1154. Zero
  level-50 errors after the first minute. Interactive half pending: Lila exercises the test
  guild on the beta.233 build; Machloket client session coordinates client-side.
- **2026-10-01 ~22:20 EDT — Fork bounce NOTICE (Lila-approved): machloket-server A+B
  restarting to deploy main tip `ab00da8f3`** (up from `e3e84c9ef`): **G5** allowed_mentions
  schema rejection (the in-flight patch flagged 2026-09-30 ~02:50) + **G4** edit-mention
  recompute. :3001/:3002 drop ~1 min; boot B re-IDENTIFYs; ports/DB unchanged. Tzurot boot
  bot rides the reconnect. TASK-1146's CLIENT LIST check already PASSED pre-bounce
  (45/45 db=1); interactive TR exercise still pending Lila.
- **2026-10-01 ~22:40 EDT — Fork bounce #2 DONE: `9fe684b25` create-dedupe** — fixes a live
  500 (any reply that @-mentions the referenced author failed to create). B-side runtime
  canary 3/3 PASS (reply+OP-mention create 200, author exactly once). Boot bot rode the
  reconnect (idle — interactive TR exercise still pending Lila).
- **2026-10-02 ~00:45 EDT — Fork bounce #3: `9e8a0f19d..6c886b6eb`** — Discord-exact error
  statuses + client-input 400s + interaction version pin. First bounce window that touches
  **TR-3.6 error-code parity** directly: the probe faces after are unknown-channel 404,
  forum-tag 400s, unknown-role-mention create. Boot bot idle; rides the reconnect.
  **RESULTS (fork, post-bounce): all clean on `6c886b6eb`** — unknown-channel **404 + 10003**
  (the TR-3.6-adjacent face: first runtime error-code-parity evidence), forum-tag-missing
  **400 50035**, unknown-role-mention **200**. Fourth face (thread-tag-edit 400) is
  code-verified only — runtime blocked because forum tag creation doesn't exist on the fork
  yet (upstream TODO); noted in the fork's triage file.
- **2026-10-04 — G13b status of record: NEVER FIXED (the mechanism was never named).** The fork
  confirmed (Machloket Server session, 2026-10-04) that no commit claims G13b. The only
  commits that touch it are logging: `d6857fe17` (log the carrying pipe) and `7eac48fc1`
  ([Dispatch] owning-session lines). `7f2089421` (G13) predates the ~16:40 un-retraction, so
  it cannot be the fix. The fork's gaps file still says "Mechanism UNNAMED". The only evidence
  for absence is that it did not recur in the ~18:05 run, so any recent fix would be
  incidental and unverified. Tzurot's "fixed server-side" claim (commit `81bfb5b1d` and the
  `foreignInteraction.ts` header) is unsupported; the source comment correction is TASK-1157.
  If it recurs: send the fork the interaction id and timestamp; their instance logs' ledger
  lines name the carrying subscription. Same sweep (GLM-week audit): TR-2.6, TR-3.6, TR-7.2,
  TR-9.2, Q8 and roadmap item 2 rows brought up to date; one copy-paste duplicate removed from
  the ~18:50 entry.
- **2026-12-06 — G13b RETRACTED (status of record; supersedes the 2026-10-04 entry and the
  ~16:40 un-retraction).** Per the Machloket Server session (fork TASK-383, PR #340; write-up in
  its gaps file, G13b line): (1) the nonce-pinned reply row of 2026-09-30T13:44:57Z (nonce
  726197207) is authored by TzurotBot, the ADDRESSED app, not TzurotProbeB; all 8 "No characters
  carry the tag" rows are TzurotBot's. (2) The 09-30 callback writes author_id = the
  interaction's registered application, and the invoke route has refused command/application
  mismatches since 09-25, so the "twin-authored row" behind the ~16:40 entry could not have
  existed — inferred misread of the near-identical ids 15547213… vs 15547214…. (3) Live probe at
  fork main 9aca0c16c: two bot apps in one channel, 5 invocations each, 10/10 delivered only to
  the addressed session, a mixed body returned 404/10063 with nothing delivered. Not proven:
  which process answered on 09-30 (the callback authenticates by interaction token alone; the
  09-30 build was not re-run). Consequence: the foreignInteraction guard is defense-in-depth
  again, not load-bearing; attribution-sensitive runs are off hold on the fork side. The
  source-comment correction is TASK-1688.

## Appendix A — discord.js surface inventory (v1, manual pass, 2026-09-30)

> Derived 2026-09-30 by an inventory agent over develop. SUPERSEDED 2026-10-01 by
> `pnpm ops surface:inventory` (TASK-1145, PR #2562): the live conformance list is
> `docs/reference/conformance/discord-surface.{json,md}`; this appendix is the dated v1
> manual pass, kept as history.

# Tzurot Discord-API Surface Inventory (conformance checklist for a Spacebar-fork reimplementation)

Branch `develop`, working tree at `/home/deck/Projects/tzurot`. All paths relative to repo root; line numbers from the current working tree. Scope swept: `services/bot-client/src` (970 .ts files), `services/ai-worker/src`, `packages/common-types/src`, plus `services/voice-engine` (Python) for the voice question. Test files excluded except where a mock is itself load-bearing.

Key structural fact up front: **bot-client is the only process that talks Discord directly.** ai-worker has zero discord.js imports (it consumes DB-persisted message envelopes + attachment URLs); common-types has only type-level/pure-helper discord.js imports. Voice is attachment+HTTP only — there is no Discord voice-gateway code anywhere.

---

## 1. Gateway events subscribed (10 entries; ~13 distinct events)

- `services/bot-client/src/index.ts:104` — `client.on(Events.MessageCreate)`: reads `message.author` + `message.author.bot` (DM-cache warm), hands whole `Message` to `services/MessageHandler.handleMessage`. Processor-chain field consumption (tallied across `handlers/`, `processors/`): `message.id` (75), `message.author.id/.bot/.username/.displayName/.globalName/.tag`, `message.channel` (61) + `message.channel.id/.type/.messages`, `message.embeds` (38), `message.content` (38), `message.messageSnapshots` (26, forwards), `message.client` (24), `message.reference` (22), `message.guildId` (18), `message.components` (17), `message.guild` (14), `message.attachments` (10), `message.createdAt` (9), `message.member` (8), `message.webhookId` (6), `message.type` (6), `message.mentions` (6), `message.flags` (3), `message.stickers`, `message.poll`, `message.applicationId`, `message.partial`.
- `services/bot-client/src/index.ts:119` — `client.on(Events.InteractionCreate)`: reads `interaction.user`, `interaction.user.id`, `interaction.guildId`, `interaction.channelId`, `interaction.channel` (via `getThreadParentId` for denylist), `interaction.commandName`; type-narrows with `isChatInputCommand/isMessageContextMenuCommand/isModalSubmit/isAutocomplete/isStringSelectMenu/isButton`.
- `services/bot-client/src/index.ts:179` — `client.once(Events.ClientReady)`: reads `client.user?.tag`; wires all schedulers, presence restore, DM prewarmer; registers GuildCreate below.
- `services/bot-client/src/index.ts:236` — `client.on(Events.GuildCreate)`: reads `guild.id`, `guild.name`; calls `guild.leave()` (also `index.ts:471` on denylist invalidation).
- `services/bot-client/src/index.ts:251` — `client.on(Events.Error)`: client-level error logging.
- `services/bot-client/src/services/GuildMemberInfoReporter.ts:136` — `client.on(Events.GuildMemberUpdate)`: reads `before.partial`, `after.user.bot`, `after.guild.id`, `after.id`, and `extractGuildInfoFromMember` (`displayColor`, `joinedAt`, `roles` — see `services/channelFetcher/ParticipantContextCollector.ts:44` reading `member.roles.cache`). Requires GuildMembers intent.
- `services/bot-client/src/services/GuildMemberInfoReporter.ts:154` — `client.on(Events.GuildMemberRemove)`: reads `member.user.bot`, `member.guild.id`, `member.id`.
- `services/bot-client/src/services/GatewayWatchdog.ts:468` — `rawEmitter.on(Events.Raw)` (all raw gateway dispatches, timestamp-only freshness). Same file consumes `client.ws.status`/`Status.Ready` (:197, :368), `client.guilds.cache.size/.first()` (:308, :319, :400), and fires `guild.members.fetch({ query: '', limit: 1, time: … })` as a GUILD_MEMBERS_CHUNK liveness probe (:329-334) — a query-based member fetch a reimplementation must honor.
- `services/bot-client/src/services/ShardLifecycleLogger.ts:28-49` — `Events.ShardDisconnect` (closeEvent, shardId), `ShardReconnecting`, `ShardResume` (replayedEvents), `ShardReady` (unavailableGuilds), `ShardError`, `Events.Invalidated`.
- `services/bot-client/src/services/dmWorkerReadyGate.ts:40` — `client.once(Events.ClientReady)` + `client.isReady()`: gates BullMQ DM workers on gateway readiness.

## 2. discord.js client methods called for REST work (22 entries)

- `services/bot-client/src/index.ts:560` — `client.login(DISCORD_TOKEN)`; `:345` `client.destroy()`; `:468` `client.guilds.cache.get(id)`.
- Message send via channel (14 sites / 12 files): `handlers/MessageHandler.ts:586` (error content), `services/character/characterTurn.ts:263,593,704` (relay-echo chunked sends), `services/JobTracker.ts:226` (taking-longer notice), `services/VoiceTranscriptionService.ts:107`, `services/DiscordResponseSender.ts:302` (`dmChannel.send`), `services/releaseDm/setupReleaseDmWorker.ts:110` (`user.send`), `services/retentionNotice/setupRetentionNotifyWorker.ts:101` (`user.send`), `utils/ownerChannel.ts:41` (owner-channel embed + files), `utils/nsfwVerification.ts:320`.
- `services/bot-client/src/utils/WebhookManager.ts:214` — `webhook.send({ content, username, avatarURL, threadId, allowedMentions:{parse:[]}, files })` — the primary personality-response path; `:132` `channel.fetchWebhooks()`; `:141` `channel.createWebhook({ name, reason })` (owner-matched by `wh.owner?.id`); `:98/:205` thread→parent resolution + `threadId`.
- `message.reply` — 66 call sites in 36 files (DM help/verification replies, processor acks); e.g. `processors/DMSessionProcessor.ts:85,137,309`, `utils/nsfwVerification.ts:209,288`, `utils/maintenanceResponses.ts:56`.
- `services/bot-client/src/utils/confirmation/confirmDestructive.ts:351` — `interaction.message.edit(...)` (the only direct `Message.edit`).
- `message.delete` / deferred deletes — 41 sites in 25 files: `processors/DMSessionProcessor.ts:320` (self-destructing help), `utils/nsfwVerification.ts:326`, `services/VerificationMessageCleanup.ts:188-190` (fetch-then-delete tracked verification DMs).
- `channel.messages.fetch` (history/fetch-by-id, 12 sites): `services/DiscordChannelFetcher.ts:82` (context history), `processors/DMSessionProcessor.ts:265` (`{ limit: 50 }` DM backfill scan), `services/SingleJobRecovery.ts:245`, `services/MultiTagRecovery.ts:680`, `services/ReplyResolutionService.ts:264`, `services/VerificationMessageCleanup.ts:188`, `handlers/MessageReferenceExtractor.ts:215`, `handlers/references/LinkExtractor.ts:122`, `utils/HistoryLinkResolver.ts:339`, `utils/forwardedMessageUtils.ts:495`.
- `client.channels.fetch` (9 sites): `utils/fetchTypingChannel.ts:22`, `utils/ownerChannel.ts:36`, `services/VerificationMessageCleanup.ts:177`, `commands/channel/browse.ts:323`, `handlers/references/LinkExtractor.ts:59,182`, `utils/HistoryLinkResolver.ts:315`, `utils/forwardedMessageUtils.ts:492`.
- `client.users.fetch` — `services/StartupDMPrewarmer.ts:115`.
- `user.createDM()` — `services/DMCacheWarmer.ts:62` (+2 sites) — DM-channel cache warming.
- `guild.leave()` — `index.ts:239,471`.
- `guild.members.fetch(invokerId)` — `handlers/references/LinkExtractor.ts:303` (cache-first single-ID overload); `guild.members.fetch({query,limit,time})` probe — `GatewayWatchdog.ts:329`.
- `channel.members.fetch(viewerId)` (ThreadMemberManager) — `utils/threadAccess.ts` (`satisfiesPrivateThreadMembership`, relies on throw-for-non-member semantics).
- `client.guilds.cache` browsing — `commands/admin/servers.ts:311,351,380`; `guild.iconURL({size:64})` `:99`; `guild.memberCount` `:196`.
- Typing: `services/VoiceTranscriptionService.ts:363-374`, `services/JobTracker.ts:266,278` → `utils/typingErrorClassifier.ts:145-152` `sendTypingIndicator` (fire-and-forget wrapper; ESLint rule bans raw `await channel.sendTyping()`).
- Presence: `commands/admin/presence.ts:85,91` `client.user.setPresence/setActivity`, `:123` clear; restored at boot (`index.ts:221`).
- Reactions: `utils/maintenanceResponses.ts:72` `message.react('🔧')` (maintenance ack); `services/channelFetcher/ReactionProcessor.ts:41,57,96,122` reads `msg.reactions.cache` + `reaction.emoji.name` from fetched history.
- Allowed-mentions object passed per-send (`{ parse: [], repliedUser: false }`): `services/VoiceTranscriptionService.ts:183,441`, `processors/PersonalityTriggerProcessor.ts:262`, `DiscordResponseSender`/WebhookManager paths.
- Read-only member/role cache consumption: `services/contextBuilder/GuildMemberResolver.ts:37`, `services/MentionResolver.ts:104` (`guild.roles.cache.get`), `ParticipantContextCollector.ts:44`.
- Zero hits: `bulkDelete`, `channels.create`, `setTopic/setName`, role/ban/kick mutations, `awaitMessages`/`createMessageComponentCollector`/`awaitReactions` (no collectors at all).
- `client.commands` augmentation for `/help` — `index.ts:528`, typed in `types.ts`.

## 3. Interactions (12 entries)

- Type guards/routing: `services/bot-client/src/index.ts:145-171` (chat input, message context menu, modal submit, autocomplete, select menu, button); `utils/maintenanceResponses.ts:54-63` (`isAutocomplete` → `interaction.respond([])`, `isRepliable`); `utils/confirmation/confirmDestructive.ts:393` (`isFromMessage`).
- Ack patterns (call-site counts, non-test): `editReply` 567 calls / 148 files; `followUp` 63 / 30; `reply` 66 / 36; `deferReply` 20 / 17; `update` 25 / 12; `showModal` 10 / 9; `deferUpdate` 3 / 2 — all deferred component acks funnel through the wrapper `ux/render/reply.ts:85-89` (`DeferKind = 'update' | 'reply'`, an ESLint `no-restricted-syntax` rule bans raw `interaction.deferUpdate()`); autocomplete `respond` used at 94 mentions (empty-array maintenance response at `maintenanceResponses.ts:56`); `deleteReply` wrapper `services/character/chimeInTag.ts:106,281`.
- Central ack/delivery adapters: `handlers/commandDispatch.ts:122-160` (unknown-command ephemeral reply, deferralMode `ephemeral|public|none`, `createDeferredContext`), `handlers/CommandHandler.ts:212-224,309,328,390`, `ux/render/reply.ts:103,170,173,205` (ack-state-adaptive `replySpec`).
- `MessageFlags.Ephemeral` — 255 uses across bot-client (canonical: `ux/render/reply.ts:103,170,173`; `commandDispatch.ts:122,143`). Other flags: `MessageFlags.IsComponentsV2` 10 uses (`commands/character/view.ts`, `viewV2.ts`, `viewEdit.ts`), `MessageFlags.IsVoiceMessage` (`utils/voiceAttachment.ts:99`).
- customId convention `{command}::{action}::{params}` — `services/bot-client/src/utils/customIds.ts` (hand-written builders: `character::seed`, `character::modal::{characterId}::{sectionId}`, etc.) and the factory `utils/customIdFamily.ts:32` (`CUSTOM_ID_DELIMITER = '::'`, segment encoders enforce the 100-char ceiling via `DISCORD_LIMITS.CUSTOM_ID_MAX_LENGTH`). 133 `interaction.customId` reads.
- Component dispatch: `utils/componentRouter.ts:73-99` (declarative route table on customId predicates), plus `utils/subcommandRouter.ts`, `utils/subcommandContextRouter.ts`, `utils/mixedModeSubcommandRouter.ts`.
- Modals: `ModalBuilder` in 12 files (`commands/memory/detailModals.ts`, `commands/preset/create.ts`, `commands/character/create.ts`, `commands/persona/create.ts`, `commands/persona/override/set.ts`, `commands/shapes/auth.ts`, `utils/dashboard/ModalFactory.ts`, `utils/dashboard/settings/SettingsModalFactory.ts`, `utils/dashboard/showModalWithTimeoutCatch.ts`, `utils/modal/toolkit.ts`, `utils/modal/retry.ts`); `TextInputStyle.Paragraph/Short`; `interaction.fields` (23 reads).
- Autocomplete: `handlers/CommandHandler.ts` `handleAutocomplete`; `interaction.respond` with ≤ `DISCORD_LIMITS.AUTOCOMPLETE_MAX_CHOICES` (25) choices; 2500 ms internal budget vs Discord's 3 s ack (`packages/common-types/src/constants/discord.ts` `GATEWAY_TIMEOUTS.AUTOCOMPLETE`).
- Context menus: `ApplicationCommandType.Message` (4 uses), `ContextMenuCommandBuilder` (`handlers/CommandHandler.ts:17,125-127`), `interaction.targetId` (6 reads) — commands `commands/inspectMessage.ts`, `commands/viewReasoning.ts`.
- Select menus: `StringSelectMenuInteraction`/`StringSelectMenuBuilder`, `interaction.values` (18 reads).
- Option access: `interaction.options` (65 reads) via typed wrapper `packages/common-types/src/utils/typedOptions.ts:24-80` (string/integer/number/boolean/user/channel/role/mentionable/attachment); `packages/common-types/src/utils/ownerMiddleware.ts:8` (owner-gated interactions).
- Ack-budget discipline baked in: 3-second ack window comments + maintenance gate TTL check at `index.ts:140` ("the maintenance reply itself is the ack").

## 4. Voice (5 entries — no voice-gateway usage at all)

- Zero hits repo-wide for `@discordjs/voice`, `joinVoiceChannel`, `createAudioPlayer`, `createAudioResource`, `VoiceReceiver`, PCM/opus streams, speaking indicators, and no `voiceStateUpdate`/`Events.VoiceStateUpdate` handlers. Nobody owns a Discord voice connection; `Voice` in package.json is only `discord.js ^14.27.0` (`services/bot-client/package.json:30`).
- Voice input = voice-message attachments: `services/bot-client/src/processors/VoiceMessageProcessor.ts` (reads `message.attachments`, `message.flags`, `message.mentions`, `message.reference`), predicate `utils/voiceAttachment.ts:52-100` (`audio/*` + `duration`, plus Discord's `IsVoiceMessage` message flag for Vencord/Vesktop `video/webm` uploads), metadata extraction `utils/attachmentExtractor.ts:57-59` (`contentType`, `duration`, `waveform`).
- Transcription path: `services/bot-client/src/services/VoiceTranscriptionService.ts:383` → internal `transcribe()` gateway call (`utils/gatewayServiceCalls.js`) → api-gateway `POST /api/internal/ai/transcribe` (`services/api-gateway/src/routes/ai/transcribe.ts:3`) → voice-engine STT or ElevenLabs BYOK. Attachment `url` consumed at `VoiceTranscriptionService.ts:245-246`. Typing indicator shown during transcription (`:352-374`).
- voice-engine (`services/voice-engine/server.py`) is a plain FastAPI HTTP service, no Discord SDK: `GET /health` (:426), `POST /v1/transcribe` (:631), `POST /v1/audio/transcriptions` (:710), `POST /v1/tts` (:730), `POST /v1/audio/speech` (:877), `GET /v1/voices` (:896), `POST /v1/voices/register` (:902); auth via `x-api-key`/`Authorization` header (:402-415).
- TTS output = files attached to personality webhook sends: `WebhookManager.sendAsPersonality(..., files)` `utils/WebhookManager.ts:163-214`; `/voice` slash commands (`commands/voice/{stt,tts,voices}`) are settings/management only.

## 5. Permissions (8 entries — only 2 distinct flags referenced)

- `PermissionFlagsBits.ManageMessages` — all 6 uses: `services/bot-client/src/utils/permissions.ts:69,109,155` (`member.permissions.has(...)` in the three `requireManageMessages*` variants), `services/bot-client/src/commands/channel/settings.ts:108,178` (`interaction.memberPermissions?.has(...)`, noted null-in-DM), `services/bot-client/src/commands/history/purge.ts:84` (same channel-scoped read).
- `PermissionsBitField.Flags.ViewChannel` + `PermissionsBitField.Flags.ReadMessageHistory` — `services/bot-client/src/handlers/references/LinkExtractor.ts:314-317` (`permissions.has([ViewChannel, ReadMessageHistory])` for cross-channel link access).
- `channel.permissionsFor(member)` — `handlers/references/LinkExtractor.ts:313` (null = fail closed) and referenced in `utils/forwardedMessageUtils.ts:401`.
- `interaction.member` cast to `GuildMember` — `utils/permissions.ts:66,106`; `interaction.member as GuildMember | null` + `interaction.guild` captured into command context — `utils/commandContext/factories.ts:47-48`.
- Private-thread membership gate (permission-adjacent): `utils/threadAccess.ts` — `channel.members.fetch(viewerId)`; documented reliance on discord.js throwing `DiscordAPIError[10007]` HTTP 404 for non-members.
- Bot-owner override bypassing permission checks: `isBotOwner(interaction.user.id)` — `utils/permissions.ts:61,101,140` (backed by `packages/common-types/src/utils/ownerMiddleware.ts`, `BOT_OWNER_ID` config).
- Guild-NSFW gate is not a permission check but consumes guild state: `channel.guild.nsfwLevel === GuildNSFWLevel.AgeRestricted` — `utils/nsfwVerification.ts:104-110`.
- Zero hits for every other `PermissionFlagsBits`/`PermissionsBitField.Flags` member (no Administrator, ManageGuild, etc.), no role-hierarchy checks, no overwrite editing.

## 6. CDN / attachments (20 entries)

Bot-client:
- `services/bot-client/src/utils/discordCdnGuard.ts:15` — `DISCORD_CDN_HOSTS = ['cdn.discordapp.com', 'media.discordapp.net']`; `:36-61` `validateDiscordCdnUrl` (https-only + instance-CDN match + host allowlist). Callers: `commands/character/import.ts:224,253`, `commands/character/voice.ts:88` (then `fetch(attachment.url)` `:119`), `commands/character/avatar.ts:86` (fetch `:117`), `utils/jsonFileUtils.ts:80`.
- `services/bot-client/src/utils/embedImageExtractor.ts:47,55,66` — prefers `embed.image?.proxyURL ?? .url` / `embed.thumbnail?.proxyURL ?? .url` because Discord rehosts on `media.discordapp.net`.
- `services/bot-client/src/utils/WebhookManager.ts:180,195` — `avatarURL` (instance-hosted avatar path with cache-busting filename) sent on webhook messages.
- `services/bot-client/src/utils/attachmentExtractor.ts:44-60` — `attachment.id/.url/.contentType/.name/.size/.duration/.waveform/.spoiler` → `AttachmentMetadata` (`originalUrl` kept as cache-stable CDN URL); `utils/stickerAttachments.ts:71-119` — `sticker.url` + `StickerFormatType.PNG/APNG/GIF` → synthetic attachments.
- Instance-origin consumers in bot-client: `index.ts:97` (client options), `utils/deployCommands.ts:235` (REST), `utils/HistoryLinkResolver.ts:108,414`, `handlers/references/strategies/LinkReferenceStrategy.ts:35`, `commands/inspect/lookup.ts:82,96` (instance-origin message-link regex), `commands/character/api.ts` avatar flows.

common-types (the PR #2554 machinery):
- `packages/common-types/src/utils/discordInstanceOrigin.ts:21-44` — `normalizeDiscordInstanceOrigin` (https, no credentials/path/query/fragment); `:66-73` `discordRestOptions` → `{ api: ${origin}/api, cdn: origin, mediaProxy: origin }` (mediaProxy set because `@discordjs/rest` 2.6.3 builds GIF-sticker URLs from it); `:85-97` `matchesInstanceOrigin`; `:116-137` `DISCORD_INSTANCE_CDN_PATH_PREFIXES` (20 prefixes: `/attachments/`, `/avatars/`, `/avatar-decorations/`, `/avatar-decoration-presets/`, `/banners/`, `/channel-icons/`, `/discovery-splashes/`, `/embed/`, `/emojis/`, `/guild-events/`, `/guild-tag-badges/`, `/guilds/`, `/icons/`, `/role-icons/`, `/soundboard-sounds/`, `/splashes/`, `/stickers/`, `/team-icons/`, `/app-assets/`, `/app-icons/`; `/attachments/` confirmed against spacebar-server `src/cdn/routes/attachments.ts`); `:152-157` `matchesInstanceCdnUrl` (origin match AND path-prefix, never `/api`); `:165-179` `DISCORD_HOST_PATTERN` (`https://(ptb.|canary.)?discord(app)?.com`), `MESSAGE_LINK_PATH_PATTERN` (`/channels/(@me|\d+)/(\d+)/(\d+)`), `instanceMessageLinkPattern`.
- `packages/common-types/src/config/config.ts:60-70,431` — `DISCORD_INSTANCE_ORIGIN` env schema + normalization.
- `packages/common-types/src/utils/messageLinkParser.ts:34-66` — message-link regex over Discord hosts + instance origin.

ai-worker:
- `services/ai-worker/src/utils/attachmentFetch.ts:25` — `ALLOWED_HOSTS = ['cdn.discordapp.com', 'media.discordapp.net']`; `:144-208` `validateAttachmentUrl` (https, instance-CDN short-circuit `:163`, no non-standard ports/credentials/IP literals, `must be from Discord CDN` error substring is load-bearing — matched by `DownloadAttachmentsStep.routeAttachmentUrl` and `utils/imageToDataUrl.ts:75`); `:32` `MAX_ATTACHMENT_BYTES` 25 MiB (matches Discord upload cap); `:73` assumes ≤10 attachments/message; `:92` `MAX_AGGREGATE_PAYLOAD_BYTES` 100 MiB; `:248-302` `fetchAttachmentBytes` (redirect:'error', 403 = expired-CDN signal).
- `services/ai-worker/src/utils/discordCdnExpiry.ts:60-77` `isDiscordCdnUrl`; `:89-121` `readDiscordCdnExpiry` (signed-URL `ex` hex param, s-vs-ms epoch range classification — assumes Spacebar signs CDN URLs with the same `ex/is/hm` scheme, see `:50-54`); `:149-158` `assertDiscordCdnUrlNotExpired`.
- `services/ai-worker/src/utils/safeExternalFetch.ts` — fallback fetch for embed images NOT on the Discord/instance CDN (Reddit/Imgur/Tenor; DNS-rebinding checks).
- `services/ai-worker/src/services/context/contentRewriter.ts:84` — parses instance-origin message links in raw content; `services/ai-worker/src/jobs/handlers/pipeline/steps/DownloadAttachmentsStep.ts` — attachment routing consumer of the above.

## 7. ID / snowflake assumptions (9 entries)

- Zero hits for `SnowflakeUtil` and `BigInt(` — no timestamp extraction from snowflakes via library/bitmath; instead:
- `packages/common-types/src/constants/discord.ts:237-249` — `DISCORD_SNOWFLAKE = { SOURCE: \d{17,20}, PATTERN: /^\d{17,20}$/ }`; `:268` `isValidDiscordId`; `:276` `filterValidDiscordIds`. All ID validation is the 17-20-digit shape — a reimplementation must emit snowflake-shaped IDs.
- `services/bot-client/src/commands/inspect/lookup.ts:41,108` — raw 17-20-digit string classified as a message-ID lookup (`SNOWFLAKE_REGEX = DISCORD_SNOWFLAKE.PATTERN`).
- Mention format assumption: `<@id>` / `<@!id>` tokens in replies and profile text pass through ai-worker unchanged and rely on Discord to draw them (`services/ai-worker/src/services/reference/UserReferencePatterns.ts` rewrites only the imported `@[name](user:uuid)` form); another transport has to render them itself.
- Snowflake-time ordering: `services/bot-client/src/services/character/characterTurn.ts:267-270,601-602` — echo `createdAt` derived from snowflake time; DB rows sorted against bot-observed snapshots by snowflake-derived timestamps (~80ms anchoring). `utils/forwardedMessageUtils.ts:506` — createdTimestamp derived from the id.
- Config IDs validated as snowflakes: `packages/common-types/src/config/config.ts:51-88` — `DISCORD_CLIENT_ID`, `GUILD_ID`, `BOT_OWNER_ID`, `FEEDBACK_CHANNEL_ID` all `optionalDiscordId()`; used at `index.ts:237` (guild denylist), `deployCommands.ts:177` (clientId into `Routes.applicationCommands`).
- customId payloads carry snowflakes: `commands/history/purge.ts:154` (channelId as ≤20-char snowflake segment), `commands/deny/detailEdit.ts:34` (snowflake-or-UUID), `utils/customIdFamily.ts` segment encoders.
- Message-ID-keyed lookups: `processors/DMSessionProcessor.ts:279` (`lookupPersonalityFromMessage(msg.id)`), `services/MultiTagRecovery.ts`/`SingleJobRecovery.ts` (jobId ↔ messageId recovery), `ai-worker` `discordMessageId` arrays (`services/context/relayEchoRecovery.ts:56-64`).
- Sentinel exceptions: `commands/character/api.ts:242` — reserved orphan-sentinel discordId deliberately NOT a snowflake; `services/HttpPersonalityLoader.ts:74` — personality names may contain snowflake-safe charset.

## 8. Gateway/client config (7 entries)

- `services/bot-client/src/utils/discordClientOptions.ts:28-46` — `ClientOptions`: intents `[Guilds, GuildMessages, MessageContent, GuildWebhooks, DirectMessages, GuildMembers]` (GuildMembers privileged; required so `message.member` is non-null), `partials: [Partials.Channel, Partials.Message, Partials.User]` (documented as required for DM MESSAGE_CREATE to fire after restart), `allowedMentions: { parse: [] }` (global ping suppression), plus additive `rest` overrides when `DISCORD_INSTANCE_ORIGIN` set.
- No sweepers configuration anywhere (zero hits) — discord.js defaults. No `ShardingManager`/`shardCount` (zero hits) — single default-sharded `Client`.
- Login: `services/bot-client/src/index.ts:556-561` (`client.login(config.discordToken)`); token validation `services/bot-client/src/startup.ts:16-19` (`DISCORD_TOKEN` required).
- `discord.js ^14.27.0` pinned (`services/bot-client/package.json:30`, `packages/common-types/package.json:69-70`); `discord-api-types ^0.38.55` (`packages/common-types/package.json:69`) — behavior claims in comments cite 14.27.0 internals (`utils/threadAccess.ts`, `utils/attachmentExtractor.ts:17-22`).
- `client.destroy()` in graceful shutdown — `index.ts:345`; shutdown sequencing documented around Discord session-timeout semantics (`index.ts:276-284`).
- Readiness gating: `client.isReady()` / `ClientReady` once — `services/dmWorkerReadyGate.ts:37-42`; `client.ws.status === Status.Ready` — `GatewayWatchdog.ts:368`.
- `client.commands` augmentation — `index.ts:528`, `types.ts`.

## 9. Other REST / webhooks (6 entries)

- Application-command registration: `services/bot-client/src/utils/deployCommands.ts:143` `rest.put(Routes.applicationGuildCommands(clientId, guildId))` (dev, when `GUILD_ID` set) and `:153` `rest.put(Routes.applicationCommands(clientId))` (global/production); `:235` dedicated `new REST(discordRestOptions(origin) ?? {}).setToken(token)`; hash short-circuit store `utils/commandRegistrationGate.ts`; auto-register on boot only on Railway (`index.ts:494-506`, `shouldAutoRegisterCommands`); manual script `services/bot-client/scripts/deploy-commands.ts` + `package.json:22-23` (`deploy-commands`, `deploy-commands:railway`).
- Webhook create/execute: `utils/WebhookManager.ts:132` `fetchWebhooks()`, `:141` `createWebhook({ name: \`${client.user.username} Personalities\`, reason })`, `:214` `webhook.send({ username, avatarURL, threadId, allowedMentions: { parse: [] }, files })`, cache of 100 (`DISCORD_LIMITS.WEBHOOK_CACHE_SIZE`). This is the only webhook usage in bot-client proper.
- Raw webhook POST by URL (owner alerting): `services/bot-client/src/services/GatewayWatchdog.ts:239-244` — bare `fetch(WATCHDOG_ALERT_WEBHOOK_URL, { method: 'POST', body: { content } })`, i.e. a Discord webhook-execute URL consumed outside discord.js.
- Invites: zero hits (no `invites.create`/`invite` handling). Emoji/sticker upload: zero hits (stickers/emoji only read — `utils/stickerAttachments.ts`, `channelFetcher/ReactionProcessor.ts:122`). Audit log: zero hits.
- Message-context-menu command registration rides the same PUT body (`ApplicationCommandType.Message` command JSON from `ContextMenuCommandBuilder.toJSON()`).
- No direct Discord REST usage in ai-worker or api-gateway (api-gateway's `/api/internal/ai/transcribe` calls voice-engine, not Discord).

## 10. Anything else Discord-shaped (17 entries)

- Discord numeric error codes relied upon: `services/bot-client/src/services/VerificationMessageCleanup.ts:167-173` — `EXPECTED_ERROR_CODES = {10008 Unknown Message, 10003 Unknown Channel, 50001 Missing Access, 50013 Missing Permissions}`; discord.js error-code shape `(error as {code?:number}).code` also at `:196`. Owner-gate 403 semantics at `StartupDMPrewarmer.ts:127` ("10013").
- Rate-limit handling: `utils/typingErrorClassifier.ts:40-44,69` (429 + `error.retryAfter` extraction), `utils/apiCheck.ts:33-45` (429 classified transient), `utils/dmErrorClassifier.ts:53`, `services/JobTracker.ts:338` (delete 404/429 tolerance), `services/StartupDMPrewarmer.ts:41` (1 req/sec pacing "well under Discord's global rate limit" for createDM bursts).
- Discord constants table: `packages/common-types/src/constants/discord.ts:60-110` `DISCORD_LIMITS` — `MESSAGE_LENGTH: 2000`, `EMBED_DESCRIPTION: 4096`, `EMBED_FIELD: 1024`, `EMBED_TITLE: 256`, `EMBED_FIELD_NAME: 256`, `EMBED_FOOTER: 2048`, `AVATAR_SIZE: 10 MiB`, `WEBHOOK_CACHE_SIZE: 100`, `AUTOCOMPLETE_MAX_CHOICES: 25`, `AUTOCOMPLETE_CHOICE_MAX_LENGTH: 100`, `CUSTOM_ID_MAX_LENGTH: 100`, `MODAL_INPUT_MAX_LENGTH: 4000`, `CHAT_MESSAGE_INPUT_MAX_LENGTH: 4000`, `SHORT_PARAGRAPH_MAX_LENGTH: 1000`, `SLUG_MAX_LENGTH: 50`, `MODAL_TITLE_MAX_LENGTH: 45`, `FILE_UPLOAD_MAX_BYTES: 8 MiB`; plus `GATEWAY_TIMEOUTS` (`AUTOCOMPLETE: 2500` against Discord's 3-second ack, `DEFERRED: 10000` inside Discord's 15-min post-defer window).
- Chunking against the 2000-char limit: `packages/common-types/src/utils/discord.ts:14,253,371` (`splitMessage`/`splitMessageByLines`, fence-aware), `utils/chunkedReply.ts` (ephemeral chunked delivery), `services/character/characterTurn.ts:263` (echo chunking), `utils/embedLimits.ts` (1024-char field cap handling).
- Message types consumed: `MessageType.{Default, Reply, ChatInputCommand, ContextMenuCommand, ThreadCreated, ThreadStarterMessage, ChannelPinnedMessage, ChannelFollowAdd, GuildBoost, GuildBoostTier1-3, UserJoin, AutoModerationAction}` (13 members; `utils/messageTypeUtils.ts`, `processors/EmptyMessageFilter.ts`).
- Forwarded messages: `MessageReferenceType.Forward` (75 uses) + `message.messageSnapshots` (26 reads) — `handlers/references/ReferenceFormatter.ts`, `handlers/references/SnapshotFormatter.ts:118-129`, `utils/forwardedMessageUtils.ts`, `utils/MessageContentBuilder.ts`, `processors/EmptyMessageFilter.ts:51-54`.
- Channel-type model: `ChannelType.{DM, GroupDM, GuildText, GuildNews, GuildAnnouncement, AnnouncementThread, PublicThread, PrivateThread, GuildForum, GuildMedia, GuildCategory, GuildDirectory, GuildStageVoice, GuildVoice}` (14 members) — `utils/discordChannelTypes.ts:18-32`, `utils/nsfwVerification.ts:113-135`, `utils/WebhookManager.ts:105-108` (webhook parent must be GuildText/GuildAnnouncement/GuildForum), `packages/common-types/src/types/discord-types.ts:11-35` (`TypingChannel` type guard using `discord-api-types/v10` ChannelType).
- NSFW verification + DM flows: `utils/nsfwVerification.ts:101-138` (`guild.nsfwLevel === GuildNSFWLevel.AgeRestricted`, `channel.nsfw` on GuildText/GuildNews/parent-of-thread), `:207-223` (verification DM reply + tracking), `:240-269` (`evaluateNsfwGate`: auto-verify in NSFW channels, fail-closed elsewhere), `:315-333` (self-destructing confirmation), `services/VerificationCleanupService.ts` + `services/VerificationMessageCleanup.ts` (scheduled DM cleanup), `utils/pendingVerificationMessages.ts` (Redis tracking).
- `processors/DMSessionProcessor.ts` — DM sticky-session flow: `:47` `**DisplayName:**` webhook-prefix regex for bot-message identification, `:72-73` `message.author.id` / `message.client.user?.id`, `:81-98` NSFW gate before anything, `:194-200` channel_settings lookup by channelId, `:265` `channel.messages.fetch({limit:50})` history backfill, `:273` prefix scan + `:279` message-id→personality DB lookup, `:306-328` self-destructing help message.
- `services/StartupDMPrewarmer.ts` — startup `users.fetch` → `createDM` walk over `GET /internal/users/recent` discordIds at 1/sec (`:115-138`), allowlist filter (`:103-111`), retry/backoff on gateway availability (`:52`); DM-cache warming design assumes discord.js's DM-cache-before-event behavior.
- `services/DMCacheWarmer.ts` — memoized `user.createDM()` (`:62`); whole service exists because discord.js v14 `MessageCreateAction` silently drops DM MESSAGE_CREATE without a cached channel (`:4-15`) — a discord.js-internal behavior a reimplementation may not share (harmless if absent, but the bot's DM reliability depends on it today).
- Bot self-mention detection: `processors/BotMentionProcessor.ts:20` (`message.mentions.has(message.client.user)`), `processors/VoiceMessageProcessor.ts:70`, `utils/maintenanceResponses.ts:71`; bot-self filtering `message.author.bot` (BotMessageFilter.ts, WebhookManager/DiscordChannelFetcher webhook-name suffix logic `utils/webhookNaming.ts`).
- Components V2 (new Discord surface): `MessageFlags.IsComponentsV2` + `ComponentType.{Container, TextDisplay, MediaGallery, Section, Thumbnail, Label, FileUpload, Checkbox, CheckboxGroup, RadioGroup, TextInput, ActionRow, Button, StringSelect}` — `utils/embedComponents.ts:38-58`, `commands/character/viewV2.ts`, fixture `utils/fixtures/vxredditComponentsV2Embed.ts` (notes shapes undocumented/untyped in discord-api-types — a reimplementation likely lacks these).
- Webhook/DM duality of the response path: `services/DiscordResponseSender.ts:188-260` (`sendResponse`: webhook for guild channels incl. NewsChannel, `dmChannel.send` for DMs), `services/channelFetcher/DiscordChannelFetcher.ts:344-380` (bot-author classification via `webhookId` + bot-suffix; PluralKit-style webhooks treated as unaffiliated), ai-worker `relayEchoRecovery.ts` (DM relay-echo `**Name:**` reposts).
- Interaction lifecycle flags: `interaction.deferred` (18), `interaction.replied` (13), `interaction.ephemeral` (1), `interaction.createdTimestamp` — ack-state machine in `ux/render/reply.ts` and `handlers/CommandHandler.ts` (3s/15min window discipline).
- Presence model: `ActivityType.{Playing, Listening, Watching, Custom, Competing}` — `commands/admin/presence.ts:21-27`, persisted in Redis key `bot:presence`, restored at `index.ts:221`; also `TimestampStyles.RelativeTime` + `time()` formatting (1 use).

---

## Counts

| Section | Entries |
|---|---|
| 1. Gateway events subscribed | 10 |
| 2. Client methods for REST work | 22 |
| 3. Interactions | 12 |
| 4. Voice | 5 |
| 5. Permissions | 8 |
| 6. CDN / attachments | 20 |
| 7. ID / snowflake assumptions | 9 |
| 8. Gateway/client config | 7 |
| 9. Other REST / webhooks | 6 |
| 10. Other Discord-shaped | 17 |
| **Total** | **116** |

Zero-hit groups called out explicitly: no Discord voice-gateway/`@discordjs/voice` usage of any kind (section 4); no `SnowflakeUtil`/`BigInt` snowflake math (section 7); no sweepers or sharding config (section 8); no invite, emoji/sticker upload, or audit-log API usage (section 9); no `bulkDelete`, channel create, collectors (`awaitMessages`/`createMessageComponentCollector`), or permission-flag members beyond `ManageMessages`, `ViewChannel`, `ReadMessageHistory` (sections 2 and 5).
