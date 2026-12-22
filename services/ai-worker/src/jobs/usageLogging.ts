/**
 * Usage logging for a finished LLM generation: the `usage_logs` row and the
 * deliberate-use stamp. The row belongs to whoever paid (`payerIdOf`).
 */

import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { type JobContext } from '@tzurot/common-types/types/jobs';
import { type LLMGenerationResult } from '@tzurot/common-types/types/schemas/generation';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { generateUsageLogUuid } from '@tzurot/common-types/utils/deterministicUuid';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { payerIdOf } from '@tzurot/common-types/utils/payerId';

const logger = createLogger('UsageLogging');

/** The `usage_logs` cache-token columns are `Int?`; a value outside signed 32-bit int must not be able to drop the usage row, which carries the cost record. */
const CACHE_TOKEN_INT32_MAX = 2147483647;

/**
 * Coerce a provider-reported cache-token count to a non-negative 32-bit safe
 * integer or null so malformed metadata values do not reject the usage row.
 */
const safeCacheTokenCount = (value: unknown): number | null =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  value <= CACHE_TOKEN_INT32_MAX
    ? value
    : null;

/** Inputs for {@link logGenerationUsage} */
interface GenerationUsage {
  prisma: PrismaClient;
  context: JobContext;
  personality: Pick<LoadedPersonality, 'id' | 'model'>;
  metadata: LLMGenerationResult['metadata'];
  byok: boolean | null;
}

/**
 * Mark a user as having deliberately used the bot (a real generation).
 * Two null/flag-guarded updateManys, each a no-op in the steady state:
 *   1. First-use stamp — gates release-DM eligibility (writes once, ever).
 *   2. Auto-disable lift — an infrastructure disable (consecutive permanent
 *      release-DM failures = unreachable) is reversed the moment the user
 *      is demonstrably back; the notifyAutoDisabledAt guard means a
 *      user-chosen opt-out (flag never set) is never overridden.
 * Errors are swallowed — bookkeeping must never fail a response.
 */
async function stampFirstDeliberateUse(
  prisma: PrismaClient,
  userInternalId: string
): Promise<void> {
  try {
    await prisma.user.updateMany({
      where: { id: userInternalId, notifyOptedInAt: null },
      data: { notifyOptedInAt: new Date() },
    });
    await prisma.user.updateMany({
      where: { id: userInternalId, notifyAutoDisabledAt: { not: null } },
      data: { notifyEnabled: true, notifyAutoDisabledAt: null },
    });
  } catch (error) {
    logger.warn({ err: error, userId: userInternalId }, 'Failed to stamp deliberate-use state');
  }
}

/**
 * Internal id of a payer who is not the author. Undefined when there is no
 * such user or the lookup fails; the caller then writes no row at all.
 */
async function findPayerInternalId(
  prisma: PrismaClient,
  payerDiscordId: string
): Promise<string | undefined> {
  try {
    const user = await prisma.user.findUnique({
      where: { discordId: payerDiscordId },
      select: { id: true },
    });
    if (user === null) {
      logger.warn({ userId: payerDiscordId }, 'Payer has no user row; usage not logged');
      return undefined;
    }
    return user.id;
  } catch (error) {
    logger.warn(
      { err: error, userId: payerDiscordId },
      'Failed to look up the payer; usage not logged'
    );
    return undefined;
  }
}

/** Write the usage row, with simple retry logic for transient failures. */
async function writeUsageRow(userInternalId: string, usage: GenerationUsage): Promise<void> {
  const { prisma, personality, byok } = usage;
  const metadata = usage.metadata ?? {};

  // Use provider from API key resolution (reliable) or fallback to openrouter
  const modelUsed = metadata.modelUsed ?? personality.model;
  const provider = metadata.providerUsed ?? 'openrouter';

  // Get input/output tokens from LLM response metadata
  const tokensIn = metadata.tokensIn ?? 0;
  const tokensOut = metadata.tokensOut ?? 0;

  // Simple retry logic - try up to 3 times with exponential backoff
  const maxRetries = 3;
  const baseDelayMs = 100;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const createdAt = new Date();
      await prisma.usageLog.create({
        data: {
          id: generateUsageLogUuid(userInternalId, modelUsed, createdAt),
          userId: userInternalId,
          provider,
          model: modelUsed,
          tokensIn,
          tokensOut,
          cacheReadTokens: safeCacheTokenCount(metadata.cacheReadTokens),
          cacheWriteTokens: safeCacheTokenCount(metadata.cacheWriteTokens),
          requestType: 'llm_generation',
          createdAt,
          latencyMs: metadata.processingTimeMs ?? null,
          byok,
          personalityId: personality.id,
        },
      });

      logger.debug(
        { userId: userInternalId, model: modelUsed, tokensIn, tokensOut },
        'Logged usage'
      );
      return; // Success - exit retry loop
    } catch (error) {
      if (attempt < maxRetries) {
        // Exponential backoff: 100ms, 200ms, 400ms...
        const delayMs = baseDelayMs * Math.pow(2, attempt - 1);
        logger.debug(
          { err: error, attempt, maxRetries, delayMs },
          'Usage logging failed, retrying...'
        );
        await new Promise(resolve => setTimeout(resolve, delayMs));
      } else {
        // Final attempt failed - log warning but don't fail the job
        logger.warn(
          { err: error, userId: userInternalId, attempts: maxRetries },
          'Failed to log usage after retries (non-fatal)'
        );
      }
    }
  }
}

/**
 * Log one generation for BYOK cost tracking.
 *
 * When the payer is the author, the row is keyed on the context's internal id
 * (no id, no row) and the author is stamped as a deliberate user. When someone
 * else paid, the row is theirs and nobody is stamped.
 */
export async function logGenerationUsage(usage: GenerationUsage): Promise<void> {
  const { prisma, context } = usage;
  const payer = payerIdOf(context);

  if (payer !== context.userId) {
    const payerInternalId = await findPayerInternalId(prisma, payer);
    if (payerInternalId !== undefined) {
      await writeUsageRow(payerInternalId, usage);
    }
    return;
  }

  // Skip if no user internal ID (can't log without it)
  const userInternalId = context.userInternalId;
  if (userInternalId === undefined || userInternalId.length === 0) {
    return;
  }

  // Stamp deliberate-use on the FIRST real generation — the same signal
  // release-DM eligibility gates on. A generation means the user actually
  // invoked the bot (extended-context bystanders never reach here). Null
  // guard = writes once, ever; best-effort, since failing to stamp must
  // never fail the user's response.
  await stampFirstDeliberateUse(prisma, userInternalId);
  await writeUsageRow(userInternalId, usage);
}
