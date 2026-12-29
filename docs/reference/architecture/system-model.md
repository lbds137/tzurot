# System Model

> **STATUS: interview applied (2026-07-27) — awaiting the owner accuracy review, then
> the blank-page redraw (~Aug 3).** The review is read-once-and-flag-anything-wrong-or-
> missing. Hard budget: ~150 rendered lines. This page is the narrative map — completeness
> lives in the generated indexes (`pnpm ops xray`, route manifests), not here.

## 1. The four services, as characters

- **bot-client** — the face. Owns everything Discord: slash commands + dashboards, the message-processor chain, webhook delivery of character replies, DM workers (release notes, retention notices). If it dies: the bot goes silent — jobs still finish, replies strand until restart re-listens.
- **api-gateway** — the source of truth. Owns Postgres, all auth tiers (internal / admin / user), the config cascade, and job submission. Everything bot-client knows, it asked the gateway for. If it dies: every command and reply errors immediately.
- **ai-worker** — the brain. Consumes AI jobs: assembles context (persona + memories + facts + history), calls the LLM through the BYOK/provider cascade, extracts facts, and runs the cron cleanups. If it dies: messages are accepted but no replies come; the queue backs up and stall-recovery redelivers after restart.
- **voice-engine** — the mouth and ears. Self-hosted Python STT/TTS with zero-shot voice cloning. Python because ML tooling lives there; CPU-capable models only, because Railway offers no GPU hosting; deployed serverless so the RAM-heavy models cost nothing while idle. If it dies: voice messages go untranscribed and self-hosted voices are silent; BYOK TTS providers keep working.

## 2. The flows (routes only mean something inside one)

~190 HTTP handlers, 5 queues, 18 job types collapse into eight flows:

1. **A message becomes a character reply** (the spine). MessageCreate → filter gates (bot/denylist/empty) → trigger match (reply-to-webhook · activated channel · @tags · DM session · /chat-random-chime) → one consolidated routing-context read (provisions the user on first contact, reads their privacy mode for the turn) → persist the user turn → enqueue `llm-generation` (with `audio-transcription`/`image-description` as dependency jobs) → ai-worker assembles the volatile prefix (`context → facts → recent_days → memories → references → voice_anchor`, ending with `<voice_anchor>` to counter chat-log voice drift) and the chat history (same-channel older replies and cross-channel history verbatim, summarized, or dropped per `sameChannelRenderMode`: `both` / `summarized` / `user-only`), then invokes the model → result lands via Redis → bot-client delivers through a per-character webhook → confirm-delivery → persist the assistant turn. Multi-tag fans out in parallel from ONE context snapshot — semantically identical to tagging sequentially, so replies are deliberately unaware of each other — while delivery stays strictly ordered (reply 2 waits for reply 1, even when it finishes first).
2. **Voice, in and out.** A voice attachment auto-transcribes and joins flow 1; the reply resolves the character's cloned voice and ships audio. STT resolves user-default → derived-from-your-TTS-default (BYOK audio providers) → voice-engine; BOTH directions fall back to the self-hosted engine on provider failure — slower, never silent.
3. **Characters and personas.** Character CRUD via dashboards (Redis-sessioned modals) → user routes → pub/sub cache invalidation; avatars and voice references are served by the gateway. Personas are the _speaker's_ identity — per-personality pinnable.
4. **Memory.** Delivered turns become episodes → a cron embeds them (pgvector) → retrieval at chat time (similarity threshold 0.5, deliberately loose — recall over precision until retrieval earns trust) → archive summarization stores `memories.assistant_summary` (`archiveSummaryStore.ts`) for the `<memory_archive>` split render (`MemoryFormatter.ts` + `MemoryNoteSplitRender.ts`), gated per character by the condensed-memories switch (`stampArchiveRenderMode` in `factRetrievalHelper.ts` reading `characterMemorySwitches` / `archiveSplitRenderPersonalities`; foreign notes always render split; the same stored summaries also feed history rendering when `sameChannelRenderMode` is `summarized`) → fact extraction distills semantic facts every 6 turns per channel+character → a cron (`:06`) digests the last 7 days per persona×character in third person (the continuity feed, `<recent_days>`, gated by the recap switches + the pair's clear epoch; stale rows erased daily) → `/memory` + facts surfaces browse/edit/lock/forget; incognito gates writes, fresh gates retrieval. What surfaced is invisible in-conversation by design — `/inspect` is the window.
5. **Config resolution.** Per-field, lowest → highest: hardcoded baseline (always present) → admin default → personality default → channel → user default → user-per-personality; every resolved field remembers which tier provided it, and user tiers deliberately outrank channel. A guild tier is designed and queued (`preset-cascade-standardization` theme: personality → guild → channel). Model/preset selection is deliberately its OWN control plane (slash commands, not the settings dashboard): Discord autocomplete exists only on slash-command options, so a model picker cannot live inside a dashboard.
6. **Data rights.** Self-serve export (token link, 24h) and token-gated self-delete; the retention lifecycle (activity stamps → preview → warning DM → reminder DM → 30-day grace → purge → audit ledger) for inactive accounts. In production a daily job runs the notify and purge steps unattended behind the server-side circuit breaker and a run lease shared with the operator CLIs, and posts a run report; `RETENTION_AUTORUN_ENABLED=false` drops it to a report-only nag. Design record: [`inactivity-retention-purge.md`](../../proposals/backlog/inactivity-retention-purge.md), with its sync prerequisite [`conversation-history-sync-unification.md`](../../proposals/backlog/conversation-history-sync-unification.md).
7. **Release comms.** GitHub release webhook → broadcast queue → bot-client DM worker → per-recipient delivery ledger; an hourly reconcile sweep catches missed releases.

## 3. Invariants, and why they hold (the layer no generator can produce)

- **bot-client never touches Prisma.** The gateway is the single source of truth; the
  bot is a renderer. Not born of an incident — front-end hygiene plus the
  multi-platform ambition (a future non-Discord client slots in beside it).
  ai-worker's direct DB access is the deliberate exception: extra gateway hops would
  be overkill.
- **Ack Discord within 3 seconds; all async work after the ack.** The budget is
  indivisible — a "fast" Redis read today is a slow one under load.
- **Nothing user-visible is synchronous.** Every AI call is a queued job; delivery is
  at-least-once with spend-idempotent retries (partial completion shrinks payloads,
  zero-spend failures refund, usage rows write only past the point of no return).
- **One queue per purpose.** Release DMs, retention notices, and AI jobs never share a
  queue — the at-least-once reasoning depends on single-purpose queues.
- **Deterministic UUIDs everywhere** (never `uuid.v4`) — dev↔prod sync and idempotent
  re-runs depend on stable identity.
- **Sync-tracked tables get raw SQL for non-semantic writes.** `updated_at` is the
  dev↔prod last-write-wins resolver; a casual stamp would clobber real edits.
- **Single-predicate modules.** Eligibility, cross-user reach, DM-failure classification
  each live in exactly one module consumed by every surface — report and action can
  never disagree.
- **Discord error codes are doctrine:** 50278/50007 = user unreachable, 10013 = account
  gone, 20026 = _our_ bot is quarantined (never a user signal).
- **One canonical snowflake shape** (17–20 digits) drives the app pattern, the API
  schema, and the DB CHECK; user provisioning refuses malformed ids at the choke point.
- **Characters speak through webhooks**, one webhook identity per character per channel —
  the PluralKit model applied to AI. One bot serves unbounded characters (Discord caps
  server integrations around 50; there are 137+ characters), and user bot tokens never
  exist on the platform, so a breach can't hijack anyone's bots — the shapes.inc
  lesson. Accepted costs: reply-to-webhook detection fiddling, no banners, static-only
  avatars.
- **Destructive automation earns autonomy after a manual phase.** Purges and blasts
  ship as operator CLIs with previews and breakers first; the retention purge runs
  unattended only behind the server-side hard-ceiling breaker (which the job never
  overrides), a run lease, and a kill switch.
- **Prod is the soak environment; dev is dev+QA collapsed.** Dev has no organic
  traffic — a green deploy proves boot, not behavior — and it deliberately doubles as
  QA (one person holds both roles), kept honest by db-sync feeding it real prod data
  instead of fabricated test rows.
- **Characters are authored; users are inferred.** Character cards are rich because a
  thin one yields a boring AI assistant; user personas stay deliberately lightweight —
  memories and facts fill in the rest. A persona is a memory/history BOUNDARY
  ("multiuser, but for one user": role-play identities carry separate histories), and
  the two control planes stay separate so users never confuse their own identity with
  a character.
- **Owner spend is capped and flat; user growth never scales it.** The free tier is
  two bounded pools — OpenRouter free models (a maintained $10 balance unlocks the
  shared 1,000 requests/day) and z.ai's cheapest model on a flat ~$18/mo plan — and
  everything premium is BYOK: users fund their own usage.

## 4. Known lies and drift (listing them is what keeps the map trusted)

- `bot-client` requires a **single-replica** deploy setting — a known horizontal-scaling
  blocker (`ResponseOrderingService`'s in-memory channel queues assume one live instance).
  `ResultsListener` uses a fixed Redis Stream consumer (`bot-client-primary`, with
  boot-time `XAUTOCLAIM` of idle PEL entries) guarded by a Redis consumer lease
  (`bot-client:results-listener:lease`) so overlapping rollout instances wait rather than
  double-consuming the shared PEL; after a crash/SIGKILL without graceful lease release,
  result delivery waits up to the 30s lease TTL before the replacement begins consuming.
- Voice config depth (per-character voice overrides, ElevenLabs) is underused and
  therefore latent-bug-prone — one voice command sat broken for a while because
  nobody used it. The used voice paths, by contrast, run flawlessly.
- The api-gateway "legacy aggregator" router-factory layer is dead code (test-only imports). Production routing is _generated/mounts.ts + sortRoutesForExpress — in-factory ordering comments and factory-attached middleware are inert. Known casualty: the denylist rate limiter exists only in the dead factory, so denylist mutations currently run unlimited (tracked for fix-or-drop).
- <!-- OWNER: where does this page disagree with the system you actually experience? -->

## 5. Concept → location (bridging words to code; the generated index has the rest)

| You say…                  | It lives…                                                                                                                                                                                                                                                                   |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| character                 | `personalities` table · `bot-client/commands/character` · `/api/user/personality/*`                                                                                                                                                                                         |
| persona (speaker)         | `personas` table · `bot-client/commands/persona` · `/api/user/persona/*`                                                                                                                                                                                                    |
| the reply pipeline        | `bot-client/handlers` + `composition.ts` → `api-gateway/queue.ts` → `ai-worker/jobs/handlers/pipeline`                                                                                                                                                                      |
| memory / episode          | `memories` (pgvector, `assistant_summary`) · `ai-worker/services/{context,archiveSummary}` · `prompt/{MemoryFormatter,MemoryNoteSplitRender}` (`<memory_archive>`) · switch: `factRetrievalHelper.ts` / `common-types/utils/characterMemorySwitches` · `/api/user/memory/*` |
| voice anchor              | `<voice_anchor>` (V-tier register) · `ai-worker/services/prompt/VoiceAnchorFormatter` · `PromptBuilder`                                                                                                                                                                     |
| fact                      | `memory_facts` · `ai-worker/services/extraction` · fact routes                                                                                                                                                                                                              |
| continuity feed / digest  | `persona_personality_digests` · `ai-worker/services/recentDaysDigest` · `prompt/RecentDaysFormatter` · `digest:*`                                                                                                                                                           |
| preset / cascade          | `llm_configs`/`tts_configs` · `packages/config-resolver` · `/api/user/config-overrides/*`                                                                                                                                                                                   |
| voice                     | `voice-engine/server.py` · `ai-worker/services/voice` · `bot-client/commands/voice`                                                                                                                                                                                         |
| dashboard                 | `bot-client/utils/dashboard` (sessions in Redis, modals, truncation gate)                                                                                                                                                                                                   |
| inspect / flight recorder | `llm_diagnostic_logs` · `bot-client/commands/inspect` · `/api/user/diagnostic/*`                                                                                                                                                                                            |
| retention / purge         | `api-gateway/services/retention` (single-predicate `eligibility.ts`) · `retention:*` CLIs                                                                                                                                                                                   |
| release DMs               | `api-gateway/routes/public/githubWebhook.ts` + `routes/internal/releaseBroadcast` · `bot-client/services/releaseDm`                                                                                                                                                         |
| dev↔prod sync             | `api-gateway/services/sync` (`syncTables.ts` = the manifest)                                                                                                                                                                                                                |
| the ops CLI               | `packages/tooling` (`pnpm ops …`)                                                                                                                                                                                                                                           |
| the website               | `services/website` (renders `docs/commands.md`, `/privacy`, `/terms` live)                                                                                                                                                                                                  |
