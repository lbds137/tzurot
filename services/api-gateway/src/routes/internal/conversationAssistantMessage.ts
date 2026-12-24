/**
 * POST /api/internal/conversation/assistant-message
 *
 * Persists the assistant conversation-history row after bot-client confirms
 * Discord delivery. The gateway owns the write: it derives the assistant
 * timestamp (user message + 1ms — preserves chronological ordering), the
 * deterministic row UUID, and the token count. This endpoint is the SOLE
 * creator of assistant history rows (bot-client has no Prisma; ai-worker
 * only updates existing rows).
 *
 * Idempotent against replays (see conversationPersistShared.ts): an
 * at-least-once redelivery — a retry, or MultiTagRecovery re-running a
 * delivery after deploy-orphan rehydration — resolves to the same
 * deterministic id, so this handler compares instead of writing and reports
 * `matched`; a `false` there means the replay carried different content
 * (drift between attempts), which is a bug signal.
 *
 * **Authentication**: `X-Service-Auth` enforcement happens upstream via the
 * global `requireServiceAuth()` on `/internal/*` in api-gateway's index.
 */

import { type Response, type RequestHandler } from 'express';
import { MessageRole, ASSISTANT_ROW_OFFSET_MS } from '@tzurot/common-types/constants/message';
import { SYNC_LIMITS } from '@tzurot/common-types/constants/timing';
import {
  PersistAssistantMessageRequestSchema,
  PersistAssistantMessageResponseSchema,
  type PersistAssistantMessageResponse,
} from '@tzurot/common-types/schemas/api/internal';
import { turnModeSchema, type IncognitoKind } from '@tzurot/common-types/types/schemas/message';
import { generateConversationHistoryUuid } from '@tzurot/common-types/utils/deterministicUuid';
import { createLogger } from '@tzurot/common-types/utils/logger';
import {
  ConversationHistoryService,
  mergeMessageMetadata,
  type ConversationHistoryClient,
} from '@tzurot/conversation-history';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { sendContractSuccess } from '../../utils/responseHelpers.js';
import { sendZodError } from '../../utils/zodHelpers.js';
import { logFastPoolTimeout } from '../../utils/dbTimeout.js';
import { fetchExistingConversationRow } from './conversationPersistShared.js';
import type { RouteDeps } from '../routeDeps.js';

const logger = createLogger('internal-conversation-assistant-message');

/**
 * Warn when a replay carries a reasoning trace that differs from the stored
 * row's.
 *
 * Reported separately from `matched`, and deliberately NOT folded into it: the
 * common shape is benign (the first attempt captured no trace, a retry did), so
 * failing the replay would reclassify an ordinary retry as a drift bug. But the
 * column is write-once, so the incoming trace is discarded either way — and
 * without this line that discard is invisible, which defeats the point of a
 * column whose whole purpose is that a trace survives.
 */
function warnOnTraceDrift(
  stored: string | null,
  incoming: string | undefined,
  fields: { id: string; channelId: string }
): void {
  // Normalize the incoming value the SAME way the write path does before
  // comparing. `addMessage` stores '' as null, so a stored "no trace" row always
  // reads back as null — comparing a raw '' against it would report drift
  // between two values that mean the identical thing, on a log line whose only
  // job is to be a trustworthy signal.
  const normalizedIncoming = incoming === '' ? null : incoming;
  if (normalizedIncoming === undefined || normalizedIncoming === stored) {
    return;
  }
  logger.warn(
    {
      ...fields,
      storedLength: stored?.length ?? 0,
      incomingLength: normalizedIncoming?.length ?? 0,
      storedWasNull: stored === null,
    },
    'Assistant-message replay carried a different reasoning trace — discarded (column is write-once)'
  );
}

/** The kind only means something beside `incognito: true`. */
function incognitoMetadata(
  incognito: boolean,
  kind: IncognitoKind | undefined
): { incognito: boolean; incognitoKind?: IncognitoKind } {
  return incognito && kind !== undefined ? { incognito, incognitoKind: kind } : { incognito };
}

function chunkIdsMatch(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((id, idx) => id === b[idx]);
}

/**
 * True when a user row records a valid trace-leaving mode of its own: its
 * author's mode at arrival, which a shared reply's stricter mode does not
 * change. Reads the `turnMode` key alone, not the resolved mode, so an old
 * `incognito` mark never counts.
 */
function recordsOwnTraceMode(messageMetadata: unknown): boolean {
  if (typeof messageMetadata !== 'object' || messageMetadata === null) {
    return false;
  }
  const parsed = turnModeSchema.safeParse((messageMetadata as Record<string, unknown>).turnMode);
  return parsed.success && parsed.data.leavesTrace;
}

/** Warn when the trigger-row lookup came back short, or hit its batch cap. */
function warnOnTriggerLookup(fields: {
  channelId: string;
  personalityId: string;
  requested: number;
  matched: number;
}): void {
  if (fields.matched < fields.requested) {
    logger.warn(
      { ...fields },
      'Some triggering user row(s) were not found when applying incognito metadata'
    );
  }
  // The lookup is capped and unordered: a full page can hide rows that stay unmarked.
  // A cap-sized match when exactly the cap was requested is not warned about. One
  // id can match several rows, so `matched` is not bounded by `requested`.
  if (
    fields.matched === SYNC_LIMITS.MAX_MESSAGE_BATCH &&
    fields.requested !== SYNC_LIMITS.MAX_MESSAGE_BATCH
  ) {
    logger.warn(
      { ...fields },
      'Trigger row lookup hit the batch cap; some triggering user rows may not have been marked'
    );
  }
}

/**
 * Merge incognito metadata onto the triggering user row(s) once an incognito
 * assistant result returns. Uses `mergeMessageMetadata` (server-side JSONB `||`)
 * so concurrent metadata writers (`forwardedFrom`, `referencedMessages`) are
 * never clobbered. Best-effort: logs warnings on lookup failure, unmatched
 * trigger IDs, or non-`'updated'` merge outcomes without aborting the
 * assistant-message persist response.
 *
 * A row that records its own trace-leaving mode is not marked: its author
 * chose that mode, and a shared reply's stricter mode is not theirs. Every
 * other row (no mode, no-trace mode, malformed mode) is marked as before.
 */
async function markTriggerUserRowsIncognito(
  prisma: RouteDeps['prisma'],
  params: {
    channelId: string;
    personalityId: string;
    personaId: string;
    userMessageTime: Date;
    triggerMessageIds: string[] | undefined;
    metadata: { incognito: boolean; incognitoKind?: IncognitoKind };
  }
): Promise<void> {
  const { channelId, personalityId, personaId, userMessageTime, triggerMessageIds, metadata } =
    params;

  if (triggerMessageIds !== undefined && triggerMessageIds.length > 0) {
    try {
      const userRows = await prisma.conversationHistory.findMany({
        where: {
          channelId,
          personalityId,
          personaId,
          role: MessageRole.User,
          discordMessageId: { hasSome: triggerMessageIds },
        },
        select: { id: true, messageMetadata: true },
        // A user row is written with one Discord id, so the matches normally
        // number at most the ids sent.
        take: SYNC_LIMITS.MAX_MESSAGE_BATCH,
      });
      warnOnTriggerLookup({
        channelId,
        personalityId,
        requested: triggerMessageIds.length,
        matched: userRows.length,
      });
      const markableRows = userRows.filter(row => !recordsOwnTraceMode(row.messageMetadata));
      for (const row of markableRows) {
        const outcome = await mergeMessageMetadata(prisma, row.id, metadata, {
          operation: 'incognito-trigger-mark',
        });
        if (outcome !== 'updated') {
          logger.warn(
            { channelId, personalityId, rowId: row.id, outcome },
            'Failed to apply incognito metadata to triggering user row'
          );
        }
      }
    } catch (error) {
      logger.warn(
        { err: error, channelId, personalityId, triggerCount: triggerMessageIds.length },
        'Failed to mark triggering user row(s) with incognito metadata'
      );
    }
    return;
  }

  // Rolling-deploy fallback for pre-deploy recovered jobs whose Redis context
  // predates triggerMessageIds: address the deterministic user row keyed by
  // userMessageTime. Weigh-in turns omit triggerMessageIds because they have no
  // user row, so a 'missing' outcome here is expected and not warned.
  if (metadata.incognitoKind === 'session') {
    const userRowId = generateConversationHistoryUuid(
      channelId,
      personalityId,
      personaId,
      userMessageTime
    );
    // Read first: a row that records its own trace-leaving mode is not marked.
    // A missing row reads as null and falls through to the merge, unwarned as before.
    const existing = await prisma.conversationHistory.findUnique({
      where: { id: userRowId },
      select: { messageMetadata: true },
    });
    if (existing !== null && recordsOwnTraceMode(existing.messageMetadata)) {
      return;
    }
    const outcome = await mergeMessageMetadata(prisma, userRowId, metadata, {
      operation: 'incognito-trigger-mark',
    });
    if (outcome === 'failed') {
      logger.warn(
        { channelId, personalityId, rowId: userRowId, outcome },
        'Failed to apply incognito metadata to deterministic triggering user row'
      );
    }
  }
}

async function compareExistingAssistantRow(
  prisma: ConversationHistoryClient,
  params: {
    id: string;
    channelId: string;
    content: string;
    chunkMessageIds: string[];
    thinkingContent: string | undefined;
  }
): Promise<PersistAssistantMessageResponse | null> {
  const { id, channelId, content, chunkMessageIds, thinkingContent } = params;
  const existing = await fetchExistingConversationRow(
    prisma,
    id,
    logger,
    'Assistant-message existence check hit a fast-pool DB timeout',
    { channelId }
  );
  if (existing === null) {
    return null;
  }
  const matched =
    existing.content === content && chunkIdsMatch(existing.discordMessageId, chunkMessageIds);
  if (!matched) {
    logger.warn(
      {
        id,
        channelId,
        contentMatch: existing.content === content,
        chunkIdsMatch: chunkIdsMatch(existing.discordMessageId, chunkMessageIds),
      },
      'Assistant-message persist replay DIVERGED from existing row'
    );
  }
  warnOnTraceDrift(existing.thinkingContent, thinkingContent, { id, channelId });
  return { id, created: false, matched };
}

/** POST /api/internal/conversation/assistant-message — persist a delivered assistant turn. */
export const handlePersistAssistantMessage = (deps: RouteDeps): RequestHandler => {
  // Run the persist on the dedicated fast pool (tight, self-labeling timeouts);
  // fall back to the main pool if the gateway didn't build a fast client.
  const prisma = deps.fastPrisma ?? deps.prisma;
  const historyService = new ConversationHistoryService(prisma);

  return asyncHandler(async (req, res: Response) => {
    const parseResult = PersistAssistantMessageRequestSchema.safeParse(req.body);
    if (!parseResult.success) {
      sendZodError(res, parseResult.error);
      return;
    }
    const {
      channelId,
      guildId,
      personalityId,
      personaId,
      content,
      chunkMessageIds,
      thinkingContent,
      incognito,
      incognitoKind,
      triggerMessageIds,
      turnMode,
    } = parseResult.data;
    // The row's metadata: the old marks when the bot sent `incognito`, and the
    // turn's mode whenever it was sent (even with no `incognito`).
    const rowMetadata = {
      ...(incognito !== undefined && incognitoMetadata(incognito, incognitoKind)),
      ...(turnMode !== undefined && { turnMode }),
    };

    // Assistant timestamp: user message + 1ms (chronological ordering).
    // Derived here, not client-side, so the deterministic UUID below is a
    // pure function of what the gateway persists.
    const parsedUserMessageTime = new Date(parseResult.data.userMessageTime);
    const assistantTime = new Date(parsedUserMessageTime.getTime() + ASSISTANT_ROW_OFFSET_MS);
    const id = generateConversationHistoryUuid(channelId, personalityId, personaId, assistantTime);
    const markTriggersIfIncognito = async (): Promise<void> => {
      if (incognito !== true) {
        return;
      }
      await markTriggerUserRowsIncognito(deps.prisma, {
        channelId,
        personalityId,
        personaId,
        userMessageTime: parsedUserMessageTime,
        triggerMessageIds,
        metadata: incognitoMetadata(true, incognitoKind),
      });
    };

    const compareParams = { id, channelId, content, chunkMessageIds, thinkingContent };
    const preExisting = await compareExistingAssistantRow(prisma, compareParams);
    if (preExisting !== null) {
      await markTriggersIfIncognito();
      sendContractSuccess(res, PersistAssistantMessageResponseSchema, preExisting);
      return;
    }

    const startedAt = Date.now();
    try {
      await historyService.addMessage({
        channelId,
        personalityId,
        personaId,
        role: MessageRole.Assistant,
        content,
        guildId,
        discordMessageId: chunkMessageIds,
        timestamp: assistantTime,
        thinkingContent,
        ...(Object.keys(rowMetadata).length > 0 && { messageMetadata: rowMetadata }),
      });
    } catch (error) {
      // Only the unique-violation race gets the compare fallback: a duplicate
      // delivery of the same event landed between our existence check and the
      // create, so the row exists and comparing is the correct outcome. Any
      // other failure (FK violation, transient DB error) must surface, not be
      // masked by a coincidental row appearing in the same window.
      const isRace = (error as { code?: string }).code === 'P2002';
      if (!isRace) {
        // Classify before rethrowing so the resulting 5xx carries the
        // {label, sqlstate} diagnostic in the logs instead of a generic error.
        logFastPoolTimeout(
          logger,
          error,
          { durationMs: Date.now() - startedAt, channelId, id },
          'Assistant-message persist hit a fast-pool DB timeout'
        );
        throw error;
      }
      const raced = await compareExistingAssistantRow(prisma, compareParams);
      if (raced !== null) {
        await markTriggersIfIncognito();
        sendContractSuccess(res, PersistAssistantMessageResponseSchema, raced);
        return;
      }
      throw error;
    }

    await markTriggersIfIncognito();

    logger.debug(
      { id, channelId, chunkCount: chunkMessageIds.length },
      'Assistant message persisted'
    );
    sendContractSuccess(res, PersistAssistantMessageResponseSchema, {
      id,
      created: true,
    } satisfies PersistAssistantMessageResponse);
  });
};
