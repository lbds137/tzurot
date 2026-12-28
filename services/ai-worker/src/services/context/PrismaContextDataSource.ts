/**
 * Prisma-backed ContextDataSource.
 *
 * Deliberately thin: every read delegates to the SAME shared services the
 * bot-client pipeline used (`ConversationHistoryService`, `UserService`), so
 * hydration stays row-for-row equivalent to the payload bot-client used to
 * assemble — keep new reads on those services rather than hand-rolling
 * queries here. The context-epoch lookup replicates bot-client's raw
 * `userPersonaHistoryConfig` query (the one read that never had a service
 * wrapper).
 */

import { isValidDiscordId } from '@tzurot/common-types/constants/discord';
import { MessageRole, MESSAGE_LIMITS } from '@tzurot/common-types/constants/message';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import {
  type ConversationMessage,
  type CrossChannelHistoryGroup,
} from '@tzurot/common-types/types/conversationMessage';
import {
  ConversationHistoryService,
  getChannelHistoryWindow,
  findUsableAssistantSummariesByTriggerIds,
  type ChannelHistoryWindowParams,
  type ChannelHistoryWindowResult,
} from '@tzurot/conversation-history';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { resolveStoredTurnMode } from '@tzurot/common-types/utils/storedTurnMode';
import { getOrCreateUserService, type UserService } from '@tzurot/identity';
import { rowAllowsPersonaCard } from '../../jobs/utils/participantUtils.js';
import {
  readRenderableDigest,
  type RenderableDigestRow,
} from '../recentDaysDigest/recentDaysDigestStore.js';
import type {
  ContextDataSource,
  CrossChannelHistoryParams,
  RelayEchoUserIdentity,
} from './types.js';

const logger = createLogger('PrismaContextDataSource');

/**
 * Ceiling on personas returned for a denied-owner lookup. A denylist is a
 * handful of users with a handful of personas each; the cap only bounds a
 * pathological row count (rule: every findMany takes a `take`).
 */
const OWNED_PERSONA_LOOKUP_CAP = 5000;

/**
 * Ceiling on stored rows returned for a denied live-copy lookup. The query is
 * bounded by the extended-context message count (tens to low hundreds of ids)
 * and the denied personas; the cap only bounds a pathological row count
 * (rule: every findMany takes a `take`).
 */
const DENIED_LIVE_COPY_LOOKUP_CAP = 5000;

/** Row cap for the stored-turn lookup that decides who took part in the window. */
const STORED_TURN_LOOKUP_CAP = 5000;

export class PrismaContextDataSource implements ContextDataSource {
  private readonly history: ConversationHistoryService;
  private readonly users: UserService;

  constructor(private readonly prisma: PrismaClient) {
    this.history = new ConversationHistoryService(prisma);
    this.users = getOrCreateUserService(prisma);
  }

  async getChannelHistoryWindow(
    params: ChannelHistoryWindowParams
  ): Promise<ChannelHistoryWindowResult> {
    // The free function, not a service method: it needs `$transaction`, which
    // the service's client type deliberately lacks (see its doc). ai-worker
    // holds a full PrismaClient, so it can supply the capability.
    return getChannelHistoryWindow(this.prisma, params);
  }

  async getCrossChannelHistory(
    params: CrossChannelHistoryParams
  ): Promise<CrossChannelHistoryGroup[]> {
    return this.history.getCrossChannelHistory(
      params.personaId,
      params.personalityId,
      params.excludeChannelId,
      params.limit,
      { maxAgeSeconds: params.maxAgeSeconds ?? undefined, contextEpoch: params.contextEpoch }
    );
  }

  async getMessageByDiscordId(discordMessageId: string): Promise<ConversationMessage | null> {
    return this.history.getMessageByDiscordId(discordMessageId);
  }

  async findUserByDiscordId(discordId: string): Promise<{ id: string; username: string } | null> {
    return this.prisma.user.findUnique({
      where: { discordId },
      select: { id: true, username: true },
    });
  }

  async findUserIdsByDiscordIds(discordIds: string[]): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    const validIds = discordIds.filter(isValidDiscordId);
    if (validIds.length === 0) {
      return result;
    }
    const rows = await this.prisma.user.findMany({
      where: { discordId: { in: validIds } },
      select: { id: true, discordId: true },
      take: validIds.length,
    });
    for (const row of rows) {
      result.set(row.discordId, row.id);
    }
    return result;
  }

  async getPersonaIdsOwnedByDiscordIds(discordIds: string[]): Promise<string[]> {
    if (discordIds.length === 0) {
      return [];
    }
    const rows = await this.prisma.persona.findMany({
      where: { owner: { discordId: { in: discordIds } } },
      select: { id: true },
      // Deterministic order, so a result truncated at the cap is the same set every call.
      orderBy: { id: 'asc' },
      take: OWNED_PERSONA_LOOKUP_CAP,
    });
    if (rows.length >= OWNED_PERSONA_LOOKUP_CAP) {
      logger.warn(
        { cap: OWNED_PERSONA_LOOKUP_CAP, deniedIdCount: discordIds.length },
        'Denied persona lookup hit its cap; some denied personas may be unfiltered'
      );
    }
    return rows.map(row => row.id);
  }

  async getDeniedMessageIdsForLiveCopies(
    messageIds: string[],
    personaIds: string[]
  ): Promise<string[]> {
    if (messageIds.length === 0 || personaIds.length === 0) {
      return [];
    }
    // No deletedAt filter: a soft-deleted row still marks its live copy as denied.
    const rows = await this.prisma.conversationHistory.findMany({
      where: { personaId: { in: personaIds }, discordMessageId: { hasSome: messageIds } },
      select: { discordMessageId: true },
      // Deterministic order, so a result truncated at the cap is the same set every call.
      orderBy: { id: 'asc' },
      take: DENIED_LIVE_COPY_LOOKUP_CAP,
    });
    if (rows.length >= DENIED_LIVE_COPY_LOOKUP_CAP) {
      logger.warn(
        {
          cap: DENIED_LIVE_COPY_LOOKUP_CAP,
          messageIdCount: messageIds.length,
          deniedPersonaCount: personaIds.length,
        },
        'Denied live-copy lookup hit its cap; some live copies may be unfiltered'
      );
    }
    // A row can carry several chunk ids; only the queried ones are returned.
    const queried = new Set(messageIds);
    const matched = new Set<string>();
    for (const row of rows) {
      for (const id of row.discordMessageId) {
        if (queried.has(id)) {
          matched.add(id);
        }
      }
    }
    return [...matched];
  }

  async getStoredTurnMessageIds({
    channelId,
    messageIds,
    notBefore,
  }: {
    channelId: string;
    messageIds: string[];
    notBefore?: Date;
  }): Promise<string[]> {
    if (messageIds.length === 0) {
      return [];
    }
    const rows = await this.prisma.conversationHistory.findMany({
      where: {
        channelId,
        role: MessageRole.User,
        deletedAt: null,
        ...(notBefore !== undefined ? { createdAt: { gte: notBefore } } : {}),
        discordMessageId: { hasSome: messageIds },
      },
      select: { discordMessageId: true, messageMetadata: true },
      // Deterministic order, so a result truncated at the cap is the same set every call.
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: STORED_TURN_LOOKUP_CAP,
    });
    if (rows.length >= STORED_TURN_LOOKUP_CAP) {
      logger.warn(
        { cap: STORED_TURN_LOOKUP_CAP, messageIdCount: messageIds.length },
        'Stored-turn lookup hit its cap; some people may be shown as nearby only'
      );
    }
    // A row can carry several chunk ids; only the queried ones are returned.
    const queried = new Set(messageIds);
    const matched = new Set<string>();
    for (const row of rows) {
      if (!rowAllowsPersonaCard(row.messageMetadata)) {
        continue;
      }
      for (const id of row.discordMessageId) {
        if (queried.has(id)) {
          matched.add(id);
        }
      }
    }
    return [...matched];
  }

  async getUserTimezone(internalUserId: string): Promise<string> {
    return this.users.getUserTimezone(internalUserId);
  }

  async getContextEpoch(
    internalUserId: string,
    personalityId: string,
    personaId: string
  ): Promise<Date | undefined> {
    const historyConfig = await this.prisma.userPersonaHistoryConfig.findUnique({
      where: {
        userId_personalityId_personaId: {
          userId: internalUserId,
          personalityId,
          personaId,
        },
      },
      select: { lastContextReset: true },
    });
    return historyConfig?.lastContextReset ?? undefined;
  }

  async getPersonalityNamesByIds(ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) {
      return new Map();
    }
    const rows = await this.prisma.personality.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true },
      take: ids.length,
    });
    return new Map(rows.map(row => [row.id, row.name]));
  }

  async getRosterBlurbsByIds(ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) {
      return new Map();
    }
    const rows = await this.prisma.personality.findMany({
      where: { id: { in: ids }, rosterBlurb: { not: null } },
      select: { id: true, rosterBlurb: true },
      take: ids.length,
    });
    // The `not: null` above cannot express the empty-string half of the
    // collapse (a stored `''` is a real value), so the renderable test is
    // repeated here in the one place that decides it.
    return new Map(
      rows
        .filter((row): row is { id: string; rosterBlurb: string } => (row.rosterBlurb ?? '') !== '')
        .map(row => [row.id, row.rosterBlurb])
    );
  }

  async getUsableAssistantSummariesByTriggerIds(
    personalityId: string,
    triggerDiscordIds: string[]
  ): Promise<Map<string, string>> {
    // Bounded by the history window's own ceiling. This caps MEMORY ROWS, not
    // trigger ids — a chunked user message is one row carrying several Discord
    // ids, so a heavily-chunked window can collect more ids than this take.
    // The overflow simply resolves no summary and renders verbatim, never a
    // wrong one.
    return findUsableAssistantSummariesByTriggerIds(
      this.prisma,
      personalityId,
      triggerDiscordIds,
      MESSAGE_LIMITS.MAX_EXTENDED_CONTEXT
    );
  }

  async getUserIdentitiesByDiscordIds(
    discordIds: string[]
  ): Promise<Map<string, RelayEchoUserIdentity>> {
    if (discordIds.length === 0) {
      return new Map();
    }
    // A persisted message's `discordMessageId` is an array (a long reply can span
    // several Discord messages); `hasSome` matches any row containing one of the
    // queried ids. Scope to user rows carrying a real persona — relay-echoes were
    // saved with the human's personaId, which is exactly what we want to recover.
    const rows = await this.prisma.conversationHistory.findMany({
      where: {
        discordMessageId: { hasSome: discordIds },
        role: MessageRole.User,
      },
      select: {
        discordMessageId: true,
        personaId: true,
        messageMetadata: true,
        persona: {
          select: {
            name: true,
            preferredName: true,
            owner: { select: { username: true } },
          },
        },
      },
      take: discordIds.length,
    });

    const queried = new Set(discordIds);
    const byDiscordId = new Map<string, RelayEchoUserIdentity>();
    for (const row of rows) {
      const identity: RelayEchoUserIdentity = {
        personaId: row.personaId,
        personaName: row.persona.preferredName ?? row.persona.name,
        discordUsername: row.persona.owner.username,
        turnMode: resolveStoredTurnMode(row.messageMetadata),
      };
      for (const id of row.discordMessageId) {
        // first row wins for a given id (findMany has no inherent ordering, but a
        // relay-echo is a single Discord message → exactly one matching row)
        if (queried.has(id) && !byDiscordId.has(id)) {
          byDiscordId.set(id, identity);
        }
      }
    }
    return byDiscordId;
  }

  async getRecentDaysDigest(
    personaId: string,
    personalityId: string
  ): Promise<RenderableDigestRow | null> {
    return readRenderableDigest(this.prisma, personaId, personalityId);
  }
}
