/**
 * History Browse Routes
 * Server-paged listing + single-row detail for `/history browse`
 *
 * GET /api/user/history/list - one page of the caller's visible history
 * GET /api/user/history/rows/:rowId - one row for the browse detail card
 *
 * Both routes resolve the caller's persona context from the personality slug
 * (the same `resolveHistoryContext` the stats route uses), read the context
 * epoch from UserPersonaHistoryConfig, and let
 * `ConversationHistoryService.listChannelHistory`/`getHistoryRow` own the
 * visible-row predicate — persona-scoped to the caller (their own turns plus
 * the replies to them, own incognito turns included), with soft-deleted rows
 * and system rows out. The ONLY parity with `/history stats` is the epoch
 * boundary (`gt`): stats stays channel-wide and unfiltered by design, browse
 * never renders another user's stored text. The single-row route maps a null
 * match to a 404: "not found" and "not visible to you" collapse so other
 * users' rows stay hidden.
 */

import { type Response, type RequestHandler } from 'express';
import { StatusCodes } from 'http-status-codes';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { idPrefix } from '@tzurot/common-types/utils/logContentPreview';
import { createLogger } from '@tzurot/common-types/utils/logger';
import type { HistoryRow } from '@tzurot/common-types/schemas/api/history';
import { ConversationHistoryService, type HistoryBrowseRow } from '@tzurot/conversation-history';
import { userRoutes } from '@tzurot/clients';
import { withManifestInput } from '../../utils/manifestInput.js';
import { sendError, sendCustomSuccess } from '../../utils/responseHelpers.js';
import { ErrorResponses } from '../../utils/errorResponses.js';
import { resolveHistoryContext } from '../../utils/historyContextResolver.js';
import type { AuthenticatedRequest } from '../../types.js';
import type { RouteDeps } from '../routeDeps.js';

const logger = createLogger('user-history-list');

const CONTEXT_NOT_FOUND =
  'User, personality, or persona not found. Check the personality slug is correct and you have a persona configured.';

/** List defaults and limits — page size 10, cap 50. */
const LIST_DEFAULTS = {
  limit: 10,
  maxLimit: 50,
} as const;

/** Map a service browse row to its wire payload (createdAt → ISO string). */
function toRowPayload(row: HistoryBrowseRow): HistoryRow {
  return {
    id: row.id,
    role: row.role,
    content: row.content,
    createdAt: row.createdAt.toISOString(),
    speakerName: row.speakerName,
    incognito: row.incognito,
  };
}

/** Read the caller's context epoch (null when the pair has no reset row). */
async function readContextEpoch(
  prisma: PrismaClient,
  userId: string,
  personalityId: string,
  personaId: string
): Promise<Date | undefined> {
  const historyConfig = await prisma.userPersonaHistoryConfig.findUnique({
    where: { userId_personalityId_personaId: { userId, personalityId, personaId } },
    select: { lastContextReset: true },
  });
  return historyConfig?.lastContextReset ?? undefined;
}

/**
 * Handle GET /api/user/history/list
 * One server-paged page of the channel's visible history, newest first.
 */
export const handleListHistory = (deps: RouteDeps): RequestHandler => {
  const { prisma } = deps;
  const conversationHistoryService = new ConversationHistoryService(prisma);

  return withManifestInput(
    userRoutes.listHistory,
    async (req: AuthenticatedRequest, res: Response, { query }) => {
      const discordUserId = req.userId;

      const { personalitySlug, channelId, personaId: explicitPersonaId, limit, offset } = query;

      const context = await resolveHistoryContext(
        prisma,
        discordUserId,
        personalitySlug,
        explicitPersonaId
      );
      if (!context) {
        return sendError(res, ErrorResponses.notFound(CONTEXT_NOT_FOUND));
      }

      const { userId, personalityId, personaId } = context;
      const epoch = await readContextEpoch(prisma, userId, personalityId, personaId);

      // Query params are strings on the wire — parse and clamp here.
      const effectiveLimit = Math.min(
        Math.max(1, parseInt(limit ?? '', 10) || LIST_DEFAULTS.limit),
        LIST_DEFAULTS.maxLimit
      );
      const effectiveOffset = Math.max(0, parseInt(offset ?? '', 10) || 0);

      const { rows, total } = await conversationHistoryService.listChannelHistory(
        channelId,
        personalityId,
        { limit: effectiveLimit, offset: effectiveOffset, contextEpoch: epoch, personaId }
      );

      const messages = rows.map(toRowPayload);
      const hasMore = effectiveOffset + messages.length < total;

      logger.debug(
        {
          discordUserId,
          personalitySlug,
          channelId,
          personaId: idPrefix(personaId),
          total,
          returned: messages.length,
          offset: effectiveOffset,
          hasMore,
        },
        'History browse page retrieved'
      );

      sendCustomSuccess(
        res,
        {
          messages,
          total,
          limit: effectiveLimit,
          offset: effectiveOffset,
          hasMore,
          personalitySlug,
          personalityName: context.personalityName,
          channelId,
          personaId,
          contextEpoch: epoch?.toISOString() ?? null,
        },
        StatusCodes.OK
      );
    }
  );
};

/**
 * Handle GET /api/user/history/rows/:rowId
 * One history row for the browse detail card.
 */
export const handleGetHistoryRow = (deps: RouteDeps): RequestHandler => {
  const { prisma } = deps;
  const conversationHistoryService = new ConversationHistoryService(prisma);

  return withManifestInput(
    userRoutes.getHistoryRow,
    async (req: AuthenticatedRequest, res: Response, { query, params }) => {
      const discordUserId = req.userId;

      const { rowId } = params;
      const { personalitySlug, channelId, personaId: explicitPersonaId } = query;

      const context = await resolveHistoryContext(
        prisma,
        discordUserId,
        personalitySlug,
        explicitPersonaId
      );
      if (!context) {
        return sendError(res, ErrorResponses.notFound(CONTEXT_NOT_FOUND));
      }

      const { userId, personalityId } = context;
      const epoch = await readContextEpoch(prisma, userId, personalityId, context.personaId);

      const row = await conversationHistoryService.getHistoryRow(rowId, {
        channelId,
        personalityId,
        personaId: context.personaId,
        contextEpoch: epoch,
      });
      if (row === null) {
        // Existence-hiding: no row matched OR the row is not visible to this
        // caller (other channel, hidden by the epoch, soft-deleted, or a
        // system row). Same 404-not-403 collapse as the reasoning route.
        return sendError(res, ErrorResponses.notFound('History row'));
      }

      sendCustomSuccess(res, toRowPayload(row), StatusCodes.OK);
    }
  );
};
