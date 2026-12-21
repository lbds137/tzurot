/**
 * THE retention eligibility predicate (Phase 2, D3/D4).
 *
 * D3 requires exactly ONE definition of "who is purge-eligible", consumed by the
 * preview, the nag, and the purge — so the count an operator reviews can never
 * drift from the set the purge acts on. This module holds it as a composable
 * SQL fragment plus the two shapes the callers need:
 *
 *   - `selectEligibleUsers` — the cohort (preview, nag, breaker)
 *   - `isStillEligibleForPurge` — the single-row form, run INSIDE the deletion
 *     transaction to close the preview→purge TOCTOU window (D4). A user who
 *     became active in between has cleared their unreachable flag or bumped
 *     `last_active_at`, and must not be erased.
 *
 * Both forms evaluate the same fragment, so the re-check cannot disagree with
 * the selection that produced the cohort.
 *
 * Phase 3 adds the sibling NOTIFY predicate (reachable + inactive + not yet
 * warned) in this same module for the same reason: the warning cohort, the
 * in-grace count, and the send-time re-check must share one definition. The
 * two predicates are disjoint by construction — see NOTIFY_CONDITIONS.
 */

import { Prisma } from '@tzurot/common-types/services/prisma';
import { RETENTION_POLICY } from '@tzurot/common-types/constants/retention';

// The policy windows live in common-types (bot-client's notice copy states
// the same numbers); this module remains the single home of the SQL that
// consumes them. Local names keep the fragments readable.
const {
  WINDOW_DAYS: RETENTION_WINDOW_DAYS,
  GRACE_PERIOD_DAYS,
  REMINDER_LEAD_DAYS,
} = RETENTION_POLICY;
/** How many days after the warning the reminder window opens. */
const REMINDER_EARLIEST_AGE_DAYS = GRACE_PERIOD_DAYS - REMINDER_LEAD_DAYS;

/**
 * Why a user is purge-eligible: the two unreachable signals (D13), a
 * warning-notice grace window that expired with no activity (Phase 3), or a
 * bystander-shaped account that never deliberately used the bot (owner call:
 * such rows purge WITHOUT notice — see DELIBERATE_USE).
 */
export type PurgeReason = 'unreachable' | 'account_gone' | 'grace_expired' | 'bystander';

export interface PurgeCohortRow {
  userId: string;
  discordId: string;
  /** Display-only identity token for the operator surfaces (nag embed, CLI). */
  username: string;
  /** Effective inactivity anchor: last_active_at ?? created_at. */
  inactiveSince: Date;
  reason: PurgeReason;
}

interface CohortSqlRow {
  userId: string;
  discordId: string;
  username: string;
  inactiveSince: Date;
  accountGone: boolean;
  unreachable: boolean;
  wasNotified: boolean;
}

/**
 * Evidence the account DELIBERATELY used the bot, as opposed to a bystander
 * row auto-provisioned because someone spoke in a channel the bot could see.
 * The distinction decides notice-vs-silent handling (owner call, prod-measured:
 * 32 of the first notify cohort's 53 were bystander-shaped):
 *
 *   - DELIBERATE + inactive → warning DM + 30-day grace (the notice protects
 *     content someone chose to create with us).
 *   - BYSTANDER + inactive → purge without notice. Their rows are collected
 *     context ABOUT them, there is nothing to export, and a deletion notice
 *     from a bot they never talked to is spam-report surface, not information
 *     (the beta.174 cold-DM class).
 *
 * Any arm's evidence appearing later (they run a command, generate, add a key)
 * also bumps last_active_at, so a bystander who becomes a user exits the
 * window entirely before this fragment ever reclassifies them.
 *
 * The personality_owners arm covers an EXPLICIT co-ownership grant, mirroring
 * findCrossUserReachIds' fourth arm: inert today (the sole writer inserts
 * userId === ownerId, a self-duplicate of the owner_id arm above), but the
 * moment real grants exist, a co-owner who never chatted must not be
 * classified bystander and silently erased — holding a granted character is
 * direct use the activity arms cannot see.
 *
 * The memories arm covers stored memories under a persona the user owns:
 * that is content they chose to create, which is exactly what the notice
 * exists to protect, even when no activity arm fires. Memories with a NULL
 * persona_id (no owner link) and memories under another user's persona do not
 * count.
 *
 * The conversation-history arm covers history rows under a persona the user
 * owns: having talked with a character is using the bot (owner call), so such
 * a user gets the notice rather than a silent purge. History under another
 * user's persona does not count.
 *
 * Both of those arms attribute rows through personas.owner_id, the same join
 * the one-time last-active backfill
 * (`packages/tooling/src/retention/backfill-last-active.ts`) uses for memories
 * and conversation history.
 */
const DELIBERATE_USE = Prisma.sql`(
      u.notify_opted_in_at IS NOT NULL
      OR EXISTS (SELECT 1 FROM usage_logs ul WHERE ul.user_id = u.id)
      OR EXISTS (SELECT 1 FROM personalities p WHERE p.owner_id = u.id)
      OR EXISTS (SELECT 1 FROM personality_owners po WHERE po.user_id = u.id)
      OR EXISTS (SELECT 1 FROM user_api_keys k WHERE k.user_id = u.id)
      OR (SELECT count(*) FROM personas pe WHERE pe.owner_id = u.id) > 1
      OR EXISTS (SELECT 1 FROM memories mm JOIN personas mp ON mp.id = mm.persona_id WHERE mp.owner_id = u.id)
      OR EXISTS (SELECT 1 FROM conversation_history ch JOIN personas cp ON cp.id = ch.persona_id WHERE cp.owner_id = u.id)
)`;

/**
 * The eligibility conditions, over an aliased `users u`.
 *
 * `discord_account_gone_at` (Discord 10013) is an ALTERNATIVE unreachable
 * signal, not a fast-track: it still has to clear the 180-day inactivity bar.
 * D13 sketched a fast-track past that bar, but its stated safety mechanism —
 * a mis-stamped live user self-correcting via the activity clear — did not
 * exist when it was written, and 10013's false-positive rate has never been
 * measured. The clear ships alongside this (see the activity-stamp sites);
 * the fast-track stays unbuilt until the flag has run with a clearer.
 *
 * The bystander arm is gated on never-notified: a served notice makes the
 * 30-day grace floor UNCONDITIONAL. Without the gate, deliberate-use evidence
 * vanishing through a non-user path (a future usage_logs TTL prune, admin
 * cleanup, moderation removal) would purge a mid-grace user early via the
 * bystander arm — mislabeled grace_expired. The gate costs nothing for real
 * bystanders (never deliberate → never notified, since NOTIFY_CONDITIONS
 * requires deliberate use) and turns the cross-module activity-clear
 * assumption into a SQL guarantee.
 */
const ELIGIBILITY_CONDITIONS = Prisma.sql`
      (u.dm_undeliverable_since IS NOT NULL
       OR u.discord_account_gone_at IS NOT NULL
       OR u.retention_notified_at < now() - make_interval(days => ${GRACE_PERIOD_DAYS})
       OR (NOT ${DELIBERATE_USE} AND u.retention_notified_at IS NULL))
  AND COALESCE(u.last_active_at, u.created_at)
        < now() - make_interval(days => ${RETENTION_WINDOW_DAYS})
  AND u.is_superuser = false
  AND u.retention_exempt = false
`;

/**
 * The reachable branch's WARNING predicate (Phase 3): who should receive the
 * first retention notice, which starts the grace clock. Disjoint from the
 * purge cohort by construction — a user with either unreachable stamp can't
 * be DMed, and a non-null retention_notified_at means the warning was already
 * sent (the IS NULL clause is also the cross-run idempotency guard:
 * re-running a notify run resumes exactly where it stopped). See
 * REMIND_CONDITIONS for the second, reminder notice sent partway through the
 * grace window this predicate starts.
 */
const NOTIFY_CONDITIONS = Prisma.sql`
      u.dm_undeliverable_since IS NULL
  AND u.discord_account_gone_at IS NULL
  AND u.retention_notified_at IS NULL
  AND ${DELIBERATE_USE}
  AND COALESCE(u.last_active_at, u.created_at)
        < now() - make_interval(days => ${RETENTION_WINDOW_DAYS})
  AND u.is_superuser = false
  AND u.retention_exempt = false
`;

/**
 * The reachable branch's REMINDER predicate: who should receive the second
 * and last grace-cycle notice, sent REMINDER_LEAD_DAYS before the grace
 * deadline. No DELIBERATE_USE clause and no 180-day inactivity clause is
 * needed here — a non-null retention_notified_at already proves the user
 * passed NOTIFY_CONDITIONS (deliberate use, inactive ≥180d) at warning time,
 * and any activity since then clears retention_notified_at (the activity-stamp
 * sites), which would fail this predicate's IS NOT NULL clause immediately.
 */
const REMIND_CONDITIONS = Prisma.sql`
      u.dm_undeliverable_since IS NULL
  AND u.discord_account_gone_at IS NULL
  AND u.retention_notified_at IS NOT NULL
  AND u.retention_reminded_at IS NULL
  AND u.retention_notified_at <  now() - make_interval(days => ${REMINDER_EARLIEST_AGE_DAYS})
  AND u.retention_notified_at >= now() - make_interval(days => ${GRACE_PERIOD_DAYS})
  AND u.is_superuser = false
  AND u.retention_exempt = false
`;

/**
 * Narrow a `users u` query to a Discord-id allowlist: `null` = unrestricted,
 * and an EMPTY set selects nobody (`= ANY('{}')` matches no row). Callers
 * wrap the predicate in parentheses, so the conjunct binds to the whole
 * predicate regardless of the fragment's internal shape.
 */
function discordIdScope(allowlist: ReadonlySet<string> | null): Prisma.Sql {
  return allowlist === null
    ? Prisma.empty
    : Prisma.sql`AND u.discord_id = ANY(${[...allowlist]}::text[])`;
}

/** Map a raw cohort row to the domain shape. */
function toCohortRow(row: CohortSqlRow): PurgeCohortRow {
  return {
    userId: row.userId,
    discordId: row.discordId,
    username: row.username,
    inactiveSince: row.inactiveSince,
    // Label precedence mirrors signal strength: a gone account beats
    // unreachable, either unreachable stamp beats the two reachable reasons (a
    // user whose notice bounced carries both a grace clock and the stamp the
    // bounce wrote — the stamp is the operative reason), and a served notice
    // beats bystander (grace_expired implies the account was deliberate when
    // warned). That last implication depends on the activity-clear in
    // UserService.getOrCreateUser: any evidence-losing action (deleting a key,
    // character, or persona) is itself authenticated activity, which resets
    // last_active_at AND clears retention_notified_at — so a stale
    // notified-but-no-longer-deliberate row cannot exist. That argument assumes
    // evidence leaves only via the user's own authenticated actions; no code
    // path removes another user's deliberate-use evidence involuntarily (purge
    // re-homing only touches the purged owner's rows).
    reason: row.accountGone
      ? 'account_gone'
      : row.unreachable
        ? 'unreachable'
        : row.wasNotified
          ? 'grace_expired'
          : 'bystander',
  };
}

/**
 * The purge-eligible cohort, oldest-inactive first.
 *
 * Unbounded by design: the cohort IS the answer, and truncating it would
 * under-report the very number the circuit breaker exists to police. The
 * breaker's percentage annotation is what flags an implausibly large result.
 *
 * `allowlist` is the purge scope's narrowing (purgeScope.ts) — required so
 * no caller can forget which environment it is selecting for.
 */
export async function selectEligibleUsers(
  db: Prisma.TransactionClient,
  allowlist: ReadonlySet<string> | null
): Promise<PurgeCohortRow[]> {
  const rows = await db.$queryRaw<CohortSqlRow[]>`
    SELECT u.id AS "userId",
           u.discord_id AS "discordId",
           u.username AS "username",
           COALESCE(u.last_active_at, u.created_at) AS "inactiveSince",
           (u.discord_account_gone_at IS NOT NULL) AS "accountGone",
           (u.dm_undeliverable_since IS NOT NULL) AS "unreachable",
           (u.retention_notified_at IS NOT NULL) AS "wasNotified"
    FROM users u
    WHERE (${ELIGIBILITY_CONDITIONS}) ${discordIdScope(allowlist)}
    ORDER BY COALESCE(u.last_active_at, u.created_at) ASC
  `;
  return rows.map(toCohortRow);
}

/**
 * How many users the predicate currently selects within `allowlist` (the
 * breaker's numerator — narrowed exactly like `selectEligibleUsers`).
 */
export async function countEligibleUsers(
  db: Prisma.TransactionClient,
  allowlist: ReadonlySet<string> | null
): Promise<number> {
  const rows = await db.$queryRaw<{ n: bigint }[]>`
    SELECT count(*) AS n FROM users u WHERE (${ELIGIBILITY_CONDITIONS}) ${discordIdScope(allowlist)}
  `;
  return Number(rows[0]?.n ?? 0);
}

/**
 * Does this ONE user still satisfy the predicate? (D4's TOCTOU re-check.)
 *
 * Call this inside the erasure transaction — evaluating it beforehand would
 * reopen the very window it exists to close. Returns false both for a user who
 * became active and for a user who no longer exists (an already-purged target
 * is not eligible; the caller reports that as idempotent success, not an error).
 */
export async function isStillEligibleForPurge(
  db: Prisma.TransactionClient,
  userId: string
): Promise<boolean> {
  const rows = await db.$queryRaw<{ eligible: boolean }[]>`
    SELECT true AS eligible
    FROM users u
    WHERE u.id = ${userId}::uuid AND ${ELIGIBILITY_CONDITIONS}
  `;
  return rows.length > 0;
}

export interface NotifyCohortRow {
  userId: string;
  discordId: string;
  inactiveSince: Date;
}

/**
 * The reachable-but-inactive cohort awaiting a warning DM, oldest first.
 *
 * Unbounded by design, like selectEligibleUsers: the cohort IS the answer,
 * and truncating it would under-report the number the notify breaker
 * polices. The enqueue path slices it into bounded batches downstream.
 *
 * `allowlist` is OUTBOUND_DM_ALLOWLIST narrowing at the SQL level (the
 * release-blast precedent): out-of-scope users never enter a run, so a dev
 * dry-run can never fabricate grace state about prod-shaped users. `null`
 * means unrestricted (prod).
 */
export async function selectNotifyCohort(
  db: Prisma.TransactionClient,
  allowlist: ReadonlySet<string> | null
): Promise<NotifyCohortRow[]> {
  return db.$queryRaw<NotifyCohortRow[]>`
    SELECT u.id AS "userId",
           u.discord_id AS "discordId",
           COALESCE(u.last_active_at, u.created_at) AS "inactiveSince"
    FROM users u
    WHERE (${NOTIFY_CONDITIONS}) ${discordIdScope(allowlist)}
    ORDER BY COALESCE(u.last_active_at, u.created_at) ASC
  `;
}

/** How many users the notify predicate selects (un-narrowed — reporting). */
export async function countNotifyCohort(db: Prisma.TransactionClient): Promise<number> {
  const rows = await db.$queryRaw<{ n: bigint }[]>`
    SELECT count(*) AS n FROM users u WHERE ${NOTIFY_CONDITIONS}
  `;
  return Number(rows[0]?.n ?? 0);
}

/**
 * How many users are mid-grace: notified, window not yet expired, and STILL
 * reachable. The reachability guards keep this disjoint from the purge cohort:
 * a mid-grace user whose LATER release DM bounces acquires an unreachable
 * stamp (nothing clears retention_notified_at except activity) and becomes
 * purge-eligible via that arm immediately — counting them here too would
 * report the same user as both purgeable-now and still-waiting. Any activity
 * clears retention_notified_at entirely, so every stamp this selects is a
 * live grace clock — no inactivity re-check needed. Superuser/exempt guards
 * kept for consistency with the sibling counts.
 */
export async function countInGrace(db: Prisma.TransactionClient): Promise<number> {
  const rows = await db.$queryRaw<{ n: bigint }[]>`
    SELECT count(*) AS n FROM users u
    WHERE u.retention_notified_at >= now() - make_interval(days => ${GRACE_PERIOD_DAYS})
      AND u.dm_undeliverable_since IS NULL
      AND u.discord_account_gone_at IS NULL
      AND u.is_superuser = false
      AND u.retention_exempt = false
  `;
  return Number(rows[0]?.n ?? 0);
}

/**
 * The send-time re-check (the notify analogue of D4's TOCTOU close): of these
 * users, which are STILL notify-eligible? A user who became active between
 * cohort resolution and the worker picking up the batch must not be DMed a
 * deletion warning. Returns the still-eligible subset of `userIds`.
 */
export async function filterStillNotifyEligible(
  db: Prisma.TransactionClient,
  userIds: string[]
): Promise<Set<string>> {
  if (userIds.length === 0) {
    return new Set();
  }
  const rows = await db.$queryRaw<{ userId: string }[]>`
    SELECT u.id AS "userId"
    FROM users u
    WHERE u.id = ANY(${userIds}::uuid[]) AND ${NOTIFY_CONDITIONS}
  `;
  return new Set(rows.map(r => r.userId));
}

export interface RemindCohortRow {
  userId: string;
  discordId: string;
  /** The warning's send time — anchors the deadline the reminder quotes. */
  notifiedAt: Date;
}

/**
 * The reminder cohort: warned users partway through grace, oldest-warned
 * first. Unbounded by design, like selectNotifyCohort; the enqueue path
 * slices it into bounded batches downstream.
 *
 * `allowlist` is the same OUTBOUND_DM_ALLOWLIST scope as selectNotifyCohort —
 * there is exactly one allowlist for both notice kinds.
 */
export async function selectRemindCohort(
  db: Prisma.TransactionClient,
  allowlist: ReadonlySet<string> | null
): Promise<RemindCohortRow[]> {
  return db.$queryRaw<RemindCohortRow[]>`
    SELECT u.id AS "userId",
           u.discord_id AS "discordId",
           u.retention_notified_at AS "notifiedAt"
    FROM users u
    WHERE (${REMIND_CONDITIONS}) ${discordIdScope(allowlist)}
    ORDER BY u.retention_notified_at ASC
  `;
}

/** How many users the reminder predicate selects (un-narrowed — reporting). */
export async function countRemindCohort(db: Prisma.TransactionClient): Promise<number> {
  const rows = await db.$queryRaw<{ n: bigint }[]>`
    SELECT count(*) AS n FROM users u WHERE ${REMIND_CONDITIONS}
  `;
  return Number(rows[0]?.n ?? 0);
}

/**
 * The send-time re-check for reminders (the notify analogue of
 * filterStillNotifyEligible): of these users, which are STILL
 * reminder-eligible? A user who became active, or was already reminded,
 * between cohort resolution and the worker picking up the batch must not
 * receive a reminder. Returns the still-eligible subset of `userIds`.
 */
export async function filterStillRemindEligible(
  db: Prisma.TransactionClient,
  userIds: string[]
): Promise<Set<string>> {
  if (userIds.length === 0) {
    return new Set();
  }
  const rows = await db.$queryRaw<{ userId: string }[]>`
    SELECT u.id AS "userId"
    FROM users u
    WHERE u.id = ANY(${userIds}::uuid[]) AND ${REMIND_CONDITIONS}
  `;
  return new Set(rows.map(r => r.userId));
}
