# Current

> **NEXT (2026-12-23)**: `TASK-1870` is merged (shapes.inc removal; export smoke and prod counts left), then `TASK-1908` and `TASK-1904`; `TASK-1910` is merged (PR 3055), and `TASK-1901`'s fact catch-up runs once 3.2.0 is in prod (Lila said yes 2026-12-23); plan in `planning/now.md`, 3.1.0 and 3.0.0 smoke items below. Then: re-count `TASK-1788` prod duplicate facts (incl. `superseded_by_id = id`) and ask owner via `ask_question`; `TASK-1760` r2; `TASK-1782`; `TASK-1862`; `TASK-1644` Fable waves (12-20→01-03); 12-06 triage queue (`1694..1696`, `1698..1700`). Waiting on owner: `TASK-1400` blind packet; the one-pass smoke list below.

> **Version**: v3.1.0 — "steadier privacy modes and memory switches" — merged to `main` 2026-12-23 14:07 UTC (PR 3046; 19 PRs, 18 runtime; no migration). Earlier versions: the git tags.

## 🧪 3.2.0 smoke + watch (not released yet; tiers per /tzurot-testing)

- **(needs-smoke, owner, prod)** Status: not run.
  1. `/character import` with a file whose slug belongs to a character you own (#3075): it asks "Replace This Character?", and Cancel leaves the character unchanged.
  2. Tag two characters in one message (#3073): both answer, once each.
- **(watch, agent-checkable, prod post-deploy):** `/shapes` is gone from Discord and the counts hold: 10,491 shapes-inc memories, 6 mappings (#3051, #3053) · the first hourly cleanup removes the 10 old undelivered replies (#3060) · the avatar sweep logs 2 orphans (#3065) · "Forgotten memories due for erase" logs a count once a day and nothing is erased (#3067) · at most one alert a day per failing job, none for a healthy one (#3064) · reroll commit latency, transaction timeouts and new MEMORY_BLOCKED (409) answers (#3052) · "Unreadable memory-mode session value" stays rare (#3078).

## 🧪 3.1.0 smoke + watch (merged 2026-12-23 14:07 UTC, PR 3046; tiers per /tzurot-testing)

- **(needs-smoke, owner, prod)** Status: not run.
  1. Reply to a real "joined the server" notice and tag a character (#3037): it knows who joined. No real join has been through the code yet.
  2. `/character settings` → Memory switches on a character you own (#3030, #3041): each switch says what it is now and where that comes from.
- **(watch, agent-checkable, prod post-deploy):** the other-channels block of one of the 18 characters that used to drop its own replies there shows them as summaries, and no stored summary appears in several blocks (#3026) · a shared reply can show the fresh or incognito tag because of someone else in it, and an unreadable mode shows both tags; neither is a bug (#3035, #3042) · an old bot-client may fail to parse one memory-promotion report during the swap (#3026).

## 🧪 3.0.0 smoke + watch (shipped 2026-12-22 18:27 UTC, PR 3023; tiers per /tzurot-testing)

- **Done 2026-12-22 (owner, dev):** settings pages (#3017, #3019, #3020), nothing looked wrong; one live turn saved its memory after #3025.
- **(needs-smoke, owner, prod) ONE PASS, rewritten 2026-12-22; replaces the open owner items of beta.249 to beta.261. Any character without an override, any channel type unless a step says so. Report pass or fail per number.** Status: not run.
  1. Reroll ANOTHER user's reply, then one of your own (#3016, #3021). Both are replaced; the model may differ. The agent then checks that the new `usage_logs` rows carry the owner's user id. Never run live.
  2. On a voiced reply: Edit Response, then Reroll (#2856). Each time the attached audio speaks the new text. If convenient, use one very long reply: a 300s+ regeneration through Railway's proxy has never run.
  3. Right-click a reply → Apps → Chime In (#2819). Post a new message, then Reroll the chime-in (#2847): it must not know about the later message.
  4. Open Edit Response, Reroll that same reply while the window is open, then submit the old window (#2863): refused, and the rerolled text stays. Edit again with the reply's footer pasted in (#2849, #2853): saves, one footer.
  5. Right-click a reply → Apps → Edit Character (#2819): opens that exact character.
  6. `/settings timezone view`, then `set` (#2960, #2961): never set reads "not set — times are shown in UTC"; `set` mentions shared-channel visibility.
  7. `/settings apikey routing` opt-out on, one reply, then `/settings apikey browse` (#2848, #2787): the reply works and the page loads with "Last validated". Turn the opt-out back off if unwanted.
  8. One reply from a character on a free OpenRouter model (#2934): normal reply. Prod had no free-model usage rows from 2026-12-14 to 2026-12-22.
- **Closed without a manual run (2026-12-22):** long replies under the default cap (#2895; prod logged 388 generations over 2,000 output tokens since beta.257) · error spoilers in history (#2907) and pre-beta.257 footer lines (#2892), both pinned by unit tests.
- **(watch, agent-checkable, prod post-deploy):** late replies arrive as a follow-up and none is posted twice (#3015) · first failed-memory sweep deletes 0, prod held 0 rows on 2026-12-22 (#3006) · a release DM hit by a bot-level block is retried once within 24 hours (#3007) · memories keep saving, and `pending_memories` does not grow (#3025) · nightly sync: DONE, ran 2026-12-23 07:14 UTC and posted its summary (175 rows to dev, 41 to prod, 3 warnings).

## 🧪 beta.261 smoke + watch (shipped 2026-12-20 15:39 UTC, PR 2981)

- **(watch, agent-checkable) Extraction idempotency & runtime fixes (#2964, #2969, #2971, #2972, #2977):** after prod deploy (0 prod digests written in 15:30Z→deploy window, none need regen), confirm new fact extractions stamp `memories.facts_extracted_at` without `ConcurrentExtractionConflictError` spikes, then re-count `TASK-1788` duplicates; monitor ai-worker/api-gateway/bot-client logs for `#2969` (OpenRouter 200-error-body surfacing), `#2971` (incognito anonymous row exclusion), `#2972` (glm-5.3-flash pin drop), and `#2977` (personality cache invalidation).

## 🧪 beta.260 watch (shipped 2026-12-18 00:57 UTC, PR 2954)

- **(watch, agent-checkable) Extraction fact cap (#2952, TASK-1781):** post-deploy fact-extraction responses write at most 20 facts (schema backstop; the prompt asks ≤10); responses over 20 are skipped wholesale. TASK-1782's warn-log would make overshoots visible — until then silence is healthy (no runaway fact writes; per-response fact counts sit at ≤10).

## 🧪 beta.259 smoke + watch (shipped 2026-12-14 10:20 EST, PR 2944)

- **(watch, driver) Free-route streams:** ai-worker stream timing lines and `truncated`/`cancelled` warns (a week sets TASK-1760's thresholds); mid-stream 429 → RATE_LIMIT (#2938); free vision tiers stream too, so read #2932's tier line beside them (TASK-880; free-route `bodyMs` spans the whole stream). GLM-flash routing anomaly → #2921 (`open-inference` dropped). Status: open.

## 🧪 beta.257 smoke (shipped to main 2026-12-10 01:28Z UTC, PR 2905; tiers per /tzurot-testing)

- **Watch, agent-checkable:** (a) Dependabot alerts #210/#211 (glob/minimatch) close now that #2903 is on main; (b) `/usage` per-model rows split OpenRouter (`z-ai/glm-…`) from z.ai-direct bare slugs, as #2892 intends.

## 🧪 beta.256 smoke (shipped to main 2026-12-05 ~02:50Z, PR 2886; folds beta.255 leftovers — one pass; tiers per /tzurot-testing)

- **Watch:** TASK-1560 closes on the post-deploy <2m cache-bucket reading (#2866).
- **Watch, agent-checkable from logs/CLI:** (a) nightly `db-sync` cleared the 12-01 schema-version mismatch via `20261130044407_byok_provider_routing_opt_out` (verify on the next nightly run); (b) `pnpm ops security:advisories` open advisories — cross-spawn override #2861 held (closes #206/#2858/#207), but the 12-05 wrap probe found **2 open transitive advisories**: glob GHSA-c6wh-w8c3-cv3g (MEDIUM) and minimatch GHSA-3924-r96c-gp9w (LOW), both `pnpm.overrides`-only fixes — TASK-1666 rides them into beta.257; (c) bot-client logs clean on pre-inflight reroll aborts (`#2857`), sync row-limit lead-budget (`#2841`), and prod deps (`#2850`); (d) next weekly-audit CI log shows advisory count only, no package/GHSA detail (`#2854`, TASK-1611).

## 🧪 beta.252 smoke (shipped to main 2026-11-28 01:07Z; tiers per /tzurot-testing)

- **Watch — tier seam + routing pins (#2827, #2816, #2826, #2824, #2818), agent-checkable from logs:** the first prod replies after deploy name the expected model in the footer for both BYOK and keyless requests; ai-worker logs show no spike in retarget/fallback errors or cross-key cache hits (the client cache is now keyed by a digest of the whole key). An error spike in first prod replies = roll back.
- **Watch — per-key demotion (#2829), agent-checkable from logs:** demotion marks (`Cached credit-exhaustion state` / `Cached invalid-key state`) log only for BYOK OpenRouter routes; live Redis credit marks newly demote affected BYOK users at their next request — their turn runs the free cascade and the footer announces the reason ("OpenRouter key rejected"). Intended deploy effect, not a hazard; a demotion mark on a NON-BYOK route, or a mark clearing only on TTL when a wallet update should clear it, is the bug signal.

## 🧪 beta.251 smoke (shipped to main 2026-11-26 08:56Z; tiers per /tzurot-testing)

- **Watch — vision floor (#2809, TASK-1522), agent-checkable from logs:** on the next z.ai 429 burst, a BYOK user's multi-image message reaches the `openrouter/auto` floor instead of `[Image unavailable]`; ai-worker logs show no more than 4 concurrent vision walks per message. Release review: queued slots + one more tier make TASK-1540's vision-phase stall (no deadline against the job clamp) more reachable on many-image messages; a job-clamp timeout there promotes TASK-1540. An error spike in first prod replies = roll back.
- **(optional, owner)** on a private character you do not own, setting a per-character config, model, TTS or persona override answers "not found" (#2813; command surface not checked). Confidence high: unit tests pin the 404 per route; no needs-smoke item this release.

## 🧪 beta.250 → beta.246 smoke and watch (shipped to main 11-18 … 11-24; beta.250 18:02Z, beta.249 01:24Z on 11-24; tiers per /tzurot-testing; beta.248–246 carry no needs-smoke)

- **Watch — GLM 5.4 (#2801) + `@langchain/core` 1.5.0 (#2799):** prod replies on a glm-5.4 preset succeed and ai-worker logs show no OpenRouter `z-ai/glm-5.4` 400 after a z.ai 1305 (agent-checkable from logs); an error spike in the first prod replies = roll back.
- **(optional, owner) + watch, beta.249:** glm-5.4 shows up in the `/preset` model autocomplete (#2795; high confidence, catalog tests pin it). Prod deps group (#2792, 9 updates): the first prod AI replies and gateway requests after deploy are the check; an error spike = roll back.
- **Watch — cache tokens (#2770/#2771, TASK-1450):** one week of prod rows from beta.247 (2026-11-20), then `pnpm ops telemetry:inference --env prod` for the hit rate; the same read settles TASK-1414's write/read ratio.
- **Watch — cache prefix (#2755):** a same-model turn pair on an Anthropic-family model logs `cachedPromptTokens` ≈ prompt minus the per-turn block, with a small `cachedWriteTokens` (before: 98,487 prompt / 10,365 cached / 88,118 written every turn). **Rechecked 11-19:** 15h of prod Generated-response lines (26 generations) — zero Anthropic-family traffic, so the prefix check has no qualifying pair yet; the GLM side is healthy (31% of calls took cache reads, ~17% read share, n=26, z.ai implicit caching, all `promptCacheGate=false`). Recheck after a claude-family pair appears.
- **Watch — trigger link embeds (#2764):** a bare-link trigger renders its embed on the FIRST reply; the refetch fallback (`Could not refetch message`, debug level) is code-read only. Not yet observed (Discord-truth; needs her eyes or a log signature).

## 🧪 beta.243 watch (shipped to main 2026-11-12; deploys in flight)

- **(needs-smoke, owner) multi-attachment trigger render (#2741, #2742):** send a trigger message with 2+ attachments (DM or guild, either) — each attachment renders exactly once, in message order; a failed attachment posts its notice OUTSIDE the voice-transcript wrapper.
- **(needs-smoke, owner) audio transcript label (#2737):** upload an audio file to a trigger — the transcript block reads as shared media, not speech-to-text output.
- **Watch — provenance joins (#2736, #2738):** the queue path restores trigger-attachment provenance and logs join misses instead of dropping them; a `join miss`-class line in ai-worker logs is the signal, silence is healthy.
- **Watch — system-model truncation warn (#2715, TASK-798):** `System model response is likely truncated` now fires for every background caller at its cap. A burst tagged `appTitleSuffix: 'ArchiveSummary'` (cap 512) or the digest is expected, since how often those reach their caps is unmeasured; an `Extraction` or `RosterBlurb` hit means the 32768/8192 cap is too low. The length finish-reason branch is unverified on z.ai-direct.
- **Follow-up named by the holistic review — TASK-1374 (vision negative cache keys on (model, attachment), not key; first pull after this soaks).**

## 🧪 beta.242 … beta.237 watch (shipped up to 11-03; beta.240 has one optional needs-smoke)

- **Check — refused webhook names (#2710):** the first persona whose name Discord refuses should log `Webhook username refused, retrying with adjusted name` followed by a delivered message; a second send to that persona should go straight out under the cached name. Runtime-unverified end to end.
- **Watch — OpenRouter harness-only 403 (#2702):** classified as model unavailable; fires only on that provider response.
- **Check — stored summaries render (#2689):** a prod read on 11-01 found 39 rows with a stored summary not rendering (`failed` or `dead`), all recalled. After deploy, confirm a real affected row renders its summary; not runtime-confirmed yet. Count script: `docs/local/glm-audit/stranded-summaries.mjs` (read-only; its count will not fall, because the rows keep their status).
- **Expected — `summaryNotes` telemetry rises (#2689):** notes from `failed`, `dead` and `pending` rows now count as summary notes. A small step up is not a regression.
- **Watch — one NSFW prompt per multi-tag message (#2690):** logs should show one `Interaction blocked - user not NSFW verified` per message. The all-denied log now comes from logger `MultiTagCoordinatorHelpers`, so a saved Railway filter on the old name needs updating.
- **Watch — bot-client batch pick error paths (#2665-#2672), single-delete schema (#2667), LangChain bumps (#2658), #2662 fallthrough footer:** error-path/observability only; silence is healthy.
- **Optional needs-smoke (owner, beta.240, shipped 2026-10-26):** `/deny browse` → Select several → Remove 2 — confirm the confirm view lists real labels and the result stack renders one line per pick. Covers the largest new UI path (#2661, 5 review rounds). Status: not run.
- **beta.238 / beta.237 (observability only):** `#2629` reasoning traces (first new traced memory shows 🧠 Reasoning); `#2626` prompt v2 (live; 10-17 backfill 1,534 rows, 0 overflow deaths); `#2622` render fallback; `#2592` job time budget (`LLM job budget exhausted before …`).

## 🧪 beta.235 smoke (owner, carried — tiers per /tzurot-testing)

1. **(needs-smoke)** `/preset default set <vision-capable preset> slot:Both` on dev — one command sets BOTH lanes; then a text-only preset + Both → ONE refusal, nothing half-applied. Covers #2586's Both choice + #2583-class reply paths.
2. **(needs-smoke)** #2583's guest footer: flip the z.ai piggyback kill-switch on dev → a guest (alt account) turn shows the "temporarily unavailable, so a fallback free model answered" footer; a keyed user's turn does not. Unflip after.
3. **(observability, no action)** #2587's drift alert arrives organically if a configured model leaves the catalog — silence means all configured ids are catalog-healthy. #2582's retarget log line appears on the next real retarget.
4. **(carried)** The beta.234 items: #2572's retarget log line on prod; #2577's check is the owner's Lilith recall retest (ask about Haida and Inui).

---

## 🙋 Owner queue (the human-only items, consolidated 2026-09-08 — everything below also lives in its long-form bullet under Open items)

- **TASK-907 (owner review)**: commitment facts are live on prod since beta.219 with no switch. The tag filter SHIPPED 2026-09-21 (#2467, TASK-959 Done; on dev now, prod with beta.228): `/memory facts character:X tag:commitment:promise` (autocomplete offers the four kinds) lists only those facts, so the Sort A-Z workaround is retired on dev — do they read as commitments? Also note any welcomed pet name that was NOT extracted (the TASK-950 gap in the wild).
- **Rollout state (2026-09-13)**: memory-archive switches ON on dev and prod; Emily (`emily-tzudad-seraph-ditza`) listed in the prod render switch BEFORE her pre-warm (owner call); the 644-row pre-warm enqueued on prod 15:0xZ. **Re-read 2026-09-13 ~22:45Z: gate 85.8% of 95%, NOT READY.** Of 698 rows retrieved in the window: 599 done, 73 failed, 25 dead, 1 never attempted; fact coverage 71.6%; 74 hot rows still selectable. **All 25 dead rows are one class, `no_template`** — terminal and non-billing (the row's content carries no extractable assistant portion, so it renders verbatim). With those 25 permanently out, the ceiling is 96.4%, so the gate is reachable but ONLY if nearly all 73 failures clear — and the sweep report gives failed rows as a bare count with no error-class breakdown, so what they failed on is not readable from it (TASK-971 filed, medium). No jobs were enqueued: the rollout flip stays the owner's. `realMessagesEnabled` confirmed ON on dev and prod. The dev before/after baseline SKIPPED by ruling. The dev stray `archive-summary` probe job removed (C2 cleanup done).
- **Leisure (unchanged, do not re-surface)**: the voice-harness blind review · the slice P 30-row spot check · TASK-104 · ~~TASK-133~~ (round trip DONE 2026-09-13 with the smoke pass) · card-level examples for Emily in her own register.
- **Agent-run, no owner action**: the doc-17 gap-bucket cache read · the Emily gate and dead-row read · TASK-702 probe · TASK-62 env-suffixed token read · TASK-951 `.env.example` guard · TASK-838 cadence ledger then the doc-61 economy pass (ruled 2026-09-13, Opus lane) · the #2270 link-share watcher · the five Deferred watches TASK-952–956 (minted review dates per TASK-1780).

## 📋 Open items (near-term)

- **🔥 beta.219 opener, HIGH: character voice drift (`doc-97`)** — owner intake 2026-09-05 with a handoff and debug payload (both under `docs/local/handoffs/`, gitignored). Owner decisions (2026-09-05, binding): cut 218 first (done); the memory overhaul (`doc-8`) is the active epic again through this theme, anchor first and caching Phase 2 behind it; LID starts at the re-entry design pass; backfill back on the table; no model-parameter experiments. Measured from prod memories (read-only, aggregates only): the card register faded through spring and collapsed in August 2026 (exclamations per 1k chars 0.7–1.0 in Apr–Jul → 0.06 Aug → 0.01 Sep; courtroom vocabulary zero through July, then rising; reply length 830 → 1,652 chars). The cross-channel history feature shipped 2026-02-28, so it is not the August trigger alone; August is also the heaviest memory month (529 rows), and the character's preset history (model change?) is unchecked. Phase 1 = a cache-neutral `<voice_anchor>` before the current turn (`PromptBuilder.ts`, targets in the theme doc). The one-off curve script is stored under `docs/local/handoffs/` and copied into `scripts/analysis/` to run (workspace packages resolve only from there; run with `pnpm ops run --env prod --force tsx <path> <slug>`).
- **Memory-archive build (`doc-8`) COMPLETE and LIVE**: slices P/A/B1/B2/C1/C2 + the commitment fact type shipped 2026-09-06→07 (#2349–#2352, #2356–#2358; detail in the PR bodies, the design in `docs/proposals/backlog/memory-archive-format.md` §8, residue in TASK-901/902/904/905/906/910). Owner rulings: commitment facts prompt-level only; retrievals stamped. **Rollout state 2026-09-13**: the enqueue and model switches ON on dev and prod; Emily listed in the prod render switch; her 644-row pre-warm enqueued on prod (`pnpm ops memory:summarize --env prod --personality emily-tzudad-seraph-ditza --dry-run` reads the ≥95% gate; 21.1% at 15:45Z, 4 dead rows to classify); the other characters flip one at a time as their gates read READY (D3, per character on purpose: the summary arm loses ~18 points of correctness to verbatim, so a healthy character pays that for nothing). The privacy-policy z.ai summaries bullet landed 2026-09-13. Dev's stray C2 probe job removed.
- **Real-messages flip (prompt-assembly Phase 2) — ON in prod (log-confirmed 2026-09-08) and dev (owner-confirmed 2026-09-13).** What remains is the doc-17 READING: the multi-day gap-bucket sweep across prod deployments (agent-run; the first 11-hour read was too thin — one `<2 min` turn, 30 in 2–10 min at 36% hit, 23 beyond 10 min at 56%). The dev before/after baseline was SKIPPED by owner ruling 2026-09-13; the snapshot review (the voice harness on Emily, third-person self-reference as the guard) has no pre-flip baseline; the fresh-thread probe (2026-09-13) showed the anchor holding with cross-channel history off and failing with it on, so the review is no longer gated but still lacks the baseline the skip removed — owner call whether it runs at all. Rollback is the same setting back to false, live.
- **TASK-816 remaining clauses** (a) ratchet classification recorded at definition (b) named recurring trigger (d) audit reports distance-above-floor — the floors themselves are raised and banked; these are the mechanism clauses. doc-63 owns the theme.
- **Prod watchers live (event-driven, quiet)**: restart recovery (#2253) · guest 429 floor · GLM `model_not_found (rescued)` embeds · **NEW: #2270's first real link-share** (provenance render — `/inspect` observability, no smoke needed) · the #2277 deploy-window transient (accepted, self-heals).
- **TASK-791 (high)** — fix half SHIPPED in #2295 (beta.213). The acceptance clause is a prod watch: the first image after this deploy is described, or logs a classified reason from the router alias instead of `empty_response`. TASK-860 (guest free-floor eligibility) is a sibling watch.
- **🔍 SMOKE ITEM, owner-only (#2259 round 2)**: failed `/inspect` diagnostic with a masked link in the provider error → Error field renders inert literal text. The one clause no local test can close.
- **beta.209 open clauses:** TASK-598 (worktree-push, close after a quiet stretch) · TASK-764 (experiential /deny) · TASK-612 (runtime invalidation) · TASK-782 watch · TASK-795 · TASK-775.
- `ConversationHistoryEntry` (pipeline/types.ts) Pick/Omit fold still carried for whichever slice next touches the wire shape.

## 🔧 DRAIN CAMPAIGN — standing; batching is the method

Backlog ~427 open (2026-08-29 digest). **Themed batches, 3–5 same-area size:S per PR (owner call 2026-08-28).** Pre-grounded remainder: 199 solo; held for owner: 527 · 540 · 559 · 531; TASK-599 = the batched owner-decision pass. Query, don't browse: `pnpm tracker task list -s "To Do" -l state:ready -l size:S --plain` (the `-s "To Do"` is load-bearing).

**Carry-forwards (one shape — a check that can't distinguish measured-fine from didn't-measure):** publish the command, never the hand-restated number; negative-control a FIX by running it; a probe that swallows stderr certifies broken code green.

## 🧵 Standing threads (durable)

- **Voice-consistency harness BUILT (#1910/#1911); remaining: the owner's ~15-min sitting** — blind-review `reports/voice-consistency/judgment-sheet.md` → `pnpm eval:voice-verdict`. **Owner's leisure — do not re-surface.** The #1317 cluster + TASK-165 stay gated behind it.
- **Orchestration record**: TASK-513 + TASK-487 (Sonnet-tier ledger) + the Fable nested-dispatch standard. Today's data point: ~9 units through nested dispatch, one worker-tier semantic defect total (the #2274 duplicate tests — spec/orchestrator-attributable, reviewer-caught). Orchestrator failure shape: a check that inherits the assumption it tests → canary, Core Principle 9.
- Owner-idea council queue: doc-64 (meta-harness; Deck management has it) · doc-66 (coalescing) · doc-67 (tag-scoped sharing) · doc-70/71/72. doc-65 realized.
- TASK-514 (mis-channel WARN watch) · TASK-425/426/410 (bullmq/ioredis v6 pending) · 55 doubled-transcript rows age out ~Sep 2 · doc-59 (BYOK video).
- **Owner decisions locked** (still governing): no asset table for attachments · descriptions live 30d keyed to `DAYS_TO_KEEP_HISTORY` · direct replies always re-vision · extended context re-visions only within retention · undescribed old images render a presence note · extended-context quota exemption AFTER persistence · `maxImages` is a spend cap · moderator cascade (TASK-529) + shared-persona-name collision (TASK-528) fix shapes recorded.
- **Retention calendar**: **first prod purge run 2026-09-02 ~03:20Z (owner-approved from the log-channel report): 14 purged (5 warned + grace-expired, 9 never-used, 0 characters), 0 skipped**; **second run 2026-09-09 ~20:05Z (owner-approved via AskUserQuestion): 5 purged (1 grace-expired, 4 never-used, 0 characters), 0 skipped, 1 warning DM enqueued** (`retention:notify` prompts and exits 13 from a non-TTY shell without `--force`, unlike purge — folded into TASK-926) — now 187 users; 2 in grace, 0 eligible. `retention:purge --env prod --force` from a non-TTY shell; preview before and after. **Phase 4 SHIPPED in beta.222 (2026-09-11, autonomy ON by owner ruling; kill switch `RETENTION_AUTORUN_ENABLED=false`). First autonomous prod run 2026-09-11 13:39:37Z, 60 s after boot, mode live: attempted 0, purged 0, eligible 0, 1 warning DM sent (0 bounced), no halt, no breaker warning, report delivered — TASK-926 CLOSED on that observation.** Runs hourly; the 23 h cooldown gates the next live one. **Reminder DM shipped 2026-09-11 (#2395, TASK-331; `retention_reminded_at` on dev, prod at the beta.223 premigrate): one reminder at day 23–29 of grace; the first prod reminder cohort can form on or after 2026-10-04.**
- **TASK-671 — memory recirculates stale facts**: SHIPPED — step 0 (#2614) + retrieval-side episode supersession demotion/annotation + forgotten exclusion (#2860, beta.256) + TASK-1628 (#2868). Post-deploy observation still owed per acceptance: the real Monster-case reading, and the relevance complaint measured separately.
