/**
 * Shapes.inc Import Job Processor
 *
 * BullMQ job handler that orchestrates the full shapes.inc import pipeline:
 * 1. Validate credentials (fail fast before expensive operations)
 * 2. Resolve user info + normalize slug
 * 3. Fetch data from shapes.inc via ShapesDataFetcher
 * 4. Create Personality + SystemPrompt + LlmConfig via PersonalityMapper
 * 5. Import memories into pgvector
 * 6. Update ImportJob status with results
 *
 * For 'memory_only' imports, skips personality creation and just imports
 * memories into an existing personality resolved by slug. The gateway no
 * longer validates memory_only preconditions at enqueue time — if the
 * target personality doesn't exist, the job fails asynchronously. This is
 * an intentional tradeoff for simpler UX (no explicit personality ID needed).
 */

import type { Job } from 'bullmq';
import { type Prisma, type PrismaClient } from '@tzurot/common-types/services/prisma';
import {
  type ShapesImportJobData,
  type ShapesImportJobResult,
  type ShapesDataFetchResult,
} from '@tzurot/common-types/types/shapes-import';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { normalizeSlugForUser, sanitizeExternalSlug } from '@tzurot/common-types/utils/slugUtils';
import { ShapesDataFetcher } from '../services/shapes/ShapesDataFetcher.js';
import { ShapesJobValidationError } from '../services/shapes/shapesErrors.js';
import type { ShapesFetchGate } from '../services/shapes/shapesFetchGate.js';
import { getDecryptedCookie, persistUpdatedCookie } from './shapesCredentials.js';
import { claimShapesFetchSlot, handleShapesJobError } from './shapesJobHelpers.js';
import { downloadAndStoreAvatar } from './ShapesImportHelpers.js';
import { importMemories } from './ShapesImportMemories.js';
import { resolvePersonality } from './ShapesImportResolver.js';
import type { PgvectorMemoryAdapter } from '../services/PgvectorMemoryAdapter.js';

const logger = createLogger('ShapesImportJob');

interface ShapesImportJobDeps {
  prisma: PrismaClient;
  memoryAdapter: PgvectorMemoryAdapter;
  /**
   * Global fetch-concurrency gate (low-and-slow etiquette). Optional and
   * fail-open by design — absent means ungated, matching the gate's own
   * degrade-gracefully posture.
   */
  fetchGate?: ShapesFetchGate;
}

/**
 * Process a shapes.inc import job.
 */
export async function processShapesImportJob(
  job: Job<ShapesImportJobData>,
  deps: ShapesImportJobDeps
): Promise<ShapesImportJobResult> {
  const { prisma, memoryAdapter, fetchGate } = deps;
  const { userId, discordUserId, sourceSlug, importJobId, importType } = job.data;

  logger.info({ jobId: job.id, sourceSlug, importType, userId: discordUserId }, 'Starting import');

  // 1. Mark import as in_progress
  await updateImportJobStatus(prisma, importJobId, 'in_progress');

  let fetcher: ShapesDataFetcher | null = null;
  let gateHeld = false;
  try {
    // Claim a global fetch slot BEFORE any shapes.inc traffic (busy throws
    // retryable — BullMQ's backoff is the wait; see claimShapesFetchSlot).
    gateHeld = await claimShapesFetchSlot(fetchGate);

    // 2. Decrypt session cookie — fail fast on expired/missing credentials
    const sessionCookie = await getDecryptedCookie(prisma, userId);

    // 3. Look up user info (username for slug normalization, persona for memory ownership)
    const { username, personaId } = await resolveImportUser(prisma, userId);

    // 4. Sanitize then normalize — shapes.inc identifiers aren't gated by the
    // HTTP-layer slugSchema (this job writes via Prisma), and their charset
    // permits leading digits; sanitizeExternalSlug enforces SLUG_PATTERN shape.
    const normalizedSlug = normalizeSlugForUser(
      sanitizeExternalSlug(sourceSlug),
      discordUserId,
      username
    );

    // 5. Fetch data from shapes.inc (uses original sourceSlug — the shapes.inc API
    //    identifier — not normalizedSlug which is the local personality slug)
    fetcher = new ShapesDataFetcher();
    const fetchResult = await fetcher.fetchShapeData(sourceSlug, { sessionCookie });
    await persistUpdatedCookie(prisma, userId, fetcher.getUpdatedCookie());

    // 6. Create or resolve personality
    const { personalityId, slug: personalitySlug } = await resolvePersonality({
      prisma,
      config: fetchResult.config,
      sourceSlug: normalizedSlug,
      rawSourceSlug: sourceSlug,
      shapesId: fetchResult.config.id,
      internalUserId: userId,
      discordUserId,
      importType,
    });

    // 7. Download and store avatar
    const { avatarDownloaded, avatarError } = await fetchAvatarForImport(
      prisma,
      personalityId,
      fetchResult.config.avatar,
      importType
    );

    // 8. Import memories (skips if personality already has memories — prevents duplicates on re-import)
    const memoryStats = await importMemories({
      memoryAdapter,
      prisma,
      memories: fetchResult.memories
        .filter(m => m.deleted !== true)
        .map(m => ({
          text: m.result,
          senders: m.senders,
          createdAt: m.metadata.created_at * 1000,
          channelId:
            m.metadata.discord_channel_id !== '' ? m.metadata.discord_channel_id : undefined,
          guildId: m.metadata.discord_guild_id !== '' ? m.metadata.discord_guild_id : undefined,
          messageIds: m.metadata.msg_ids,
          summaryType: m.summary_type,
          // senders[0] is the shapes.inc user UUID by convention; validated to
          // silently skip non-UUID values (bot names, display names) if the
          // format ever changes
          legacyShapesUserId: UUID_RE.test(m.senders[0] ?? '') ? m.senders[0] : undefined,
        })),
      personalityId,
      personaId,
      importJobId,
    });

    // 9. Mark completed
    await markImportCompleted({
      prisma,
      importJobId,
      personalityId,
      memoryStats,
      fetchResult,
      avatarDownloaded,
      avatarError,
    });

    const result: ShapesImportJobResult = {
      success: true,
      personalityId,
      personalitySlug,
      memoriesImported: memoryStats.imported,
      memoriesFailed: memoryStats.failed,
      memoriesSkipped: memoryStats.skipped,
      importType,
    };
    logger.info({ jobId: job.id, ...result }, 'Import completed successfully');
    return result;
  } catch (error) {
    // Persist rotated cookie before error handling — prevents stale cookie on retry
    if (fetcher !== null) {
      await persistUpdatedCookie(prisma, userId, fetcher.getUpdatedCookie());
    }
    return handleImportJobError({ error, prisma, importJobId, importType, job, sourceSlug });
  } finally {
    // Only release a slot that was actually claimed — a denied acquire holds
    // nothing, and double-releasing would over-admit the next jobs.
    if (gateHeld) {
      await deps.fetchGate?.release();
    }
  }
}

// ============================================================================
// Helpers
// ============================================================================

/**
 * Look up the importing user's username (for slug normalization) and
 * default persona ID (for memory FK ownership). Both are required.
 */
async function resolveImportUser(
  prisma: PrismaClient,
  userId: string
): Promise<{ username: string; personaId: string }> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { username: true, defaultPersonaId: true },
  });

  if (user === null) {
    throw new ShapesJobValidationError('Cannot import: user not found.');
  }

  if (user.defaultPersonaId === null) {
    throw new ShapesJobValidationError(
      'Cannot import memories: user has no default persona. Use /persona create first.'
    );
  }

  return { username: user.username, personaId: user.defaultPersonaId };
}

async function updateImportJobStatus(
  prisma: PrismaClient,
  importJobId: string,
  status: string
): Promise<void> {
  await prisma.importJob.update({
    where: { id: importJobId },
    data: {
      status,
      startedAt: status === 'in_progress' ? new Date() : undefined,
    },
  });
}

const AVATAR_DOWNLOAD_FAILED_MESSAGE = 'Avatar download failed — the import continued without it.';

async function fetchAvatarForImport(
  prisma: PrismaClient,
  personalityId: string,
  avatarUrl: string,
  importType: 'full' | 'memory_only'
): Promise<{ avatarDownloaded: boolean; avatarError?: string }> {
  if (avatarUrl === '' || importType === 'memory_only') {
    return { avatarDownloaded: false };
  }

  try {
    const downloaded = await downloadAndStoreAvatar(prisma, personalityId, avatarUrl);
    if (!downloaded) {
      return { avatarDownloaded: false, avatarError: AVATAR_DOWNLOAD_FAILED_MESSAGE };
    }
    return { avatarDownloaded: true };
  } catch (error) {
    // downloadAndStoreAvatar catches its own errors and returns false, so this
    // is defense-in-depth for a future contract break. importMetadata is
    // returned verbatim by the import status route — same sanitization
    // boundary as errorMessage: authored copy only, raw error to logs.
    logger.warn(
      { err: error, personalityId },
      'Avatar download failed — continuing without avatar'
    );
    return { avatarDownloaded: false, avatarError: AVATAR_DOWNLOAD_FAILED_MESSAGE };
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface MarkCompletedOpts {
  prisma: PrismaClient;
  importJobId: string;
  personalityId: string;
  memoryStats: { imported: number; failed: number; skipped: number };
  fetchResult: ShapesDataFetchResult;
  avatarDownloaded: boolean;
  avatarError?: string;
}

async function markImportCompleted(opts: MarkCompletedOpts): Promise<void> {
  const metadata: Record<string, unknown> = {
    storiesCount: opts.fetchResult.stats.storiesCount,
    pagesTraversed: opts.fetchResult.stats.pagesTraversed,
    hasUserPersonalization: opts.fetchResult.userPersonalization !== null,
    memoriesSkipped: opts.memoryStats.skipped,
    avatarDownloaded: opts.avatarDownloaded,
  };
  if (opts.avatarError !== undefined) {
    metadata.avatarError = opts.avatarError;
  }

  await opts.prisma.importJob.update({
    where: { id: opts.importJobId },
    data: {
      status: 'completed',
      personalityId: opts.personalityId,
      memoriesImported: opts.memoryStats.imported,
      memoriesFailed: opts.memoryStats.failed,
      completedAt: new Date(),
      importMetadata: metadata as Prisma.InputJsonValue,
    },
  });
}

interface HandleImportJobErrorOpts {
  error: unknown;
  prisma: PrismaClient;
  importJobId: string;
  importType: 'full' | 'memory_only';
  job: Job<ShapesImportJobData>;
  sourceSlug: string;
}

function handleImportJobError(opts: HandleImportJobErrorOpts): Promise<ShapesImportJobResult> {
  return handleShapesJobError({
    jobType: 'import',
    error: opts.error,
    job: opts.job,
    jobId: opts.job.id,
    sourceSlug: opts.sourceSlug,
    markFailed: async errorMessage => {
      await opts.prisma.importJob.update({
        where: { id: opts.importJobId },
        data: { status: 'failed', completedAt: new Date(), errorMessage },
      });
    },
    buildFailureResult: errorMessage => ({
      success: false,
      memoriesImported: 0,
      memoriesFailed: 0,
      importType: opts.importType,
      error: errorMessage,
    }),
  });
}
