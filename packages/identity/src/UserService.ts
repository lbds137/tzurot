/**
 * UserService
 * Manages User records - creates users on first interaction
 *
 * Key behaviors:
 * - Creates users with default personas atomically via a single-statement
 *   CTE (circular-FK bootstrap; see notes inline)
 * - Handles race conditions when multiple requests arrive for same user
 *   (P2002 recovery filtered to users.discord_id)
 * - Upgrades placeholder usernames (shell-created = discordId) to real
 *   Discord usernames on first bot-client interaction, renaming the
 *   placeholder persona in the same maintenance pass
 */

import { isValidDiscordId } from '@tzurot/common-types/constants/discord';
import { DEFAULT_PERSONA_DESCRIPTION } from '@tzurot/common-types/constants/persona';
import { DEFAULT_USER_TIMEZONE } from '@tzurot/common-types/constants/timezone';
import { type PrismaClient, type Prisma } from '@tzurot/common-types/services/prisma';
import {
  generateUserUuid,
  generatePersonaUuid,
} from '@tzurot/common-types/utils/deterministicUuid';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { isBotOwner } from '@tzurot/common-types/utils/ownerMiddleware';
import { TTLCache } from '@tzurot/common-types/utils/TTLCache';

/**
 * User record with fields needed for post-read maintenance checks (superuser
 * promotion, placeholder-username upgrade).
 *
 * `defaultPersonaId` is NOT NULL at both the DB and Prisma-type level; there
 * is no "null default" branch. The earlier `backfillDefaultPersona` path
 * existed to repair users created without a default persona, a class of
 * user that no longer exists in either the schema or the data (verified
 * zero in dev + prod pre-flight before the NOT NULL migration).
 */
interface UserWithMaintenanceFields {
  id: string;
  isSuperuser: boolean;
  username: string;
  defaultPersonaId: string;
}

/**
 * Return shape for {@link UserService.getOrCreateUser}.
 *
 * Structurally asserts that the user is fully provisioned — both the User
 * row AND its default Persona exist. Callers that only need `userId` should
 * destructure `{ userId }` rather than special-casing any field.
 *
 * By bundling `defaultPersonaId` non-null into the return type, this shape
 * moves the "does this user have a persona?" invariant out of read-time repair
 * (runMaintenanceTasks) and into the type system.
 */
export interface ProvisionedUser {
  userId: string;
  defaultPersonaId: string;
}

const logger = createLogger('UserService');

/**
 * Build the placeholder persona name used during shell-user creation. Prefix
 * `"User "` is intentional — the bare Discord snowflake ID would violate the
 * `personas_name_not_snowflake` CHECK constraint. This placeholder is replaced
 * with the user's real Discord username by `runMaintenanceTasks` on their first
 * bot-client interaction.
 *
 * Exported so tests and any direct callers share the same formula without
 * duplicating the "User " prefix literal.
 */
export function buildShellPlaceholderPersonaName(discordId: string): string {
  return `User ${discordId}`;
}

/** Cache TTL: 1 hour - users rarely change, but we want eventual consistency */
const USER_CACHE_TTL_MS = 60 * 60 * 1000;

/** Max cache size: 10,000 users - prevents unbounded memory growth */
const USER_CACHE_MAX_SIZE = 10_000;

export class UserService {
  /**
   * Cache discordId -> ProvisionedUser with TTL to prevent memory leaks.
   *
   * **Only populated by {@link getOrCreateUser}.** The shell path reads from
   * this cache (and returns `.userId`) but never writes, because a shell-only
   * provisioning doesn't guarantee a non-null `defaultPersonaId`.
   *
   * This cache is long-lived: `getOrCreateUserService` shares one `UserService`
   * per `PrismaClient` across each process (both api-gateway and ai-worker).
   * One thing bounds the staleness structurally — only `getOrCreateUser` writes,
   * and only a fully-provisioned `ProvisionedUser`, so a hit never returns
   * incomplete shell data. Everything else is the writers' obligation:
   * **every path that changes a field this shape carries must evict via
   * {@link invalidateUser} (plus the cross-process broadcast)**. Today that is
   * account deletion (`AccountEraserService`) and the set-default-persona route.
   *
   * Do not treat a stale hit here as merely cosmetic. api-gateway's
   * `requireProvisionedUser` stamps `defaultPersonaId` onto the request from
   * this cache, and the set-default-persona route compares its target against
   * that stamp — so an un-evicted entry does not just serve an old value, it
   * short-circuits the write that would have changed it (runtime-confirmed:
   * setting default A, then B, then A again silently skipped the last write).
   *
   * The residual staleness that eviction does not address: a cache hit
   * short-circuits `runMaintenanceTasks` (placeholder-username/persona upgrade,
   * superuser promotion) until the entry's TTL expires.
   */
  private userCache: TTLCache<ProvisionedUser>;

  /**
   * Monotonic counter bumped on every cache invalidation ({@link invalidateUser}
   * / {@link clearCache}). {@link getOrCreateUser} captures it before its DB read
   * and re-checks before writing, so an account deletion that races an in-flight
   * read cannot re-populate the cache with a now-dead userId. See the guard at
   * the `userCache.set` site.
   */
  private cacheGeneration = 0;

  constructor(private prisma: PrismaClient) {
    this.userCache = new TTLCache<ProvisionedUser>({
      ttl: USER_CACHE_TTL_MS,
      maxSize: USER_CACHE_MAX_SIZE,
    });
  }

  /**
   * Get or create a user by Discord ID.
   *
   * Returns a {@link ProvisionedUser} (both `userId` and non-null
   * `defaultPersonaId`) for use in foreign keys. Returns `null` when the
   * caller identifies the subject as a bot, or when `discordId` is not a
   * well-formed snowflake (the shape guard below).
   *
   * @param discordId Discord user ID
   * @param username Discord username (e.g., "alt_hime")
   * @param displayName Discord display name (e.g., "Alt Hime") - falls back to username if not provided
   * @param bio Discord user's profile bio/about me - if provided, used for persona content
   * @param isBot Whether the user is a Discord bot - if true, returns null without creating a record
   */
  async getOrCreateUser(
    discordId: string,
    username: string,
    displayName?: string,
    bio?: string,
    isBot?: boolean
  ): Promise<ProvisionedUser | null> {
    // Skip user creation for bots - they shouldn't have user records or personas
    if (isBot === true) {
      logger.debug({ discordId }, 'Skipping user creation for bot');
      return null;
    }

    // A malformed id must never become a user row. Forwarded-message
    // snapshots stamp UNKNOWN_USER_DISCORD_ID as their author, and one such
    // placeholder was once provisioned as a real prod row through a caller
    // that didn't filter it. Shape-validating at THIS choke point — every
    // app-side user write funnels through here or the batch path below —
    // closes the class regardless of caller discipline. (The orphan sentinel
    // is created by its own bootstrap, not through here.)
    if (!isValidDiscordId(discordId)) {
      logger.warn({ discordId }, 'Refusing to provision a non-snowflake discordId');
      return null;
    }

    // Check cache first
    const cached = this.userCache.get(discordId);
    if (cached !== null) {
      return cached;
    }

    // Capture the invalidation generation BEFORE the DB read. If an account
    // deletion evicts this cache while our read is in flight, the generation
    // moves and the write below is skipped (see the guard there).
    const generationAtRead = this.cacheGeneration;

    try {
      // Try to find existing user
      let user: UserWithMaintenanceFields | null = await this.prisma.user.findUnique({
        where: { discordId },
        select: { id: true, isSuperuser: true, username: true, defaultPersonaId: true },
      });

      // Create if doesn't exist (with race condition handling)
      user ??= await this.createUserWithRaceProtection(discordId, username, displayName, bio);

      // Run maintenance tasks (superuser promotion, placeholder username
      // upgrade) and get the authoritative `defaultPersonaId`. Pass
      // `displayName` so the shell→full upgrade preserves it as
      // `preferredName` (matches the full-path create behavior).
      const defaultPersonaId = await this.runMaintenanceTasks(
        user,
        discordId,
        username,
        displayName
      );

      // Retention tracking: stamp last-active on the provisioning cache-miss
      // path. The 1h cache short-circuits cache-hits above, so this fires at
      // most ~once per user per hour — far finer than the 180-day inactivity
      // window needs, at near-zero write cost. The stamp is non-critical and
      // self-healing (the next cache-miss re-stamps), so a failure must never
      // fail provisioning: swallow + log.
      //
      // RAW UPDATE, not the Prisma client, and deliberately so: `updated_at` has
      // `@updatedAt`, which auto-bumps on ANY client-level update — but
      // DatabaseSyncService uses `users.updated_at` as the dev<->prod
      // last-write-wins conflict resolver (see syncTables.ts). Bumping it
      // ~hourly per active user would make prod rows always "win" and silently
      // clobber dev-only edits on the next sync. `lastActiveAt` is a SEPARATE
      // column precisely to keep retention tracking off `updated_at`'s
      // semantics; a raw UPDATE writes only the retention columns and leaves
      // `updated_at` untouched. A raw UPDATE on a mid-flight-deleted row matches
      // 0 rows without throwing, matching the TOCTOU cache guard below.
      //
      // The same stamp also CLEARS both unreachability flags AND both
      // grace-cycle stamps (the warning clock and the reminder clock):
      // activity is proof of reach, so an active user is never left flagged
      // unreachable, and using the bot mid-grace aborts the reachable-branch
      // purge pipeline entirely — a fresh inactivity spell starts a fresh
      // warning. All five are retention signals maintained together on this
      // one activity seam — the DM-failure paths set the flags, any
      // provisioning clears them (a later failure re-stamps fresh, since the
      // clear resets the first-failure guard).
      // discord_account_gone_at needs this MORE than its sibling, not less: a
      // Discord 10013 is meant to mean "this account no longer exists", so a
      // live user who is here provisioning is the direct disproof, and without
      // the clear a single mis-stamp would flag them permanently.
      try {
        await this.prisma.$executeRaw`
          UPDATE users
          SET last_active_at = NOW(), dm_undeliverable_since = NULL,
              discord_account_gone_at = NULL, retention_notified_at = NULL,
              retention_reminded_at = NULL
          WHERE id = ${user.id}::uuid
        `;
      } catch (stampError) {
        logger.warn({ err: stampError, discordId }, 'Failed to stamp lastActiveAt (non-fatal)');
      }

      const provisioned: ProvisionedUser = { userId: user.id, defaultPersonaId };
      // TOCTOU guard: if the cache was invalidated for anyone between our
      // cache-miss and now, an account deletion may have raced our DB read —
      // the row we read (and `user.id`) could already be dead. Skip the write
      // rather than re-populate a stale mapping that would FK-violate until the
      // 1h TTL. Deliberately coarse (any concurrent invalidation, not just this
      // discordId's, skips the write), but invalidations are rare (deliberate
      // account deletion) and the next call simply re-reads.
      if (this.cacheGeneration === generationAtRead) {
        this.userCache.set(discordId, provisioned);
      }
      return provisioned;
    } catch (error) {
      logger.error({ err: error, discordId }, 'Failed to get/create user');
      throw error;
    }
  }

  /**
   * Evict a user's provisioning-cache entry. Two callers today, both in
   * api-gateway, for the two ways a cached field stops matching the row:
   *
   * - **Account deletion** removes the `users` row, but the cache still maps
   *   this discordId to the now-dead userId — so the next
   *   {@link getOrCreateUser} would return the stale id and any write against
   *   it (e.g. an export_jobs insert) FK-violates.
   * - **Setting a new default persona** changes `defaultPersonaId` on a row the
   *   cache already holds; without eviction the stale value is re-stamped onto
   *   the next request and gates the route's own write (see the cache doc above).
   *
   * This evicts ONE process's cache. Each caller calls this synchronously (its
   * own process), then broadcasts via `UserCacheInvalidationService`; ai-worker
   * subscribes and calls this on the event. api-gateway itself does NOT
   * subscribe — the synchronous call covers its single replica. If api-gateway
   * ever runs multiple replicas, it must subscribe too, or the other replicas'
   * caches stay stale until the TTL.
   *
   * Eviction makes the next {@link getOrCreateUser} re-read the DB — pinned by
   * the `invalidateUser evicts the cache` and `re-reads a changed
   * defaultPersonaId` tests in this module's suite.
   */
  invalidateUser(discordId: string): void {
    this.userCache.delete(discordId);
    this.cacheGeneration++;
  }

  /**
   * Evict EVERY entry in this process's provisioning cache. Backs the
   * cross-process `'all'` invalidation broadcast (bulk admin/migration changes);
   * a single-user delete uses {@link invalidateUser}. Bumps the same generation
   * counter so an in-flight {@link getOrCreateUser} read that races the clear
   * won't re-populate a stale entry.
   */
  clearCache(): void {
    this.userCache.clear();
    this.cacheGeneration++;
  }

  /**
   * Create user with race condition protection
   * If two requests try to create the same user simultaneously, one will fail with P2002.
   * We catch that and fetch the existing user instead.
   */
  private async createUserWithRaceProtection(
    discordId: string,
    username: string,
    displayName?: string,
    bio?: string
  ): Promise<UserWithMaintenanceFields> {
    try {
      return await this.createUserWithDefaultPersona(discordId, username, displayName, bio);
    } catch (error) {
      // The full path's CTE writes User + Persona in a single statement.
      // Filter on `discord_id` explicitly so a P2002 from the
      // persona `(owner_id, name)` unique constraint cannot be mis-classified
      // as a "user already exists" race. In practice the persona UUID+name
      // pair is deterministic per ownerId so this shouldn't fire, but the
      // explicit filter is defense-in-depth.
      if (this.isPrismaUniqueConstraintError(error, 'discord_id')) {
        return this.fetchExistingUserAfterRace(
          discordId,
          { id: true, isSuperuser: true, username: true, defaultPersonaId: true },
          error
        );
      }
      throw error;
    }
  }

  /**
   * Check if an error is a Prisma unique constraint violation (P2002).
   * Uses duck typing to avoid instanceof issues in test environments.
   *
   * Optionally filter to a specific constraint column via `target`. Matches
   * `error.meta.target` at element granularity: if Prisma gives an array
   * (`['owner_id', 'name']`), we check whether the caller's target equals
   * any element; if Prisma gives a string, we check exact equality.
   * Callers that just want "any P2002" pass no target. Callers that need to
   * distinguish between multiple possible unique constraints on a transaction
   * (e.g., shell creation now writes User + Persona, each with its own
   * uniqueness) pass a target to match only the expected constraint.
   *
   * The target parameter is defense-in-depth for the shell-creation transaction
   * (User + Persona written in one tx, each with its own uniqueness).
   * Element-equality (not substring) matching means a future caller passing a
   * short target like `'id'` can't silently false-positive against a longer
   * column name like `'discord_id'`.
   */
  private isPrismaUniqueConstraintError(error: unknown, target?: string): boolean {
    if (
      error === null ||
      typeof error !== 'object' ||
      !('code' in error) ||
      error.code !== 'P2002'
    ) {
      return false;
    }
    if (target === undefined) {
      return true;
    }
    // Prisma P2002 errors include `meta.target` — either a string or array
    // of constraint column names. Compare at element granularity so a short
    // target can't substring-match a longer column name.
    const meta = 'meta' in error ? (error as { meta?: unknown }).meta : undefined;
    if (meta === null || typeof meta !== 'object' || !('target' in meta)) {
      return false;
    }
    const metaTarget = meta.target;
    if (Array.isArray(metaTarget)) {
      return metaTarget.some(t => t === target);
    }
    if (typeof metaTarget === 'string') {
      return metaTarget === target;
    }
    return false;
  }

  /**
   * Recover after a P2002 race — another concurrent request created the user
   * between our findUnique and create. Fetch the now-existing row with the
   * caller's preferred select shape and return it.
   */
  private async fetchExistingUserAfterRace<T extends Prisma.UserSelect>(
    discordId: string,
    select: T,
    cause: unknown
  ): Promise<Prisma.UserGetPayload<{ select: T }>> {
    logger.warn(
      { discordId },
      'Race condition detected during user creation, fetching existing user'
    );
    const existingUser = await this.prisma.user.findUnique({
      where: { discordId },
      select,
    });
    if (existingUser === null) {
      // Shouldn't happen — P2002 means the record exists
      throw new Error(`User not found after P2002 error for discordId: ${discordId}`, { cause });
    }
    return existingUser;
  }

  /**
   * Run maintenance tasks for existing users.
   * Handles promoting the bot owner to superuser and upgrading placeholder
   * usernames (shell-path) to real Discord usernames on first bot-client
   * interaction. These are "read-repair" operations that fix pre-hardening
   * data on access.
   *
   * Returns the effective `defaultPersonaId` — always non-null (DB-enforced).
   */
  private async runMaintenanceTasks(
    user: UserWithMaintenanceFields,
    discordId: string,
    username: string,
    displayName?: string
  ): Promise<string> {
    // Check if existing user should be promoted to superuser
    await this.promoteToSuperuserIfNeeded(user, discordId);

    // defaultPersonaId is structurally NOT NULL, so there is no backfill
    // branch anymore. The legacy repair-on-read path that created
    // personas for users missing a default persona has been removed along
    // with the null column.
    const defaultPersonaId = user.defaultPersonaId;

    // Update placeholder username if we now have a real username.
    // Only updates usernames that exactly match discordId (placeholder pattern).
    // This intentionally does NOT sync changed Discord usernames — we preserve
    // the username from first interaction to maintain historical consistency.
    //
    // Also rename the placeholder persona from `"User {discordId}"` to the real
    // username. The rename uses `updateMany`
    // with an idempotent WHERE predicate so concurrent maintenance calls for
    // the same user don't race — the second call matches zero rows and
    // no-ops. The unique `(ownerId, name)` constraint cannot fire here
    // because the placeholder name is unique per owner by construction, and
    // this is the first time the real username has arrived for this user.
    //
    // `preferredName` uses `displayName ?? username` to match the full-path
    // behavior — a user who only appeared via shell-creation then first
    // interacts via bot-client with a distinct displayName (e.g. username
    // `lbds137`, displayName `LB`) should land with preferredName=`LB`, not
    // `lbds137`. Same formula the deleted `backfillDefaultPersona` used.
    //
    // Intentional gap: `bio` / `content` is NOT propagated here, even when
    // the caller supplies one. The deleted `backfillDefaultPersona`
    // already behaved this way — its `alreadyBackfilled` branch returned
    // without touching content. Discord bios change frequently and users
    // may edit persona content via the web UI between shell-creation and
    // first bot-client interaction; auto-overwriting that edit would be
    // surprising. Content stays managed through explicit persona-edit
    // commands.
    if (user.username === discordId && username !== discordId) {
      const placeholderPersonaName = buildShellPlaceholderPersonaName(discordId);
      const preferredName = displayName ?? username;
      await this.prisma.user.update({
        where: { id: user.id },
        data: { username },
      });
      const renameResult = await this.prisma.persona.updateMany({
        where: { ownerId: user.id, name: placeholderPersonaName },
        data: { name: username, preferredName },
      });
      // `count === 0` is unusual but expected in two cases: a concurrent
      // maintenance call for the same user already renamed the placeholder
      // (the idempotent race), or the user manually renamed the placeholder
      // persona via the API between shell-creation and first bot-client
      // interaction. Log at warn so ops notices if a third cause ever
      // appears (e.g. placeholder prefix drift breaking the WHERE match).
      const logLevel: 'info' | 'warn' = renameResult.count === 0 ? 'warn' : 'info';
      logger[logLevel](
        {
          userId: user.id,
          discordId,
          oldUsername: user.username,
          newUsername: username,
          personasRenamed: renameResult.count,
        },
        'Updated placeholder username and renamed shell placeholder persona'
      );
    }

    return defaultPersonaId;
  }

  /**
   * Promote existing user to superuser if they are the bot owner
   * Handles the case where BOT_OWNER_ID is set after user was created
   */
  private async promoteToSuperuserIfNeeded(
    user: UserWithMaintenanceFields | null,
    discordId: string
  ): Promise<void> {
    if (user && !user.isSuperuser && isBotOwner(discordId)) {
      await this.prisma.user.update({
        where: { id: user.id },
        data: { isSuperuser: true },
      });
      logger.info({ userId: user.id, discordId }, 'Promoted existing user to superuser');
    }
  }

  /**
   * Create a new user with their default persona in a transaction
   */
  private async createUserWithDefaultPersona(
    discordId: string,
    username: string,
    displayName?: string,
    bio?: string
  ): Promise<UserWithMaintenanceFields> {
    const userId = generateUserUuid(discordId);
    const personaId = generatePersonaUuid(username, userId);
    const shouldBeSuperuser = isBotOwner(discordId);
    // A snowflake-shaped username (a nameless job envelope falling back to the
    // Discord ID, or a genuinely all-digit Discord username) would violate the
    // personas_name_not_snowflake CHECK and crash the create. Divert to the
    // shell placeholder instead — users.username keeps the raw value, so when
    // it equals the discordId the runMaintenanceTasks upgrade path later
    // renames the placeholder to the real username, exactly like any other
    // shell-created user.
    const personaName = isValidDiscordId(username)
      ? buildShellPlaceholderPersonaName(username)
      : username;
    // Falls back to personaName (not the raw username) so a diverted
    // snowflake-shaped username displays as the placeholder, never bare digits.
    const personaDisplayName = displayName ?? personaName;
    const personaContent = bio ?? '';

    // Circular-FK bootstrap via single-statement CTE: users.default_persona_id
    // and personas.owner_id reference each other, so neither row can be
    // inserted first through separate statements without deferring constraints.
    await this.prisma.$executeRaw`
      WITH new_persona AS (
        INSERT INTO personas (id, name, preferred_name, description, content, owner_id, updated_at)
        VALUES (
          ${personaId}::uuid,
          ${personaName},
          ${personaDisplayName},
          ${DEFAULT_PERSONA_DESCRIPTION},
          ${personaContent},
          ${userId}::uuid,
          NOW()
        )
        RETURNING id
      ),
      new_user AS (
        INSERT INTO users (id, discord_id, username, is_superuser, default_persona_id, updated_at)
        VALUES (
          ${userId}::uuid,
          ${discordId},
          ${username},
          ${shouldBeSuperuser},
          ${personaId}::uuid,
          NOW()
        )
        RETURNING id
      )
      SELECT 1
    `;

    if (shouldBeSuperuser) {
      logger.info({ userId, discordId }, 'Bot owner auto-promoted to superuser');
    }
    logger.info({ userId, discordId, personaId }, 'Created user with default persona');

    return {
      id: userId,
      isSuperuser: shouldBeSuperuser,
      username,
      defaultPersonaId: personaId,
    };
  }

  /**
   * Get user's timezone preference
   * @param userId User's internal UUID
   * @returns User's timezone (IANA format) or 'UTC' if not set
   */
  async getUserTimezone(userId: string): Promise<string> {
    try {
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { timezone: true },
      });
      return user?.timezone ?? DEFAULT_USER_TIMEZONE;
    } catch (error) {
      logger.error({ err: error }, `Failed to get timezone for user ${userId}`);
      return DEFAULT_USER_TIMEZONE; // Default on error
    }
  }

  /**
   * Get persona name by ID
   * @param personaId Persona UUID
   * @returns Persona name (preferredName if set, otherwise name)
   */
  async getPersonaName(personaId: string): Promise<string | null> {
    try {
      const persona = await this.prisma.persona.findUnique({
        where: { id: personaId },
        select: {
          name: true,
          preferredName: true,
        },
      });

      if (!persona) {
        return null;
      }

      return persona.preferredName ?? persona.name;
    } catch (error) {
      logger.error({ err: error }, `Failed to get persona name for ${personaId}`);
      return null;
    }
  }

  /**
   * Get or create multiple users in batch
   * Used for extended context participants to ensure proper personas exist
   *
   * Filters out:
   * - Bots (isBot: true)
   * - Any non-snowflake discordId — including the forwarded-message
   *   UNKNOWN_USER_DISCORD_ID placeholder ('unknown')
   *
   * @param users - Array of user info from extended context
   * @returns Map of discordId to userId (UUID), excluding filtered users
   */
  async getOrCreateUsersInBatch(
    users: {
      discordId: string;
      username: string;
      displayName?: string;
      isBot: boolean;
    }[]
  ): Promise<Map<string, string>> {
    const result = new Map<string, string>();

    // Filter out bots and any malformed id — shape validation subsumes the
    // UNKNOWN_USER_DISCORD_ID placeholder ('unknown' is not a snowflake) and
    // also catches future placeholder variants at this second entry point.
    const validUsers = users.filter(u => !u.isBot && isValidDiscordId(u.discordId));

    if (validUsers.length === 0) {
      return result;
    }

    // Process in batches of 10 to avoid overwhelming the database
    const BATCH_SIZE = 10;
    for (let i = 0; i < validUsers.length; i += BATCH_SIZE) {
      const batch = validUsers.slice(i, i + BATCH_SIZE);

      // Process batch in parallel
      const batchResults = await Promise.all(
        batch.map(async user => {
          try {
            const provisioned = await this.getOrCreateUser(
              user.discordId,
              user.username,
              user.displayName,
              undefined, // bio
              user.isBot
            );
            // Batch API returns `Map<string, string>` (discordId → userId);
            // `defaultPersonaId` from ProvisionedUser is intentionally dropped
            // here because batch callers only need the userId for foreign-key
            // linking. If a caller ever needs the persona id, they should call
            // `getOrCreateUser` directly rather than widening this batch API.
            return { discordId: user.discordId, userId: provisioned?.userId ?? null };
          } catch (error) {
            // Log but don't fail the entire batch for one user
            logger.warn(
              { err: error, discordId: user.discordId },
              'Failed to get/create user in batch, continuing with others'
            );
            return { discordId: user.discordId, userId: null };
          }
        })
      );

      // Collect successful results
      for (const { discordId, userId } of batchResults) {
        if (userId !== null) {
          result.set(discordId, userId);
        }
      }
    }

    logger.debug(
      { requested: validUsers.length, created: result.size },
      'Batch user creation completed'
    );

    return result;
  }
}

/**
 * Shared UserService per PrismaClient. The provisioning cache lives on the
 * instance, so all callers within a process MUST share one instance for the
 * cache — and its cross-process invalidation (account deletion) — to be
 * coherent. Keyed on the PrismaClient reference; a process has one client, so
 * one UserService. Lifted here from api-gateway so ai-worker's context
 * pipeline shares the same instance the invalidation subscriber evicts.
 */
const userServiceByPrisma = new WeakMap<PrismaClient, UserService>();

export function getOrCreateUserService(prisma: PrismaClient): UserService {
  let service = userServiceByPrisma.get(prisma);
  if (service === undefined) {
    service = new UserService(prisma);
    userServiceByPrisma.set(prisma, service);
  }
  return service;
}
