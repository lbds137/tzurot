# Epic: Identity & Provisioning Hardening

> **Status**: Active Epic. Phase 1 shipped 2026-04-14 (PR #803, beta.97).
> Phase 2 shipped 2026-04-15 (PRs #807, #808 — provisioning choke point +
> review follow-ups, in beta.98). Phase 3 shipped 2026-04-16 (PR #814 —
> PersonaResolver now strictly read-only). Phase 4 shipped 2026-04-16
> (PR #816 — killed the discord:XXXX dual-tier format). Phase 5 shipped
> 2026-04-16 (this PR — DB-level invariants; NOT NULL deferred to 5b).
> Phase 5b (NOT NULL + shell redesign) and Phase 6 (integration tests) queued.
>
> **Type**: Living document. Update after each phase with outcomes, design
> decisions, and next-phase entry points. This is the source of truth for
> epic-level narrative — the backlog surfaces (`planning/`, `tracker/`) track structure, this tracks rationale.

## Why this epic exists

On 2026-04-14, a production incident surfaced: a new user interacting with
`@baphomet` in a multi-user channel was entirely missing from the system
prompt's `<participants>` section. The AI conflated them with the bot
operator (who was also in the channel), leading to identity confusion in
an emotionally sensitive exchange.

**Root cause chain** (diagnosed during the same session):

1. Refactor `c88ae5b7` (2025-12-20, "centralize user creation through
   UserService") routed api-gateway HTTP-route user creation through
   `UserService.getOrCreateUser(discordId, username, ...)`. The wrapper
   `getOrCreateInternalUser(discordUserId)` — which has no access to the
   real Discord username — passed `discordUserId` as BOTH the ID AND the
   username argument.
2. `UserService.createUserWithDefaultPersona` baked that value into
   `Persona.name`, `Persona.preferredName`, and `Persona.content=""`.
3. Later, `runMaintenanceTasks` upgraded `User.username` to the real
   Discord username, but Persona fields were never touched.
4. When the user sent a message, `MemoryRetriever.getAllParticipantPersonas`
   silently dropped them via the `personaData.content.length > 0` gate,
   leaving no identity signal in the prompt.
5. AI fell back to content-pattern heuristics for identity → confusion.

Undetected for ~4 months (14 users affected, 6% hit rate — only users
who hit api-gateway routes before their first Discord interaction).

## Scope of the epic

The tactical fix shipped in Phase 1 addresses the immediate regression.
The rest of the epic addresses the **structural conditions** that made
this bug possible and went-undetected:

- Three services independently own user provisioning (`UserService`,
  `PersonaResolver`, `api-gateway`), each with slight divergence.
- Repair-on-read (`runMaintenanceTasks`, `backfillDefaultPersona`) patches
  write-time bugs after the fact rather than preventing them at write time.
- Deterministic UUIDs create "ghost" records where a UUID can be valid
  without a DB row behind it.
- Dual-tier personaId resolution (`UUID` vs. `discord:XXXX`) in extended
  context adds ambient complexity.
- No integration test catches the specific refactor class that broke here
  (end-to-end: user first hits HTTP route → later interacts via Discord →
  check system prompt correctness).

## Phases

### Phase 1 — Tactical heal ✅ (PR #803, shipped in beta.97)

- `UserService.getOrCreateUserShell`: new method for User-only creation
  on HTTP routes without username context. Persona is backfilled later
  when bot-client interacts with real username.
- `api-gateway/userHelpers.ts:getOrCreateInternalUser` switched to shell
  method; no more snowflake-as-username.
- `MemoryRetriever.getAllParticipantPersonas`: empty content no longer
  drops participants; only truly-null persona records are excluded.
- One-off migration `scripts/migrations/heal-persona-snowflake-names.ts`
  (deleted post-run) healed 14 affected users in dev + prod.

**Outcome**: 0/226 personas have snowflake `name` or `preferredName`
post-migration. Bug path closed. Next-interaction auto-heal works via
existing `runMaintenanceTasks`.

**PR #804 follow-ups** (also shipped in beta.97):

- Drop `userCache.set` from shell path (singleton-hazard prevention)
- DRY'd `P2002` race recovery into `fetchExistingUserAfterRace` helper

### Phase 2 — Unify user provisioning ✅ (shipped 2026-04-15)

**Goal**: Single choke point for user creation. No direct
`prisma.user.create` outside `UserService`. All callers use one of the
two documented entry points (`getOrCreateUser` full, `getOrCreateUserShell`
HTTP).

Shipped:

- Scope expansion: discovered 13 more `resolveUserIdOrSendError` callers
  across 9 route files (the Phase 1 audit missed them). All migrated to
  `userService.getOrCreateUserShell(discordUserId)` inline.
- Deleted `services/api-gateway/src/utils/routeHelpers.ts` and its test
  (the 400-for-bot branch was defensive-only — HTTP routes aren't
  bot-accessible in practice).
- `UserService.getOrCreateUser` return type changed from
  `Promise<string | null>` to `Promise<ProvisionedUser | null>` where
  `ProvisionedUser = { userId: string; defaultPersonaId: string }`. The
  non-null `defaultPersonaId` is a structural assertion that the user is
  fully provisioned (both User and Persona rows exist).
- `runMaintenanceTasks` and `backfillDefaultPersona` now return the
  effective `defaultPersonaId` instead of `void`, so a cold-path
  `getOrCreateUser` call can propagate the authoritative id even when
  backfill just-ran or short-circuited-because-already-backfilled.
- ESLint `no-restricted-syntax` rule bans direct
  `prisma.user.{create,upsert,createMany}` and
  `prisma.persona.{create,upsert,createMany}` outside `UserService.ts`
  and `persona/crud.ts`. Test files exempted via existing glob ignores.
  Verified the rule fires on synthetic violations and does NOT false-
  positive on `mockPrisma.user.create.mockResolvedValue(...)` (the mock
  access is a property chain, not a CallExpression ending in `.create`).
- Three bot-client consumers updated for the new return shape:
  `UserContextResolver`, `ReferenceEnrichmentService`, `MentionResolver`.
- `getOrCreateUsersInBatch` internally extracts `.userId` from the new
  shape; external `Map<string, string>` contract unchanged.

Scope that shrank: the original "~1 week" estimate assumed a larger
surface. Council review (Gemini 3.1 Pro) right-sized the scope: structural
type over branded, ESLint over dep-cruiser, tests exempted entirely.
Actual shipped in ~2-3 hours.

### Phase 3 — Eliminate `PersonaResolver.setUserDefault` side effect ✅ (PR #814, shipped 2026-04-16)

**Goal**: Resolution is read-only. Side effects happen at request boundary.

Shipped:

- `PersonaResolver.resolveFresh` is strictly read-only. The `await setUserDefault(...)` mid-resolution write is gone; transient resolution picks the first owned persona and returns it without persistence.
- `setUserDefault` private method deleted (no remaining callers).
- Three-tier observability added: `warn` on transient-first-owned, `error` on dangling `defaultPersonaId`, `error` on no-personas-at-all.
- Top-of-file JSDoc rewritten around the read-only contract; stale "lazy initialization" claim removed.
- Stale Phase-3 reference comment removed from `UserContextResolver.ts`.
- Three new tests: transient-no-mutation, dangling-defaultPersonaId, no-personas-with-error-log. Obsolete "auto-default persistence error handling" describe block deleted.
- `loadPersonalityOverride` helper extracted to keep `resolveFresh` under the 100-line ESLint limit.

Scope: council pressure-test shrank the estimate from ~3 days to ~60 LOC. Original design (extract `ensureDefaultPersona()` as a new method on PersonaResolver) was rejected by council in favor of A-prime (delete the write entirely; UserService already owns provisioning). See D6 below.

Paired with PR #813 (db-sync user-preference FK deferral): `unprovisionedDefault_hasOwnedPersonas` on dev went from 117 → 0 after sync, so the new `warn` log fires ~0 times in steady state.

### Phase 4 — Kill `discord:XXXX` dual-tier format (~3 days)

**Goal**: PersonaId is always a UUID. No placeholder strings in memory.

- Resolve extended context participants to UUIDs at fetch time, not
  resolve time
- If a user can't be resolved, exclude them from extended context (don't
  carry a placeholder)
- Remove `resolveToUuid`'s `discord:` branch after migration window

### Phase 5 — DB-level invariants ✅ (shipped 2026-04-16)

Shipped in a single migration (`20260416164756_identity_epic_phase_5_db_invariants`):

- **FK constraint `SetNull → Restrict`** on `User.defaultPersona`. Deleting a persona that's someone's default now fails loud at the DB level instead of silently nulling the reference. App-layer guard at `services/api-gateway/src/routes/user/persona/crud.ts:254` already blocks self-default-deletion — Restrict is the belt-and-suspenders safety net.
- **Unique `(ownerId, name)` on Persona**. Two personas with the same name for the same owner becomes a constraint violation. **Case-sensitive** (Postgres default) — `"Alice"` and `"alice"` for the same owner count as distinct. Intentional: zero collisions in prod, and no app-layer case-insensitive matching exists today. If a future UX need emerges for case-insensitive lookup/dedup, a functional index on `LOWER(name)` is a clean follow-up.
- **CHECK constraint `personas_name_non_empty`**: `LENGTH(TRIM(name)) > 0`. Rejects empty or whitespace-only names at the DB level.
- **CHECK constraint `personas_name_not_snowflake`**: `name !~ '^\d{17,19}$'`. DB-level tripwire for the Phase 1 bug class — if any future refactor accidentally wires `name = discordUserId`, the DB rejects it. Drift-ignore patterns added to `prisma/drift-ignore.json` so future `db:safe-migrate` runs don't try to drop the CHECKs.

Empirical pre-flight verified both envs clean across all three invariants (0 null defaults, 0 dangling refs, 0 duplicate names) across 227 users / 234 personas.

**Deferred — NOT NULL on `User.defaultPersonaId`**: initial Phase 5 draft proposed this, but `getOrCreateUserShell` intentionally creates users with null default (persona backfills on first bot-client interaction). Making it NOT NULL requires redesigning shell creation atomically with a placeholder persona, plus extending `runMaintenanceTasks` to rename the placeholder when the real username arrives. That's its own ~150-250 LOC change — Phase 5b tracked as TASK-1471.

### Phase 6 — Integration test coverage for refactor class (~2 days)

**Goal**: The `c88ae5b7` class of regression fails loudly in tests.

- End-to-end test: user hits HTTP route → later Discord interaction →
  assert `<participants>` correctness in generated prompt
- Test fixture for "new user via HTTP first" vs. "new user via Discord
  first" paths
- Contract test between `UserService.getOrCreateUser` callers and
  Persona assumptions downstream

## Cross-cutting principles (apply to every phase)

- **CPD reduction bundled in** — opportunistic CPD cleanup in files the
  epic touches. Not chasing CPD standalone, but not leaving duplicates
  behind.
- **ADR when an architectural choice is made** — new template at
  `docs/reference/templates/adr-template.md`. Any time a Phase introduces
  a pattern that shapes future code (e.g., "all provisioning goes through
  X"), write an ADR.
- **Council review before each phase starts** — pressure-test the specific
  phase's design choices before locking them in. Vision + TTS + persona
  fixes in beta.97 all benefited from council pressure-testing at the
  plan stage.

## Decisions made so far

### D1 (Phase 1) — Shell vs. full creation split

**Chose**: Two distinct `UserService` methods (`getOrCreateUserShell`
vs. `getOrCreateUser`) rather than a nullable `username` parameter on
a single method.

**Rationale**: Nullable-parameter flavor hides the semantic difference.
Two methods with different signatures prevent the original bug from
re-occurring via a `null`-passed-as-username path. Compile-time
enforcement of intent.

### D2 (Phase 1) — Heal via one-off migration, not read-time repair

**Chose**: Script ran once against dev+prod, then deleted from repo
per `07-documentation.md` lifecycle rule.

**Rationale**: 14 users is a bounded set. A read-time repair path
would add another `runMaintenanceTasks`-style patch that runs forever
on every user lookup, which is exactly the architectural debt this
epic is trying to reduce. One-off migration + confidence the bug path
is closed is cleaner.

### D3 (Phase 1) — Empty-content participant included, not dropped

**Chose**: `MemoryRetriever.getAllParticipantPersonas` now includes
participants whose persona has empty `content`, logging a `warn` for
visibility.

**Rationale**: Identity (name, pronouns, guild info) is valuable to
the LLM even without a bio. The silent drop was masking identity gaps.
Fail loud, don't fail silent.

### D4 (Phase 2) — Structural `ProvisionedUser`, not branded

**Chose**: `interface ProvisionedUser { userId: string; defaultPersonaId: string }`
— a plain structural type, not a branded nominal type.

**Rationale**: Council (Gemini 3.1 Pro) pushed back on the initial
branded-type proposal: the value of a brand is enforcing that "only code
that checked X can produce Y". But here the producer IS `UserService` —
the ESLint rule plus the two-method split already enforces that. A brand
would just add ceremony (`asProvisionedUser(...)` helpers) without
preventing any additional mistake. Structural typing plus the non-null
`defaultPersonaId` field is load-bearing enough.

### D5 (Phase 2) — ESLint rule + test-file exemption, not depcruise

**Chose**: `no-restricted-syntax` with AST selector matching
`X.user.create(...)` / `X.persona.create(...)` patterns. Test files
exempted via the existing `*.test.ts` glob ignore.

**Rationale**: Dep-cruiser operates on import graphs and would require
inventing an "only these files may import PrismaClient.UserCreate" which
doesn't map cleanly to how Prisma's client works (every Prisma-using
file imports the full client). An AST rule catches the actual misuse
pattern (the call-site) rather than approximating via imports. Test files
are exempted entirely per council recommendation: tests are "omnipotent
DB admins" for fixture setup, and gating test fixtures through UserService
would force integration tests to go through a cache layer and race-
protection logic they don't need.

**Known limitation — aliasing bypass**: the syntactic AST pattern does
NOT catch variable aliasing:

```ts
const userTable = prisma.user;
await userTable.create({ ... });              // NOT flagged

const { user } = prisma;
await user.create({ ... });                   // NOT flagged
```

Full type-flow analysis would be needed for exhaustive coverage. In
practice nobody destructures `prisma.user` or aliases it in this
codebase, so the syntactic rule is a strong first line of defense. If
the pattern ever appears in a PR, catch it in review; if it becomes
common, extend with a dependency-cruiser rule that looks at the
import-level pattern (e.g., banning indirect access through local
aliases of Prisma client substructures). The ESLint rule's inline
comment in `eslint.config.js` documents this gap so grep-auditors
don't assume it's comprehensive.

### D6 (Phase 3) — Delete the write, don't extract a new method

**Chose**: Remove the `setUserDefault` call from `resolveFresh` entirely
and rely on `UserService.backfillDefaultPersona` (already existing) to
heal the user on the next interaction. Did NOT extract a new
`ensureDefaultPersona` method on `PersonaResolver`.

**Rationale**: Council (Opus 4.6) called out a framing trap in the
original proposal: treating "resolve a persona for a user" and "ensure
a user's default persona is persisted" as the same operation. They
should be separate — resolution is a read; provisioning is a
lifecycle event that already has a home in UserService. Extracting
`ensureDefaultPersona` would duplicate `backfillDefaultPersona` and
preserve the wrong mental model ("resolution might need to write"),
creating gravitational pull for future callers to opt in to "just in
case" mutation.

**Key empirical input**: pre-flight SQL survey showed 117/227 dev users
and 1/227 prod users in the "owned personas but null defaultPersonaId"
state — proving the Priority 3 branch was not dead code. But the warn
log (read-only resolution) serves the need equally well; the persist
was never the correctness-critical part. After PR #813 (db-sync
user-preference FK deferral), dev dropped to 0/227, so the warn log
fires ~0 times in steady state.

**Also discovered during Phase 3 pre-flight**: `createUserWithDefaultPersona`
is wrapped in a single Prisma `$transaction` (UserService.ts:456), so
partial-failure gaps are already prevented at the provisioning layer.
Phase 3 doesn't need defense-in-depth for that case.

**Reference PR**: #814.

## Related backlog items

- Singleton-hazard guard for `UserService` cache (if ever promoted to
  singleton, revisit the shell-path cache omission) — TASK-1472
- `ForeignKeyReconciler.reconcileFkColumn` cross-swap edge case when
  `comparison === 'same' && devValue !== prodValue` — dormant before
  PR #813, reactivated for `default_persona_id` / `default_llm_config_id`.
  Low-likelihood but worth tracking before Phase 5 tightens the FK
  — TASK-1473 (Inbox entry, 2026-04-16).
- Post-Phase-6 ADR: "integration-test-coverage pattern for refactor
  regressions" — document the testing pattern that emerges from Phase 6
  so future refactors get the same safety net

## References

- Post-mortem: (to be written at `docs/incidents/` when epic completes —
  the Phase 6 integration test is part of the post-mortem prevention
  strategy)
- Tactical fix PR: #803
- Follow-up PR: #804 (quick-win bundle including Phase-1-adjacent cleanup)
- Beta.97 release: `v3.0.0-beta.97`
- Architectural audit that informed the phases: conducted 2026-04-14
  session (not checked in; distilled into this doc's Phase 2+ scope)
