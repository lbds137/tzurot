/**
 * DenylistCache
 *
 * In-memory cache for denylist entries, optimized for O(1) lookups.
 * Hydrated on startup from the API gateway, then kept in sync
 * via Redis pub/sub invalidation events.
 *
 * Stores mode (BLOCK or MUTE) per entry:
 * - BLOCK: Full deny — bot doesn't respond AND messages filtered from context
 * - MUTE: Soft deny — bot doesn't respond but messages remain in context
 *
 * Five data structures for different scope lookups:
 * - botUsers: Map of user Discord ID → DenylistMode
 * - botGuilds: Map of guild Discord ID → DenylistMode
 * - guildUsers: Map of userId → Map of guildId → DenylistMode
 * - channelUsers: Map of userId → Map of channelId → DenylistMode
 * - personalityUsers: Map of userId → Map of personalityId → DenylistMode
 */

import {
  type DenylistCacheResponse,
  type DenylistMode,
} from '@tzurot/common-types/schemas/api/denylist';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { type DenylistInvalidationEvent } from '@tzurot/cache-invalidation';
import { getServiceClient } from '../utils/gatewayClients.js';

const logger = createLogger('DenylistCache');

/** Default mode for entries that don't specify one (backward compat with hydration) */
const DEFAULT_MODE: DenylistMode = 'BLOCK';

/** Initial backoff delay before retrying a failed gateway hydration */
const HYDRATE_RETRY_INITIAL_MS = 5_000;

/** Maximum backoff delay between gateway hydration retries */
const HYDRATE_RETRY_MAX_MS = 60_000;

export class DenylistCache {
  private botUsers = new Map<string, DenylistMode>();
  private botGuilds = new Map<string, DenylistMode>();
  private guildUsers = new Map<string, Map<string, DenylistMode>>();
  private channelUsers = new Map<string, Map<string, DenylistMode>>();
  private personalityUsers = new Map<string, Map<string, DenylistMode>>();
  private retryTimer: NodeJS.Timeout | null = null;
  private retryDelayMs = HYDRATE_RETRY_INITIAL_MS;
  private stopped = false;
  /** Counter incremented on each hydrate() call to identify the newest attempt */
  private latestAttempt = 0;
  /** Invalidation events buffered while the latest hydrate() attempt is in flight */
  private eventsDuringHydrate: DenylistInvalidationEvent[] | null = null;

  /**
   * Hydrate cache from the API gateway (one attempt per call). Resolves true
   * when this attempt applied a snapshot, false when it failed or was superseded.
   *
   * The first attempt failing leaves the list empty and the bot permissive, so
   * boot is not blocked on the gateway beyond that one attempt. A failed
   * attempt keeps the entries held and retries on a timer (5 s doubling to
   * 60 s) until an attempt succeeds or `stop()` is called. A newer call
   * supersedes one in flight, discarding its result even if it succeeded and
   * the newer one then fails; add and remove events received during an attempt
   * are replayed over its snapshot. `DenylistCache.test.ts` pins these, except
   * an older success followed by a newer failure, which has no test of its own.
   *
   * Note: The gateway endpoint returns up to 10,000 entries (hardcoded limit).
   * At current scale this is more than sufficient, but if the denylist grows
   * significantly, pagination or streaming would be needed.
   */
  async hydrate(): Promise<boolean> {
    this.clearRetryTimer();
    const attempt = ++this.latestAttempt;
    this.eventsDuringHydrate = [];
    try {
      const result = await getServiceClient().getDenylistCache();
      if (attempt !== this.latestAttempt) {
        return false;
      }
      if (!result.ok) {
        throw new Error(`Denylist cache fetch failed: ${result.status} ${result.error}`);
      }
      const bufferedEvents = this.eventsDuringHydrate ?? [];
      this.eventsDuringHydrate = null;
      this.loadEntries(result.data);
      for (const event of bufferedEvents) {
        this.handleEvent(event);
      }
      this.retryDelayMs = HYDRATE_RETRY_INITIAL_MS;
      logger.info(
        {
          botUsers: this.botUsers.size,
          botGuilds: this.botGuilds.size,
          guildUsers: this.guildUsers.size,
          channelUsers: this.channelUsers.size,
          personalityUsers: this.personalityUsers.size,
          replayedEvents: bufferedEvents.length,
        },
        'Hydrated from gateway'
      );
      return true;
    } catch (error) {
      if (attempt !== this.latestAttempt) {
        logger.debug({ err: error }, 'Superseded denylist hydrate failed');
        return false;
      }
      this.eventsDuringHydrate = null;
      const retryInMs = this.stopped ? null : this.retryDelayMs;
      logger.error({ err: error, retryInMs }, 'Failed to hydrate denylist');
      if (retryInMs !== null) {
        this.retryDelayMs = Math.min(retryInMs * 2, HYDRATE_RETRY_MAX_MS);
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          void this.hydrate();
        }, retryInMs);
        this.retryTimer.unref();
      }
      return false;
    }
  }

  /**
   * Stop pending hydration retries (called during shutdown).
   */
  stop(): void {
    this.stopped = true;
    this.clearRetryTimer();
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  /**
   * Load entries from a cache response (used by hydrate and reload)
   */
  private loadEntries(response: DenylistCacheResponse): void {
    // Clear existing data
    this.botUsers.clear();
    this.botGuilds.clear();
    this.guildUsers.clear();
    this.channelUsers.clear();
    this.personalityUsers.clear();

    for (const entry of response.entries) {
      const mode = this.resolveMode(entry.mode);
      this.addEntry(entry.type, entry.discordId, entry.scope, entry.scopeId, mode);
    }
  }

  /**
   * Handle a cache invalidation event from Redis pub/sub
   */
  handleEvent(event: DenylistInvalidationEvent): void {
    this.eventsDuringHydrate?.push(event);
    if (event.type === 'add') {
      const mode = this.resolveMode(event.entry.mode);
      this.addEntry(
        event.entry.type,
        event.entry.discordId,
        event.entry.scope,
        event.entry.scopeId,
        mode
      );
      logger.debug(
        { entityType: event.entry.type, discordId: event.entry.discordId, mode },
        'Added entry from event'
      );
    } else if (event.type === 'remove') {
      this.removeEntry(
        event.entry.type,
        event.entry.discordId,
        event.entry.scope,
        event.entry.scopeId
      );
      logger.debug(
        { entityType: event.entry.type, discordId: event.entry.discordId },
        'Removed entry from event'
      );
    }
    // 'all' events trigger a full re-hydration (handled by caller)
  }

  /**
   * Check if a user or guild is denied bot-wide (both BLOCK and MUTE)
   */
  isBotDenied(userId: string, guildId?: string): boolean {
    if (userId.length > 0 && this.botUsers.has(userId)) {
      return true;
    }
    if (guildId !== undefined && this.botGuilds.has(guildId)) {
      return true;
    }
    return false;
  }

  /**
   * Check if a user is denied within a specific guild (USER+GUILD scope, both modes)
   */
  isUserGuildDenied(userId: string, guildId: string): boolean {
    const guilds = this.guildUsers.get(userId);
    if (guilds === undefined) {
      return false;
    }
    return guilds.has(guildId);
  }

  /**
   * Check if a user is denied for a specific channel (both BLOCK and MUTE).
   *
   * Thread→parent inheritance: a denial on the parent channel also denies the
   * thread. Callers pass `parentChannelId` (null for non-threads); it is
   * required rather than optional so the compiler forces every call site to
   * decide, which is what the interaction path previously got wrong.
   *
   * Either mode on either channel denies. This differs from `isBlocked()`
   * below, which inherits only BLOCK from the parent and lets an explicit
   * MUTE on the thread override a parent BLOCK (MUTE messages still appear in
   * context but the bot won't respond to them). Both rules are pinned by tests
   * in DenylistCache.test.ts.
   */
  isChannelDenied(userId: string, channelId: string, parentChannelId: string | null): boolean {
    const channels = this.channelUsers.get(userId);
    if (channels === undefined) {
      return false;
    }
    if (channels.has(channelId)) {
      return true;
    }
    return parentChannelId !== null && channels.has(parentChannelId);
  }

  /**
   * Check if a user is denied for a specific personality (both BLOCK and MUTE)
   */
  isPersonalityDenied(userId: string, personalityId: string): boolean {
    const personalities = this.personalityUsers.get(userId);
    if (personalities === undefined) {
      return false;
    }
    return personalities.has(personalityId);
  }

  /**
   * Whether a user's personality-scope denial is MUTE mode — the "ignore but
   * keep in context" contract, whose whole point is that the bot never
   * acknowledges the denial. Callers that would otherwise post a visible
   * denial notice must stay silent when this is true. False for BLOCK
   * entries and for users with no entry at all.
   */
  isPersonalityMuted(userId: string, personalityId: string): boolean {
    return this.personalityUsers.get(userId)?.get(personalityId) === 'MUTE';
  }

  /**
   * Check if a user is BLOCK-denied (messages should be filtered from context).
   * Checks all scopes in priority order and returns true if ANY matching entry is BLOCK mode.
   * Used by the context builder to filter messages from extended context.
   */
  // eslint-disable-next-line sonarjs/cognitive-complexity -- Sequential scope checks: bot-user → bot-guild → guild-user → channel-user (+ parent thread) → personality-user
  isBlocked(
    userId: string,
    guildId?: string,
    channelId?: string,
    personalityId?: string,
    parentChannelId?: string
  ): boolean {
    // Check bot-wide user block
    if (userId.length > 0) {
      const userMode = this.botUsers.get(userId);
      if (userMode === 'BLOCK') {
        return true;
      }
    }

    // Check bot-wide guild block
    if (guildId !== undefined) {
      const guildMode = this.botGuilds.get(guildId);
      if (guildMode === 'BLOCK') {
        return true;
      }
    }

    // Check guild-scoped user block
    if (guildId !== undefined) {
      const guildMap = this.guildUsers.get(userId);
      if (guildMap !== undefined) {
        const mode = guildMap.get(guildId);
        if (mode === 'BLOCK') {
          return true;
        }
      }
    }

    // Check channel-scoped user block (with thread→parent inheritance)
    if (channelId !== undefined) {
      const channelMap = this.channelUsers.get(userId);
      if (channelMap !== undefined) {
        const mode = channelMap.get(channelId);
        if (mode === 'BLOCK') {
          return true;
        }
        // Only inherit from parent if thread has NO explicit entry (MUTE overrides parent BLOCK)
        if (mode === undefined && parentChannelId !== undefined) {
          const parentMode = channelMap.get(parentChannelId);
          if (parentMode === 'BLOCK') {
            return true;
          }
        }
      }
    }

    // Check personality-scoped user block
    if (personalityId !== undefined) {
      const persMap = this.personalityUsers.get(userId);
      if (persMap !== undefined) {
        const mode = persMap.get(personalityId);
        if (mode === 'BLOCK') {
          return true;
        }
      }
    }

    return false;
  }

  /**
   * Enumerate the Discord ids of users for whom `isBlocked(id, guildId,
   * channelId, personalityId, parentChannelId)` is true through a USER-level
   * entry: bot-wide user, guild-scoped, channel-scoped (with the same
   * thread→parent inheritance, including MUTE-on-thread overriding a parent
   * BLOCK) and personality-scoped. Bot-wide GUILD blocks are not enumerable as
   * users (they deny everyone) and are skipped: a message from a bot-denied
   * guild never reaches context assembly. Parity with `isBlocked` is pinned by
   * the parity table in DenylistCache.test.ts.
   */
  getBlockedUserIds(
    guildId?: string,
    channelId?: string,
    personalityId?: string,
    parentChannelId?: string
  ): string[] {
    const blocked = new Set<string>();
    for (const [userId, mode] of this.botUsers) {
      // isBlocked() skips the bot-wide check for an empty id; mirror that.
      if (mode === 'BLOCK' && userId.length > 0) {
        blocked.add(userId);
      }
    }
    const addScoped = (
      source: Map<string, Map<string, DenylistMode>>,
      scopeId: string | undefined,
      fallbackScopeId?: string
    ): void => {
      if (scopeId === undefined) {
        return;
      }
      for (const [userId, scopes] of source) {
        const mode = scopes.get(scopeId);
        const inherited =
          mode === undefined && fallbackScopeId !== undefined
            ? scopes.get(fallbackScopeId)
            : undefined;
        if (mode === 'BLOCK' || inherited === 'BLOCK') {
          blocked.add(userId);
        }
      }
    };
    addScoped(this.guildUsers, guildId);
    // Only the channel scope inherits from the parent, and only when the thread
    // has no explicit entry of its own (an explicit MUTE overrides a parent BLOCK).
    addScoped(this.channelUsers, channelId, parentChannelId);
    addScoped(this.personalityUsers, personalityId);
    return [...blocked];
  }

  /**
   * Get the map of bot-denied guild IDs (for guild-leave checks)
   */
  getDeniedGuildIds(): ReadonlyMap<string, DenylistMode> {
    return this.botGuilds;
  }

  /** Map from non-BOT scope name to the corresponding Map<discordId, Map<scopeId, mode>> */
  private readonly scopeMaps: Record<string, Map<string, Map<string, DenylistMode>>> = {
    GUILD: this.guildUsers,
    CHANNEL: this.channelUsers,
    PERSONALITY: this.personalityUsers,
  };

  /** Resolve mode string to DenylistMode, defaulting to BLOCK for missing/unknown values */
  private resolveMode(mode: string | undefined): DenylistMode {
    if (mode === 'MUTE') {
      return 'MUTE';
    }
    return DEFAULT_MODE;
  }

  private addEntry(
    type: string,
    discordId: string,
    scope: string,
    scopeId: string,
    mode: DenylistMode
  ): void {
    if (scope === 'BOT') {
      const target = type === 'USER' ? this.botUsers : type === 'GUILD' ? this.botGuilds : null;
      target?.set(discordId, mode);
      return;
    }
    if (type === 'USER') {
      this.addToScopeMap(scope, discordId, scopeId, mode);
    }
  }

  private removeEntry(type: string, discordId: string, scope: string, scopeId: string): void {
    if (scope === 'BOT') {
      const target = type === 'USER' ? this.botUsers : type === 'GUILD' ? this.botGuilds : null;
      target?.delete(discordId);
      return;
    }
    if (type === 'USER') {
      this.removeFromScopeMap(scope, discordId, scopeId);
    }
  }

  private addToScopeMap(
    scope: string,
    discordId: string,
    scopeId: string,
    mode: DenylistMode
  ): void {
    const map = this.scopeMaps[scope];
    if (map === undefined) {
      return;
    }
    let inner = map.get(discordId);
    if (inner === undefined) {
      inner = new Map<string, DenylistMode>();
      map.set(discordId, inner);
    }
    inner.set(scopeId, mode);
  }

  private removeFromScopeMap(scope: string, discordId: string, scopeId: string): void {
    const map = this.scopeMaps[scope];
    if (map === undefined) {
      return;
    }
    const inner = map.get(discordId);
    if (inner === undefined) {
      return;
    }
    inner.delete(scopeId);
    if (inner.size === 0) {
      map.delete(discordId);
    }
  }
}
