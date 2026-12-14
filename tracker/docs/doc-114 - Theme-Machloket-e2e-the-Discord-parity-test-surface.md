---
id: doc-114
title: 'Theme: Machloket e2e - the Discord parity test surface'
type: other
created_date: '2026-10-24 16:07'
---

# Theme: Machloket e2e — the Discord parity test surface

Seeded by Lila on 2026-10-24 (via Deck), after the morning's Tzurot↔Machloket interop milestone. Her framing: Discord-local was always the blocker for end-to-end tests, and Machloket brings that into the suite — "the whole point of Machloket is to maintain as close parity as possible with Discord, so it's a valuable resource on that front." E2E against Machloket IS the Discord-parity test surface.

## Standing rulings on mismatches (Lila, 10-24)

A Machloket↔Discord gap is SIGNAL, not an obstacle. Discord is the authoritative source; Machloket (the Spacebar fork) is by design supposed to match the Discord API, ideally the UI too. An e2e mismatch is a finding: file it, and route it — a Machloket API gap goes to the machloket sessions; a genuine Discord-behavior nuance informs the Tzurot side.

## First unit

Pick the surfaces the interop already exercises — message send/receive, gateway events, slash commands — and run them against a throwaway server booted by the Machloket server's own e2e harness, not the shared dev A/B instances. It runs locally for now; CI follows once the harness can be reached from CI. Implementation goes through `lane-meters --for implement`. Security regression tests for the server live in the server's repo, not in this one.

### What the spike showed (2026-11-02)

discord.js with bot-client's real client options ran against `bootInstance()` (a run takes about 25 s, boot about 20 s of that). These passed: READY, GUILD_CREATE, send, edit, reply, delete, typing, webhook identity and files, guild, global and context-menu commands, defer then edit, ephemeral follow-up, buttons, selects, reactions, member chunk, permissions, snowflake time, presence, error codes 10003, 10008, 10013 and 10007, and DMs both ways.

Gaps, sent to the Machloket Server session the same day. The Discord side of 3 and 4 is from memory of its docs, not probed:

1. The default config closes the gateway to a client with no User-Agent, which discord.js is, and `login()` never returns. Instance B is immune only through its config.
2. The harness's `cdn.endpointPublic` trailing slash makes attachment URLs `//attachments/...`: 404 as given, 200 with one slash.
3. Bulk PUT and POST of application commands echo the request, with no `id` or `version`.
4. Webhook `username` is held to 2 to 32 characters, against Discord's 1 to 80. A persona name plus suffix over 32 gets a 400.
5. A 2001-character message is accepted, against TR-3.3's 2000.
6. A modal submit with a text input fails the request schema, so by code-reading every Tzurot modal fails on submit from the Machloket client.

Machloket Server's answer the same day: 1, 2, 3, 4 and 6 fixed and live at its 70304b5f5, along with a DM ordering bug the spike found (MESSAGE_CREATE before CHANNEL_CREATE on a reopened DM). Tzurot's tests for those five now assert Discord's behaviour and pass against that commit. Gap 7, below, was the last one pinned as `known gap` tests; it is closed, and no `known gap` tests remain.

Lila's rulings on 2026-11-02 closed gap 5 and the blocked-word list, live on A and B at the server's 1a446a0dc. The default message limit is 4000, and over it the server answers 50035 with `BASE_TYPE_MAX_LENGTH` on `content`, or on `data.content` for an interaction callback, which leaves the interaction answerable. Webhook names block only clyde and discord, answered as `USERNAME_INVALID_CONTAINS` on `username` (execute) or `name` (create). The tier pins these against that commit. 4000 is Machloket's default by that ruling, not Discord's bot limit of 2000, which is `DISCORD_LIMITS.MESSAGE_LENGTH` and what `limits.e2e.test.ts` boots with, so a default-config test cannot notice a Tzurot message over 2000. Lila has since ruled that `everyone` and `here` are refused as webhook names, matched exactly and case-insensitively, as `USERNAME_INVALID` on the same fields. The server does so from 91433ff60 and the tier pins it there, with a name merely containing both words passing. The server refuses IDENTIFY with close 4014 when the bot application lacks the privileged-intent flags bot-client requests, so the harness seeds the two `_LIMITED` flags through `seedApplicationFlags`, which the server adds at 0431b4641; run the tier against a checkout built at that commit or later. The tier now pins that a DM interaction's edit and a modal reply reach the person. It also pins the post-reconnect shape in `04-discord.md`: a fresh client built from bot-client's options still receives the raw MESSAGE_CREATE for a DM on a channel opened before it logged in, but emits no `messageCreate` for it, and emits one after re-opening the channel the way `StartupDMPrewarmer` and `DMCacheWarmer` do. Two facts pin it. First, a Machloket DM MESSAGE_CREATE carries no `channel_type`. Per a code-read of discord.js 14.28.1 (unverified against a runtime trace of this path), a client with no cached copy of the DM channel, where Machloket does not re-announce it with CHANNEL_CREATE, cannot build the channel, so the message is not emitted (TASK-1759). Second, Machloket pre-announces a never-seen person's DM with a CHANNEL_CREATE before the first MESSAGE_CREATE, so bot-client does receive the first DM. That pre-announce is a possible parity divergence: real Discord (API v8+) is believed not to send CHANNEL_CREATE for new DMs to bots, unverified here. Because of it, the first-DM test cannot act as the partials canary; that canary is a todo until the pre-announce is ruled on (TASK-1759).

The server's main checkout may hold an older `dist` than its commit, so point `MACHLOKET_SERVER_DIR` at a checkout built at the commit under test.

7. Found by canaries, sent the same day: gateway intents appear not to gate anything. With `MessageContent` removed a bot still read another user's guild content, and with `DirectMessages` removed it still received the DM. So the tier cannot notice an intent dropped from bot-client's options until the server gates them; pin it once the server has ruled. Closed: the server gates both by 8ae0d95b8 (the first commit this was run against; the exact fixing commit was not bisected), and `intents.e2e.test.ts` now pins Discord's behaviour: without `MessageContent` a guild message arrives with empty content, and without `DirectMessages` the DM never arrives, each beside a full-intent client that does get it.

### Later units

- Tzurot's own handlers and `deployCommands` read `getConfig()`, whose origin check accepts https only (`discordInstanceOrigin.ts`), and the harness is http. Driving them needs TLS in the harness or a loopback exemption; that choice is made when the unit is picked.
  - First handler-level candidates (Lila 11-28): the beta.253 owner smokes that only a live client can prove — Edit Response (context menu → modal → submit → message and history updated) and Reroll (context menu → in-place replace, voice attachment removed), plus the TASK-1600 race (reroll commits while the Edit Response modal is open), which a scripted client can reproduce deterministically. The same shape covers beta.252's Chime In and Edit Character context menus.
- CI, once the harness can be reached from it.

## Ordering and coordination

Promoted out of cold on 2026-11-01 (owner posture: automate as much testing as possible). Starts after TASK-1331 and TASK-1332..1335. Joins the fleet tooling push: the Machloket Client session is building Playwright + screenshot verification in the same window.

**What it can and cannot replace.** It covers behaviour against a Discord-shaped API, so it can stand in for dev runs that only prove Discord-facing behaviour. It does not replace the end-to-end dev exercise that `00-critical.md` § Testing requires for tooling that writes to a live environment: a throwaway server has no Railway variables, deployments or database to observe.
