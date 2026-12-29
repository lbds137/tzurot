/**
 * Diagnostic Storage Utility
 *
 * Persists diagnostic data to the database (fire-and-forget).
 * Extracted from GenerationStep to maintain file size limits.
 */

import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { sanitizeForJsonb } from '../../../../utils/jsonSanitizer.js';
import type { DiagnosticCollector } from '../../../../services/DiagnosticCollector.js';

const logger = createLogger('DiagnosticStorage');

async function persistDiagnosticRow(
  prisma: PrismaClient,
  payload: ReturnType<DiagnosticCollector['finalize']>,
  sanitizedPayload: unknown,
  model: string,
  provider: string
): Promise<void> {
  try {
    const user = await prisma.user.findUnique({
      where: { discordId: payload.meta.userId },
      select: { id: true },
    });
    if (user === null) {
      logger.info(
        { requestId: payload.meta.requestId },
        'User no longer exists; skipping diagnostic log'
      );
      return;
    }

    await prisma.llmDiagnosticLog.create({
      data: {
        requestId: payload.meta.requestId,
        triggerMessageId: payload.meta.triggerMessageId,
        personalityId: payload.meta.personalityId,
        userId: payload.meta.userId,
        guildId: payload.meta.guildId,
        channelId: payload.meta.channelId,
        model,
        provider,
        durationMs: payload.timing.totalDurationMs,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment -- Prisma JSON field requires any cast
        data: sanitizedPayload as any,
      },
    });
    logger.debug({ requestId: payload.meta.requestId }, 'Diagnostic log stored successfully');
  } catch (err: unknown) {
    logger.error({ err, requestId: payload.meta.requestId }, 'Failed to store diagnostic log');
  }
}

/**
 * Store diagnostic data to the database (fire-and-forget).
 *
 * This function finalizes the diagnostic collector and writes the data to
 * the llm_diagnostic_logs table if the user still exists. It runs asynchronously
 * and does NOT block the response - any errors are logged but don't affect the user.
 *
 * Data is automatically cleaned up after 7 days via the scheduled
 * cleanup-diagnostic-logs job.
 */
export function storeDiagnosticLog(
  prisma: PrismaClient,
  collector: DiagnosticCollector,
  model: string,
  provider: string
): void {
  const payload = collector.finalize();

  // Sanitize payload for PostgreSQL JSONB storage
  // Handles lone surrogates (from cut-off LLM streams) and null bytes
  const sanitizedPayload = sanitizeForJsonb(payload);

  // Fire-and-forget: don't await, just log errors
  void persistDiagnosticRow(prisma, payload, sanitizedPayload, model, provider);
}
