# Memory Archive: LLD — Slices A, B1, B2, C1, C2 and C3

Status: LIVE — slices A, B1, B2, C1 and C2; C3 (auto-promotion) in review

HLD: [`docs/proposals/backlog/memory-architecture.md`](../../proposals/backlog/memory-architecture.md).
Accepted artifact (decisions D0–D10, pilot results): [`docs/proposals/backlog/memory-archive-format.md`](../../proposals/backlog/memory-archive-format.md).
Specs: [`memory-archive-specs.md`](./memory-archive-specs.md).

## What slice A builds

Slice A ships the pilot's F arm (user turn verbatim + linked facts) as the
interim render behind a per-character switch, with no new model calls; the
pilot picked S, whose summarizer arrives in slice B. Slice B adds the async
summarizer (D2–D5) and `/memory view`'s summary line.

## The boundary split

The stored `{user}: … \n{assistant}: …` template is split back into its parts
at the STORAGE boundary, not at render time: `mapQueryResultToDocument`
(`services/ai-worker/src/utils/memoryUtils.ts`) calls
`splitMemoryContent` (`packages/common-types/src/utils/memoryContentSplit.ts`,
moved from the render-pilot tooling) and stamps `metadata.userTurn` +
`metadata.subjectName` on the returned `PgvectorMemoryDocument`. A row that
doesn't match the template (legacy content) leaves both fields `undefined` —
never a default — because their absence is what the renderer reads to select
the verbatim fallback.

## The switch

`archiveSplitRenderPersonalities` (`packages/common-types/src/schemas/api/systemSettings.ts`)
is a system setting holding an array of personality SLUGS — a new `list`
control type added to the registry
(`packages/common-types/src/schemas/api/systemSettingsRegistry.ts`) alongside
`boolean`/`integer`/`enum`/`model`. Empty = every character renders verbatim.
Read per turn, by the responding personality's slug, in
`retrieveMemoriesAndFacts` (`services/ai-worker/src/services/factRetrievalHelper.ts`).

## The mode carry

The render mode is decided ONCE per turn and carried ON the retrieved memory
docs, never re-derived downstream: when the switch is on for this turn's
personality, `factRetrievalHelper.ts` fetches linked facts for the retrieved
memory ids in ONE query (`FactRetriever.retrieveLinkedFacts` →
`FactStore.findActiveFactsBySourceMemoryIds`) and stamps every doc's
`metadata.archiveRender = { mode: 'split', linkedFacts }` — `linkedFacts` is
that doc's own facts, `[]` when it has none. When the switch is off, nothing
is written (absence is verbatim mode). A linked-facts fetch failure degrades
to `linkedFacts: []`, never to falling back out of split mode — D2's spirit:
the switch being on means assistant prose does not come back because a query
failed.

## The render

`MemoryFormatter.ts`'s `formatSingleMemory` dispatches on
`doc.metadata?.archiveRender?.mode`: split-mode notes render through
`renderSplitNoteBody` (`services/ai-worker/src/services/prompt/MemoryNoteSplitRender.ts`),
which pipelines the stored `userTurn` through `stripLegacyLocationSpans` →
`parseSharedSegments` (classifies `> `/`>>> ` quotes and `[Forwarded content: ...]`
forwards) → `capSharedSegments` (3,000-char cap, see below) →
`renderSharedSegments(..., escapeXmlContent)` (wrapping quoted/forwarded blocks
in `<shared_text kind="quote|forward">`), prefixes the speaker label when
`subjectName` is present, and appends a "Recorded about this exchange:"
bullet list of linked facts sorted salience-descending when any exist. A
legacy row with no stored `userTurn` renders its verbatim `pageContent`
through the SAME strip → cap → escape pipeline, with no speaker label, no
shared-text wrapping, and no facts section — `usedFallback: true` in the returned
stats. When any rendered split note carries `<shared_text>`,
`buildMemoryArchiveXml` appends `MEMORY_ARCHIVE_SHARED_TEXT_SENTENCE` to
`<instruction>`. Assistant `>` lines intentionally differ between extraction
and split-mode recall: in fact extraction, assistant turns are already excluded
from fact attribution except explicit assistant commitments and relationship facts (`MEM-ARCH-027`),
so assistant `>` lines stay raw to avoid unnecessary XML churn in the
extraction prompt; in split-mode recall (`MEM-ARCH-038`), the assistant excerpt
is shown verbatim to the character as conversational context, so wrapping
assistant `>` lines in `<shared_text kind="quote">` prevents the character from
misreading quoted text in its own past turn as words it authored.

Separately, on deletion: a `>` quote the user typed by hand is deliberately not
cut when the quoted message is deleted, although it reaches recall and fact
extraction.

`formatMemoriesContext` selects `MEMORY_ARCHIVE_SPLIT_INSTRUCTION` only
when EVERY rendered note is split, otherwise `MEMORY_ARCHIVE_INSTRUCTION`, via
`buildMemoryArchiveXml`. A doc retrieved under `shareLtmAcrossPersonalities`
whose `personalityId` differs from the responder's (a foreign note,
MEM-ARCH-031) is stamped split regardless of `archiveSplitRenderPersonalities`,
so one turn can mix a foreign split note with the responder's own verbatim
notes; that mixed block uses the verbatim instruction. A foreign note's tag
always carries `with="<author>"` (the literal `another character` when no
display name is stored), the instruction appends
`MEMORY_ARCHIVE_FOREIGN_NOTE_SENTENCE` whenever any rendered note is foreign,
and a foreign row with no stored `userTurn` is omitted from the block and the
budget entirely, since its only fallback render is the other character's
verbatim reply. Verbatim-mode output for the responder's own notes is
byte-identical to before this slice.

## The fallback

`capUserTurn` (`MemoryNoteSplitRender.ts`) caps a user turn at
`ARCHIVE_USER_TURN_CAP_CHARS` (3,000 — the catalog-wide p95 of the stored user
half at measurement), cutting at the last whitespace at or before the cap and
appending ` […]`, or hard-cutting at the cap when no whitespace exists in
range.

## D10 — no fact renders twice

`FactForPrompt` gains `id?: string`, and each `archiveRender.linkedFacts`
entry gains `id`. In `PromptBuilder.buildVolatilePrefix`,
`dropFactsCoveredByArchive`
(`services/ai-worker/src/services/prompt/dropFactsCoveredByArchive.ts`) drops
a fact iff its id appears inside a SURVIVING note's rendered `linkedFacts`; a
fact with no id is kept. The dedup key is deliberately the rendered id, not
source-memory overlap: `stampArchiveRenderMode` attributes a fact linked to
several memories to exactly one of them (the most relevant, before budget
selection ever runs), and budget selection is not a prefix cut — it can drop
that one memory while keeping a smaller sibling later in the list, so a
surviving sibling source memory does not mean the fact was actually rendered.
This is applied ONLY in split-mode turns, before `formatFactsContext`;
verbatim-mode facts are untouched.

## Telemetry

`formatMemoriesContextWithStats` (`MemoryFormatter.ts`) renders the prompt
text and returns the `ArchiveRenderSummary` (interface in
`MemoryNoteSplitRender.ts`) in the same single pass — mode, note count,
`verbatimFallbackNotes` (D5's `verbatim_fallback_renders`), capped-note count,
`sharedTextBlocks` count, linked-fact count — logged as IDs/counts only
(never memory or fact text) by `PromptBuilder.buildVolatilePrefix` beside the
existing `'Volatile prefix composition'` line.

## Slice B1 — the summarizer (write side)

Constructs the write half of the pilot's arm-S summarizer as a real BullMQ
worker, wired to the memory write path. No rendering, no retrieval-time
enqueue, no `/memory view` change — those are slice B2 (the read side).

**The queue.** `archive-summary` (`ARCHIVE_SUMMARY_QUEUE_NAME`), worker-internal
to ai-worker, separate from `fact-extraction` so a summary backlog never
starves fact extraction. `defaultJobOptions.removeOnComplete`/`removeOnFail`
are plain booleans, not history counts — the memory ROW is the ledger
(`summary_status`, `summary_attempts`, `summary_last_error`), so Redis only
needs the in-flight job set. Concurrency 1, a worker rate limiter
(`ARCHIVE_SUMMARY_RATE_LIMIT`), and the same lock-duration/stalled-count
posture as fact extraction.

**The trigger and its deterministic jobId.** `ArchiveSummaryTrigger.enqueue`
tail-calls after a non-chunked memory row is stored (`PgvectorMemoryAdapter`
constructor gains an optional third param). The BullMQ jobId IS the memory's
own id — an enqueue storm (a retried write, a future re-summarize sweep)
dedupes to the single in-flight job for that row. Chunk rows are deliberately
never enqueued: a chunk never matches the stored template, so it could only
ever die as `no_template`. After a successful add, the row is stamped
`pending` via raw SQL (a `done` row keeps its status and its live summary
until the new one lands).

**The three gates, and why each delays rather than fails.** In order: (a) the
`archiveSummaryModelEnabled` switch off, (b) the resolved system-model route
is not `zai-coding` (an OpenRouter route cannot disable reasoning and must
never bill a summary — logged once per process, not once per job), (c) the
daily budget exhausted. Each uses BullMQ's manual-delay idiom
(`job.moveToDelayed` + `throw new DelayedError()`) so no retry attempt is
consumed and nothing is written to the row — the event being waited on is a
switch flip or a UTC-day rollover, not a transient failure. The budget gate
also returns its charge before delaying, so a delayed job does not consume
the daily cap on every hourly retry.

**The per-job flow.** Load the row (one query joining `personas`/
`personalities` for the prompt's names) → idempotence check (full sha-256 of
`content` against `source_content_hash` + prompt version; `done`/`dead` rows
with a matching hash and prompt version skip entirely — both terminal writers
stamp the version, so a `dead` row is not re-billed on re-enqueue) → the
switch and route gates → split the
stored `{user}: … {assistant}: …` template → the budget gate → summarize →
validate (length, first-person, dangling referents) → at most one
regeneration pass, each referenced row getting a referent-check call before
and after → write. The split runs BEFORE the budget gate because it is a
zero-spend terminal check: `no_template` content is marked `dead` with no
model call and consumes no budget at all. The switch and route gates still
precede the split because a `dead` write must not happen while the
summarizer is switched off or misrouted.

**The raw-SQL write rule and its sync reason.** Every write to `memories`
here uses `prisma.$executeRaw`, never `prisma.memory.update` — `memories` is
sync-tracked and dev↔prod reconciliation is last-write-wins on `updated_at`
(`.claude/rules/03-database.md` § Sync-Tracked Tables), so an ORM `update()`
would let a machine-generated summary out-rank a genuine content edit made in
the other environment. A billed failure's attempts count and resulting
status (`failed` vs `dead` at `MAX_SUMMARY_ATTEMPTS`) are computed from the
SAME SQL `CASE` expression, so they can never disagree under a concurrent
write. Conversely, a genuine content edit (`api-gateway`'s memory-edit route)
uses the ordinary Prisma `update()` and SHOULD bump `updated_at` — it resets
every summary column, since the edited content invalidates the old summary
outright.

**The three switches.** `archiveSummaryEnqueueEnabled` (job creation),
`archiveSummaryModelEnabled` (model calls — separate from enqueue so a
backlog can build before any spend), and `archiveSummaryDailyCap` (global,
all characters combined, per UTC day). All three are system settings alongside
slice A's own `archiveSplitRenderPersonalities` — the per-character RENDER
switch is slice A's, not a new setting; B1 only adds the three write-side knobs.
`archiveSummaryEnqueueEnabled` also gates slice C2's sweep, not just
`ArchiveSummaryTrigger.enqueue` — see below.

## Slice B2 — the summarizer (read side)

Wires the stored summary into retrieval, render, and `/memory view` — the
counterpart to B1's write side. No processor changes; B1's job flow, gates,
and raw-SQL write rule are untouched.

**The three joined columns.** `buildSimilaritySearchQuery`
(`PgvectorQueryBuilder.ts`) and `fetchChunkSiblingsBatched`
(`PgvectorSiblingExpander.ts`) both add `assistant_summary`, `summary_status`,
`summary_prompt_version` to their SELECT lists — two independent hand-written
queries, so each is pinned by its own SQL-text test rather than sharing a
constant (no composition shape in this codebase nests a `Prisma.Sql` fragment
inside a `$queryRaw` tagged template).

**The render stamp.** `mapQueryResultToDocument`
(`services/ai-worker/src/utils/memoryUtils.ts`) stamps
`metadata.assistantSummary` whenever `chunk_group_id === null` and the column
is non-empty, regardless of `summary_status` or prompt version — a failed or
dead re-summarize or a version bump drives retry/re-enqueue, never a blanked
archive, because `assistant_summary` is only written for the current content
(`writeArchiveSummarySuccess` in ai-worker's
`archiveSummary/archiveSummaryStore.ts`), a content edit clears it
(api-gateway's `routes/user/memorySingle.ts`), the dev-to-prod sync copies both
together (api-gateway's `services/sync/SyncUpsertBuilder.ts`), and
`pnpm ops guard:memory-content-writers` fails on a new Prisma or literal-SQL
content writer of the shapes it can read (its header names the limits). Absence
is meaningful, same rule as `userTurn`: never a default.

**The eligibility rule.** The same function stamps
`metadata.summaryRefreshEligible = true` only for a non-chunk row
(`chunk_group_id === null`) whose status is `null` or `failed`, or whose status
is `done` or `dead` at a `summary_prompt_version` behind
`ARCHIVE_SUMMARY_PROMPT_VERSION`. Chunk rows are excluded because the write side
deliberately never enqueues them — a chunk is a slice of the template, so it
could only die as `no_template`, which is precisely why chunks sit at a null
status forever and would otherwise be re-enqueued on every sibling expansion.
`pending` is excluded because a job is already in flight. `dead` is excluded
only at the CURRENT prompt version: B1's processor skips a `done`/`dead` row
only when its content hash AND prompt version are both current, so a version
bump is designed to re-admit a dead row — and this retrieval path is the only
thing that enqueues an existing row before slice C's sweep, so excluding `dead`
outright would leave a prompt bump unable to re-admit anything.

**The fire-and-forget retrieval enqueue.** `PgvectorMemoryAdapter` exposes the
archive-summary trigger it was already constructed with
(`getArchiveSummaryTrigger()`), threaded through `ConversationalRAGService` as
a private field (not a 6th constructor param — `max-params` is 5) to
`factRetrievalHelper.ts`'s `enqueueSummaryRefreshes`, called from the END of
`stampArchiveRenderMode` — inside the split-mode gate, so a verbatim-mode
turn enqueues nothing (its rows are never rendered as summaries; slice C's
sweep covers pre-warm instead). Every eligible doc gets `reason: 'retrieval'`,
never awaited, its rejection swallowed — this rides the reply path and must
never delay or fail it.

**The arm-S note shape.** `renderSplitNoteBody`
(`MemoryNoteSplitRender.ts`) checks `archiveRender.assistantSummary` before
the linked-facts block: when present, the note renders the user turn then
`personalityName: summary` (falling back to the render call's own `names`,
then to no label), with no facts section at all, and `usedSummary: true`. A
doc with no `userTurn` still takes the pre-existing verbatim fallback and
ignores any summary — unchanged from slice A.

**The attribution skip.** `stampArchiveRenderMode`'s fact-assignment loop
skips any doc carrying a summary before assigning it linked facts, so a
summarized note always stamps `linkedFacts: []`. The fact stays unassigned —
picked up by the next relevant unsummarized memory that links it, or, if none
does, left in the separate `<facts>` block. D10's dedup keys on rendered ids
only, so nothing is dropped twice — `dropFactsCoveredByArchive` needs no
change.

**`/memory view`.** `MemoryItemSchema` gains `assistantSummary` and
`summaryStatus` (both nullable optional — list/search routes are not
widened). `api-gateway`'s `memorySingle.ts` `transformMemory` passes both
through (the route's `findFirst` has no `select`, so the columns are already
on the row). `bot-client`'s `buildDetailEmbed` adds a non-inline Summary
field, shown only when the summary is a non-empty string; `summaryStatus`
never renders — it exists for owner-side API debugging only.

**Telemetry.** Two counters, at two different sites, for two different
questions. `summaryNotes` rides `ArchiveRenderSummary`
(`MemoryNoteSplitRender.ts`, aggregated in `MemoryFormatter.ts`) — how many
notes in THIS render used a summary. `refreshEnqueued` is its own log line
from `factRetrievalHelper.ts`, at stamp time — how many rows this retrieval
just queued for summarization. They are not threaded together: the enqueue
happens before the render summary is even built, so joining them would be
pure ceremony.

## Commitment facts (amendment 4)

The render pilot's D10 amendment adds the commitment class to extraction. The
owner ruled it **prompt-level only**: no `fact_type` column, no change to
`extractedFactSchema`, no change to salience-scoring code. A fact row carries a
tier and a salience and nothing reads a type, so a column would be write-only
storage. The class therefore lives in the extraction prompt's own definition of
durable, and every downstream path — `formatSingleFact`,
`dropFactsCoveredByArchive`, the split render — treats a commitment fact like
any other fact, unchanged.

The prompt change is one exclusion bullet. `buildExtractionPrompt` previously
excluded "facts about the assistant or the AI itself", which forbade every
character-side commitment by construction. That bullet still excludes facts
about the assistant itself (nature, backstory, model, feelings) and carves
commitments out of that ban — a promise, a standing decision, an agreed form
of address, or advice the assistant gave — with worked examples that keep the
literal `{assistant}`
placeholder as the subject, so the render resolves it to the personality name
through `replacePromptPlaceholders` — the AUTHORING personality's name when the
fact's `personalityId` differs from the responder's under shared LTM
(MEM-ARCH-032; `another character` when no name is stored), the responder's
own otherwise. The durable-fact definition line names
commitments as a member and the salience line suggests 0.6–0.8 for one. The
other exclusions are unchanged: a time-bound plan ("dinner tonight") is still
not a commitment fact; a standing promise is.

Measurement is the eval corpus, not a unit gate. `extraction-goldens.json`
gains a `commitment` category of six goldens — a promise, an agreed form of
address, advice, a standing decision, a one-off assistant action that must
extract nothing, and a durable-sounding backstory fact about the assistant
itself (no commitment attached) that must also extract nothing. The TASK-950
relationship-fact widening then added a welcomed-form-of-address golden and a
rejected-name negative to this category, and a separate `relationship`
category — an embraced running joke and the assistant's standing disposition
toward the user. The number
this moves against is the pilot's render-level gate
"missing a commitment the character made": 46.5% of rows on the F arm (linked
facts) and 26.5% on S. The eval is manual and paid (`pnpm eval:extraction`); no
baseline JSON changes with this amendment.

## Slice C1 — the retrieval stamp

**Why**: design D5's hot-first backfill orders a pre-warm sweep by how
recently and how often a row was retrieved, and no retrieval signal existed
anywhere in the schema — nothing recorded that a memory had ever been
returned. The owner's ruling was to stamp retrievals rather than infer them.

**What**: two additive `memories` columns — `last_retrieved_at` (nullable
timestamp) and `retrieval_count` (integer, default 0) — written by
`PgvectorMemoryAdapter.stampRetrieval`, called from `queryMemories` on the
final document list after sibling expansion, when the query counts as a
retrieval (`options.recordRetrieval !== false`). Chunk siblings are stamped
too — they were returned.

The channel-scoped waterfall stamps once on the deduplicated union of its
two passes: `queryMemoriesWithChannelScoping` runs both passes with
`recordRetrieval: false` so neither inner pass stamps on its own — a chunk
sibling can straddle both passes' independent sibling expansions, and
stamping per-pass would double-count it — then stamps once itself, after the
waterfall returns, on the deduplicated id set of the combined results. A
read-only measurement, such as the eval harness's `denseArm`, also passes
`recordRetrieval: false`: it queries the live, prod-synced store to score
retrieval quality, and a measurement must not count as a retrieval.

**How it stays safe**: raw SQL, because `memories` is sync-tracked and
reconciled by last-write-wins on `updated_at`; a Prisma client-level write
would bump `@updatedAt` on every retrieval and let the retrieving environment
clobber the other's edits. The write is fire-and-forget with a `.catch` — it
is on the reply path, and a stamp is never worth a reply's latency or a
failed retrieval. A stamp failure logs at `warn` at most once per hour and at
`debug` otherwise, and no throw from the stamp — rejected or synchronous —
can reach the retrieval. Both columns join `MEMORIES_SYNC_COLUMNS` and
`last_retrieved_at` joins the `memories` `timestampColumns`, because the
schema guard (`syncValidation.component.test.ts`) requires every live
column to be enumerated somewhere. Slice C2 reads these columns to build the
frequency-ordered pre-warm sweep and the ≥95% flip-gate report.

The two columns are also listed in the `memories` sync config's
`excludeColumns`, so neither value crosses the dev↔prod sync itself:
retrieval frequency is environment-local — dev and prod serve different
traffic — and a full-row last-write-wins copy would otherwise overwrite one
environment's accumulated retrieval signal with the other's.

## Slice C2 — the sweep and the gate

**Why**: design D5's hot-first pre-warm needs to run BEFORE a personality
flips to split-render summaries — flipping cold turns every retrieval into a
lazy-fill enqueue-then-render-verbatim-this-turn cycle, so the operator wants
most of a personality's frequently-retrieved memories already summarized
before flipping `archiveSplitRenderPersonalities`. `pnpm ops memory:summarize`
is that pre-warm sweep plus the report that tells the operator when a
personality is ready.

**The eligibility predicate and its ai-worker twin.** `ELIGIBLE_PREDICATE`
(`packages/tooling/src/memory/summarize-sweep-sql.ts`) is a deliberate twin of
`summaryRefreshEligible` in `services/ai-worker/src/utils/memoryUtils.ts` —
same non-chunk / null-or-failed / stale-done-or-dead shape — but the version
arm is NOT byte-identical. The ai-worker twin treats any
`summary_prompt_version !== current` as stale (so it re-admits both an older
AND a newer prompt version than the one it knows about); the sweep predicate
uses `<` instead, admitting only rows STALE relative to the current version.
That divergence is deliberate: a sweep enqueueing a row stamped by a NEWER
prompt version than the sweep's own build would re-bill a summary that is
already current under the newer prompt — the retrieval path can afford `!==`
because it re-enqueues one row at a time as a side effect of being read, but
a bulk sweep must not systematically re-bill ahead of a code rollout.

**Hot ordering, and the cold tail.** The hot selection
(`buildSelectionSql('hot')`) orders by `retrieval_count DESC, last_retrieved_at
DESC` — the two columns slice C1 added — so the sweep spends its enqueue
budget on the rows most likely to be retrieved again before the flip. Cold
rows (rarely or never retrieved) are swept only behind `--include-cold`, using
the REMAINING budget after hot selection fills its share of `--limit`; a plain
run never touches cold rows at all.

**The estimate.** `estimateInputTokens` sums, per selected row,
`SUMMARIZER_PROMPT_OVERHEAD_TOKENS` (705 — measured by calling
`buildSummarizerPrompt` with every string field empty and `referenced: null`,
counted with common-types' `countTextTokens`; this number moves whenever the
summarizer prompt text changes, and it is a spend-check estimate, not a
billing figure) plus the row's content length converted to tokens
(`content_chars / CHARS_PER_TOKEN`) and inflated by `CONTENT_TOKEN_INFLATION`
(1.3, for the summarizer's own template wrapping). The estimate prints before
any enqueue call, and `--dry-run` (alias `--estimate`) enqueues nothing at
all — the operator can see the projected spend and the gate without touching
the queue or the row.

**The report.** Alongside the estimate, the sweep prints the personality's
summarized share over the window (`done_current / retrieved_in_window`) as the
95% flip gate, the fact-coverage share (per §8.5 amendment 6 — how much of the
retrieved window is also covered by a live, non-forgotten fact), and dead rows
grouped by `summary_last_error` (a `VARCHAR(40)` error CLASS, never free text).
Every printed line is a count or an id — never memory or summary content.

**The batched pending stamp.** `PENDING_STAMP_SQL` is the sweep's twin of
`ArchiveSummaryTrigger.enqueue`'s single-row stamp: `done` and `dead` stay
terminal and are never re-admitted by the stamp itself. The sweep batches it
over an array of ids (200 per statement) rather than one row per call, since a
sweep can touch thousands of rows in one run; the trigger stays per-row
because it fires once per stored memory.

**Job options mirror the live queue.** Sweep jobs carry `SWEEP_JOB_OPTIONS` —
`attempts`, `backoff`, `removeOnComplete`, and `removeOnFail` copied from
`services/ai-worker/src/jobs/archiveSummarySetup.ts`'s `defaultJobOptions` —
because the inspector `Queue` instance this command constructs applies no
`defaultJobOptions` of its own, and BullMQ's options apply client-side per
`Queue` instance rather than server-side per named queue.

**The sweep honors the enqueue kill switch.** `archiveSummaryEnqueueEnabled`
is the design's job-creation switch, and the sweep enqueues jobs directly
through the inspector `Queue` rather than through
`ArchiveSummaryTrigger.enqueue` — so it reads the switch itself, after
printing the report and switches, and aborts before `enqueueSelected` when
the switch reads `false`. `--force` bypasses only the prod confirmation
prompt (§ below), never this switch — it is the owner's kill switch, not a
run confirmation. When settings are unavailable, the switch reads as `null`
and the sweep proceeds (fail OPEN), matching the runtime's own fail-open
reading of an unavailable settings bag.

**The report's `done` split.** What was a single `done_stale` bucket is now
`done_older` (`summary_prompt_version < current` — re-sweepable under
`ELIGIBLE_PREDICATE`) and `done_newer` (`summary_prompt_version > current` — a
future prompt version this sweep must not re-bill, per the eligibility
predicate's own `<` divergence above).

**The command itself never writes settings.** It reads them through
`SystemSettingsService` (read-only) and reports whether the gate is READY.
The flip is performed by slice C3's promotion sweep (below); the operator's
manual override is the opt-out list, not a hand-written entry.

## Slice C3 — auto-promotion at the gate

**Why**: the operator does not want to hand-list every character they talk to.
The gate is already computed per personality, so the flip can follow it.
Promotion is ONE atomic step across two writes, the split-render list and the
recent-days digest list; the digest list promotes on the same signal (spend
accepted: at most 12 digest generations a day per newly listed active pair).
The sweep writes no setting on the character itself: how a character's older
replies render is the `sameChannelRenderMode` cascade setting, which promotion
leaves alone.

**Where it lives.** ai-worker cannot write system settings and has no Discord
client, so the sweep is a gateway admin route,
`POST /api/admin/memory-archive/promote` (`services/api-gateway/src/routes/admin/memoryArchivePromote.ts`
→ `runArchivePromotion` in `services/api-gateway/src/services/archivePromotion.ts`),
and a bot-client interval scheduler
(`services/bot-client/src/services/ArchivePromotionScheduler.ts`, six-hourly,
60 s after boot) that calls it through the generated `OwnerClient` and posts an
owner-channel embed only when something was promoted — silent on a no-op, a
failure embed on an error.

**The gate, shared.** `FLIP_GATE_TARGET`, `summarizedShare` and
`SUMMARY_COVERAGE_WINDOW_DAYS` moved to
`packages/common-types/src/utils/summaryCoverage.ts`; the tooling report imports
them back, so the threshold and the formula exist once. The gateway's grouped
SQL (`archivePromotionSql.ts`) mirrors `WINDOW_COUNTS_SQL`'s
`retrieved_in_window` / `done_current` arms over every personality at once,
bounded at 1000 rows.

**The write.** A candidate is READY (share ≥ the gate over the 30-day window;
a zero denominator is never ready), its slug is not on
`archivePromotionOptOutPersonalities` (new registry list), and it is not
already fully converged — slug on BOTH
render lists; a partial match (say, split-listed but not digest-listed) is
still a candidate, for its missing append only. Per candidate, one
transaction: re-read the settings singleton, append the slug to
`archiveSplitRenderPersonalities` and `recentDaysDigestPersonalities` (each only
if absent) under the optimistic `updatedAt` guard the admin-settings handler
uses, then confirm the personality row still exists. A missing row rolls the
list appends back (MEM-ARCH-036). After the batch the lists are invalidated
(`invalidateKeys`) — in a `finally`, so candidates that committed before a
later one threw still reach every reader. Kill switch:
`archivePromotionEnabled` (registry boolean, fallback ON by owner ruling). A
`dryRun` body flag reports candidates without writing. Demotion stays manual.

The per-character switches (`characterMemorySwitches`) also bear on this write.
An explicit condensed-memories `off` opts the character out of promotion, as the
opt-out list does, so neither render list is appended. A present but malformed
switch map refuses every promotion write, because it may hold a lost `off`.

Whether a character gets the recent-days recap is decided in this order: its own
explicit choice in `characterMemorySwitches`, then
`recentDaysDigestForEveryone`, then `recentDaysDigestPersonalities`, otherwise
off. `recentDaysDigestEnabled` sits above all of these.
