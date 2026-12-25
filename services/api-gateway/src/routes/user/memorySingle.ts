/**
 * Single Memory Operations Handler
 * CRUD operations for individual memories
 *
 * Handlers follow the (deps: RouteDeps) => RequestHandler shape so codegen
 * can wire them up from the route manifest; the generated mounts.ts is the
 * sole mounting path.
 */

import type { RequestHandler, Response } from 'express';
import { StatusCodes } from 'http-status-codes';
import { MemoryUpdateSchema, SetMemoryLockSchema } from '@tzurot/common-types/schemas/api/memory';
import { type Prisma, type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { isPrismaRecordNotFound } from '@tzurot/common-types/utils/prismaErrors';
import {
  pendingsLeft,
  propagateDeletionToFacts,
  retireMemories,
} from '@tzurot/conversation-history';
import type { RouteDeps } from '../routeDeps.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { sendError, sendCustomSuccess } from '../../utils/responseHelpers.js';
import { ErrorResponses } from '../../utils/errorResponses.js';
import { sendZodError } from '../../utils/zodHelpers.js';
import { getParam } from '../../utils/requestParams.js';
import type { ProvisionedRequest } from '../../types.js';
import { resolveProvisionedUserId } from '../../utils/resolveProvisionedUserId.js';
import { getOwnedPersonaIds } from './memoryHelpers.js';
import {
  generateEmbedding,
  formatAsVector,
  isEmbeddingServiceAvailable,
} from '../../services/EmbeddingService.js';

const logger = createLogger('user-memory-single');

const MEMORY_RESOURCE = 'Memory';
const MEMORY_ID_REQUIRED = 'Memory ID is required';

/** Include clause for personality in memory queries */
const PERSONALITY_INCLUDE = {
  personality: {
    select: { name: true, displayName: true },
  },
} as const;

interface OwnershipContext {
  prisma: PrismaClient;
  req: ProvisionedRequest;
  memoryId: string;
  res: Response;
}

/**
 * Verify memory ownership and return the memory if found
 * Sends appropriate error responses and returns null if verification fails
 */
async function verifyMemoryOwnership(
  context: OwnershipContext
): Promise<{ id: string; isLocked: boolean } | null> {
  const { prisma, req, memoryId, res } = context;

  const userId = resolveProvisionedUserId(req);

  const personaIds = await getOwnedPersonaIds(prisma, userId);
  if (personaIds.length === 0) {
    sendError(res, ErrorResponses.notFound(MEMORY_RESOURCE));
    return null;
  }

  const memory = await prisma.memory.findFirst({
    where: {
      id: memoryId,
      personaId: { in: personaIds },
      visibility: 'normal',
    },
  });

  if (memory === null) {
    sendError(res, ErrorResponses.notFound(MEMORY_RESOURCE));
    return null;
  }

  return memory;
}

interface MemoryResponse {
  id: string;
  content: string;
  createdAt: string;
  updatedAt: string;
  personalityId: string;
  personalityName: string;
  isLocked: boolean;
  assistantSummary: string | null;
  summaryStatus: string | null;
  thinkingContent: string | null;
}

/**
 * Transform database memory to API response format
 */
function transformMemory(memory: {
  id: string;
  content: string;
  createdAt: Date;
  updatedAt: Date;
  personalityId: string;
  isLocked: boolean;
  assistantSummary: string | null;
  summaryStatus: string | null;
  thinkingContent: string | null;
  personality: { name: string; displayName: string | null };
}): MemoryResponse {
  return {
    id: memory.id,
    content: memory.content,
    createdAt: memory.createdAt.toISOString(),
    updatedAt: memory.updatedAt.toISOString(),
    personalityId: memory.personalityId,
    personalityName: memory.personality.displayName ?? memory.personality.name,
    isLocked: memory.isLocked,
    assistantSummary: memory.assistantSummary,
    summaryStatus: memory.summaryStatus,
    thinkingContent: memory.thinkingContent,
  };
}

/**
 * Handler for GET /api/user/memory/:id
 * Get a single memory by ID
 */
export const handleGetMemory = (deps: RouteDeps): RequestHandler => {
  const { prisma } = deps;
  return asyncHandler(async (req: ProvisionedRequest, res: Response) => {
    const discordUserId = req.userId;
    const memoryId = getParam(req.params.id);

    if (memoryId === undefined || memoryId.length === 0) {
      sendError(res, ErrorResponses.validationError(MEMORY_ID_REQUIRED));
      return;
    }

    const userId = resolveProvisionedUserId(req);

    const personaIds = await getOwnedPersonaIds(prisma, userId);
    if (personaIds.length === 0) {
      sendError(res, ErrorResponses.notFound(MEMORY_RESOURCE));
      return;
    }

    const memory = await prisma.memory.findFirst({
      where: {
        id: memoryId,
        personaId: { in: personaIds },
        visibility: 'normal',
      },
      include: PERSONALITY_INCLUDE,
    });

    if (memory === null) {
      sendError(res, ErrorResponses.notFound(MEMORY_RESOURCE));
      return;
    }

    logger.debug({ discordUserId, memoryId }, 'Single memory fetched');
    sendCustomSuccess(res, { memory: transformMemory(memory) }, StatusCodes.OK);
  });
};

/**
 * Handler for PATCH /api/user/memory/:id
 * Update memory content
 */
export const handleUpdateMemory = (deps: RouteDeps): RequestHandler => {
  const { prisma } = deps;
  return asyncHandler(async (req: ProvisionedRequest, res: Response) => {
    const discordUserId = req.userId;
    const memoryId = getParam(req.params.id);

    if (memoryId === undefined || memoryId.length === 0) {
      sendError(res, ErrorResponses.validationError(MEMORY_ID_REQUIRED));
      return;
    }

    const parseResult = MemoryUpdateSchema.safeParse(req.body);
    if (!parseResult.success) {
      sendZodError(res, parseResult.error);
      return;
    }

    const { content } = parseResult.data;

    const existing = await verifyMemoryOwnership({
      prisma,
      req,
      memoryId,
      res,
    });
    if (existing === null) {
      return;
    }

    // Prevent editing locked memories
    if (existing.isLocked) {
      sendError(res, ErrorResponses.forbidden('Cannot modify a locked memory'));
      return;
    }

    const memory = await writeMemoryContent(prisma, memoryId, content);

    logger.info({ discordUserId, memoryId }, 'Memory updated');
    sendCustomSuccess(res, { memory: transformMemory(memory) }, StatusCodes.OK);
  });
};

/**
 * The single `memories.content` writer (guard:memory-content-writers allowlists
 * this file only): every content edit — the memory PATCH route, the
 * conversation-reply edit, and user-message edit sync — goes through here so
 * the summary reset and the re-embed can never be skipped.
 *
 * Re-embeds the edited content so semantic search matches what the memory
 * now says: editing content while keeping the old vector makes retrieval
 * match text the user deliberately changed away from. The vector (or a
 * NULL when embedding is unavailable — invisible-to-RAG is safer than
 * wrongly matched) is computed BEFORE the write so content and embedding
 * commit in one transaction; a partial commit would resurrect the exact
 * stale-vector bug this route guards against. Callers pass already-trimmed
 * content where trimming matters (the PATCH schema trims). Pass
 * `{ clearFactsExtractedAt: true }` when derived facts are retired and the
 * memory must become eligible for re-extraction.
 */
export async function writeMemoryContent(
  prisma: PrismaClient,
  memoryId: string,
  content: string,
  options?: { readonly clearFactsExtractedAt?: boolean; readonly onlyIfUnlocked?: boolean }
): Promise<Prisma.MemoryGetPayload<{ include: typeof PERSONALITY_INCLUDE }>> {
  const vector = await computeMemoryVector(memoryId, content);
  const [memory] = await prisma.$transaction([
    // @spec MEM-ARCH-024
    prisma.memory.update({
      where:
        options?.onlyIfUnlocked === true ? { id: memoryId, isLocked: false } : { id: memoryId },
      data: {
        content,
        updatedAt: new Date(),
        // A genuine content edit invalidates the stored summary outright,
        // and SHOULD bump updated_at — only the summarizer's own
        // background writes must not (they use raw SQL for that reason).
        assistantSummary: null,
        summaryStatus: null,
        summaryAttempts: 0,
        summaryModel: null,
        summaryPromptVersion: null,
        sourceContentHash: null,
        summaryRequestedAt: null,
        summaryCompletedAt: null,
        summaryLastError: null,
        ...(options?.clearFactsExtractedAt === true ? { factsExtractedAt: null } : {}),
        // Not cleared on edit: the trace records how the model reasoned when
        // it replied, and sync's keepNonNullColumns relies on no write path
        // clearing it.
      },
      include: PERSONALITY_INCLUDE,
    }),
    vector === null
      ? prisma.$executeRaw`UPDATE memories SET embedding = NULL WHERE id = ${memoryId}::uuid`
      : prisma.$executeRaw`UPDATE memories SET embedding = ${vector}::vector WHERE id = ${memoryId}::uuid`,
  ]);
  return memory;
}

/**
 * Atomically write `memories.content` only when the memory is still unlocked
 * (`isLocked: false`), returning `false` when it became locked or disappeared
 * instead of throwing Prisma P2025. Routes through `writeMemoryContent` so this
 * file keeps a single allowlisted `memories.content` writer and the content +
 * embedding transaction rolls back together on P2025.
 */
export async function writeMemoryContentIfUnlocked(
  prisma: PrismaClient,
  memoryId: string,
  content: string,
  options?: { readonly clearFactsExtractedAt?: boolean }
): Promise<boolean> {
  try {
    await writeMemoryContent(prisma, memoryId, content, {
      ...options,
      onlyIfUnlocked: true,
    });
    return true;
  } catch (error) {
    if (isPrismaRecordNotFound(error)) {
      return false;
    }
    throw error;
  }
}

/**
 * Compute the pgvector text literal for edited memory content — bound as a
 * text parameter and cast server-side via ::vector, no raw SQL interpolation.
 * Never throws: any failure (service unavailable, generation error,
 * non-finite values) degrades to null so the caller writes a NULL vector.
 * @internal Exported for testing
 */
export async function computeMemoryVector(
  memoryId: string,
  content: string
): Promise<string | null> {
  if (!isEmbeddingServiceAvailable()) {
    logger.warn(
      { memoryId },
      'Clearing embedding for edited memory (embedding service unavailable)'
    );
    return null;
  }
  try {
    const embedding = await generateEmbedding(content);
    if (embedding === null) {
      logger.warn({ memoryId }, 'Clearing embedding for edited memory (re-embed returned null)');
      return null;
    }
    return formatAsVector(embedding);
  } catch (error) {
    logger.error({ err: error, memoryId }, 'Failed to re-embed edited memory; clearing embedding');
    return null;
  }
}

/**
 * Handler for PUT /api/user/memory/:id/lock
 * Set memory lock state explicitly. Idempotent on retry — caller passes
 * the desired state in the body rather than relying on server-side toggle
 * of the current state.
 */
export const handleSetMemoryLock = (deps: RouteDeps): RequestHandler => {
  const { prisma } = deps;
  return asyncHandler(async (req: ProvisionedRequest, res: Response) => {
    const discordUserId = req.userId;
    const memoryId = getParam(req.params.id);

    if (memoryId === undefined || memoryId.length === 0) {
      sendError(res, ErrorResponses.validationError(MEMORY_ID_REQUIRED));
      return;
    }

    const parseResult = SetMemoryLockSchema.safeParse(req.body);
    if (!parseResult.success) {
      sendZodError(res, parseResult.error);
      return;
    }
    const { locked } = parseResult.data;

    const existing = await verifyMemoryOwnership({
      prisma,
      req,
      memoryId,
      res,
    });
    if (existing === null) {
      return;
    }

    // Short-circuit when the requested state already holds — keeps the
    // retry path idempotent without an extra DB write.
    if (existing.isLocked === locked) {
      const memory = await prisma.memory.findUnique({
        where: { id: memoryId },
        include: PERSONALITY_INCLUDE,
      });
      // existing already proved the row exists; the `null` branch is unreachable
      // but TypeScript doesn't know that without the explicit guard.
      if (memory === null) {
        sendError(res, ErrorResponses.notFound('Memory'));
        return;
      }
      sendCustomSuccess(res, { memory: transformMemory(memory) }, StatusCodes.OK);
      return;
    }

    const memory = await prisma.memory.update({
      where: { id: memoryId },
      data: {
        isLocked: locked,
        updatedAt: new Date(),
      },
      include: PERSONALITY_INCLUDE,
    });

    const action = memory.isLocked ? 'locked' : 'unlocked';
    logger.info({ discordUserId, memoryId, action }, 'Memory lock state set');
    sendCustomSuccess(res, { memory: transformMemory(memory) }, StatusCodes.OK);
  });
};

/**
 * Handler for DELETE /api/user/memory/:id
 * Delete a memory (soft delete by setting visibility)
 */
export const handleDeleteMemory = (deps: RouteDeps): RequestHandler => {
  const { prisma } = deps;
  return asyncHandler(async (req: ProvisionedRequest, res: Response) => {
    const discordUserId = req.userId;
    const memoryId = getParam(req.params.id);

    if (memoryId === undefined || memoryId.length === 0) {
      sendError(res, ErrorResponses.validationError(MEMORY_ID_REQUIRED));
      return;
    }

    const existing = await verifyMemoryOwnership({
      prisma,
      req,
      memoryId,
      res,
    });
    if (existing === null) {
      return;
    }

    // Prevent deleting locked memories
    if (existing.isLocked) {
      sendError(res, ErrorResponses.forbidden('Cannot delete a locked memory'));
      return;
    }

    // Soft delete. A retry inserts under this id with ON CONFLICT DO NOTHING, so
    // the deleted row stays deleted. This is one chunk the user picked, so the
    // chunk group is not kept.
    const retired = await retireMemories(
      prisma,
      pendingsLeft('retry inserts under this id with ON CONFLICT DO NOTHING'),
      { id: memoryId }
    );
    if (retired === 0) {
      // Locked, or removed for good, between the check above and this write. Both
      // answer "locked": telling them apart would take another read.
      sendError(res, ErrorResponses.forbidden('Cannot delete a locked memory'));
      return;
    }

    // R8 fact layer: retire facts whose sources just died (fail-soft inside).
    await propagateDeletionToFacts(prisma);

    logger.info({ discordUserId, memoryId }, 'Memory deleted');
    sendCustomSuccess(res, { success: true }, StatusCodes.OK);
  });
};
