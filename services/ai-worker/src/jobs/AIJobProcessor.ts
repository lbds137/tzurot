/**
 * AI Job Processor - Handles BullMQ jobs for AI generation
 *
 * This is the entry point for processing AI requests.
 * It receives jobs from the queue, uses the RAG service to generate responses,
 * and returns results back to the api-gateway.
 */

import { type Job } from 'bullmq';
import { ConversationalRAGService } from '../services/ConversationalRAGService.js';
import { type PgvectorMemoryAdapter } from '../services/PgvectorMemoryAdapter.js';
import type { EmbeddingServiceInterface } from '../utils/duplicateDetection.js';
import { ApiKeyResolver } from '../services/ApiKeyResolver.js';
import { AIProvider } from '@tzurot/common-types/constants/ai';
import { JobType } from '@tzurot/common-types/constants/queue';
import { type PrismaClient, type Prisma } from '@tzurot/common-types/services/prisma';
import {
  type AnyJobData,
  type AnyJobResult,
  type AudioTranscriptionJobData,
  type ImageDescriptionJobData,
  type LLMGenerationJobData,
  type AudioTranscriptionResult,
  type ImageDescriptionResult,
  type TtsRegenerateJobData,
  type VoiceCleanupJobData,
} from '@tzurot/common-types/types/jobs';
import { type LLMGenerationResult } from '@tzurot/common-types/types/schemas/generation';
import {
  type AccountExportJobData,
  type AccountExportJobResult,
} from '@tzurot/common-types/types/account-export';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { payerIdOf } from '@tzurot/common-types/utils/payerId';
import {
  isPrismaForeignKeyError,
  isPrismaUniqueConstraintError,
} from '@tzurot/common-types/utils/prismaErrors';
import { logGenerationUsage } from './usageLogging.js';
import type { ExtractionTrigger } from '../services/extraction/ExtractionTrigger.js';
import {
  LlmConfigResolver,
  TtsConfigResolver,
  SttResolver,
  type ConfigCascadeResolver,
} from '@tzurot/config-resolver';
import { type PersonaResolver } from '@tzurot/identity';
import { redisService } from '../redis.js';
import { processAudioTranscriptionJob } from './AudioTranscriptionJob.js';
import { processImageDescriptionJob } from './ImageDescriptionJob.js';
import { processTtsRegenerateJob } from './handlers/TtsRegenerateJob.js';
import { processVoiceCleanupJob } from './handlers/VoiceCleanupJob.js';
import { LLMGenerationHandler } from './handlers/LLMGenerationHandler.js';
import { processAccountExportJob } from './AccountExportJob.js';

const logger = createLogger('AIJobProcessor');
const LOG_PROCESSING_JOB = '[AIJobProcessor] Processing job';

/** `'already-delivered'`: a retry found its row already confirmed; do not publish. */
type StoreOutcome = 'ready' | 'already-delivered';

/** Row fields written on both the first insert and a retry's refresh. */
interface StoredResultFields {
  requestId: string;
  userId: string | null;
  result: Prisma.InputJsonValue;
  completedAt: Date;
}

/**
 * Map the generation result's guest-mode flag onto the tri-state `byok`
 * column. Absent metadata is "not applicable" (null), never "free tier"
 * (false) — a system/background call and a free-tier user's call are
 * different facts and the column must keep them distinct.
 */
export function deriveByok(isGuestMode: boolean | undefined): boolean | null {
  return isGuestMode === undefined ? null : !isGuestMode;
}

/** Options for constructing AIJobProcessor */
interface AIJobProcessorOptions {
  /** Required: Prisma client for database operations */
  prisma: PrismaClient;
  /** Optional: Memory manager for pgvector operations (for DI in tests) */
  memoryManager?: PgvectorMemoryAdapter;
  /** Optional: RAG service instance (for DI in tests) */
  ragService?: ConversationalRAGService;
  /** Optional: API key resolver (for DI in tests) */
  apiKeyResolver?: ApiKeyResolver;
  /** Optional: LLM config resolver (for DI in tests) */
  configResolver?: LlmConfigResolver;
  /** Optional: TTS config resolver (for DI in tests) */
  ttsConfigResolver?: TtsConfigResolver;
  /** Optional: STT resolver (for DI in tests) */
  sttResolver?: SttResolver;
  /** Optional: Persona resolver for persona-based memory retrieval (for DI in tests) */
  personaResolver?: PersonaResolver;
  /** Optional: fact-extraction write-path trigger (memory Phase 2; absent = disabled) */
  extractionTrigger?: ExtractionTrigger;
  /** Optional: Local embedding service for semantic duplicate detection */
  embeddingService?: EmbeddingServiceInterface;
  /** Optional: Config cascade resolver for per-field config overrides */
  cascadeResolver?: ConfigCascadeResolver;
}

export class AIJobProcessor {
  private prisma: PrismaClient;
  private ragService: ConversationalRAGService;
  private llmGenerationHandler: LLMGenerationHandler;
  private apiKeyResolver: ApiKeyResolver;
  private configResolver: LlmConfigResolver;
  private ttsConfigResolver: TtsConfigResolver;
  private sttResolver: SttResolver;
  private cascadeResolver?: ConfigCascadeResolver;

  constructor(options: AIJobProcessorOptions) {
    const {
      prisma,
      memoryManager,
      ragService,
      apiKeyResolver,
      configResolver,
      ttsConfigResolver,
      sttResolver,
      personaResolver,
      embeddingService,
      cascadeResolver,
      extractionTrigger,
    } = options;

    this.prisma = prisma;

    // Use provided ApiKeyResolver (for testing) or create new one (for production)
    // ApiKeyResolver handles BYOK - looking up and decrypting user API keys.
    // Constructed before the RAG service so it can be injected for cross-provider
    // vision-key resolution in the RAG history/reference paths.
    this.apiKeyResolver = apiKeyResolver ?? new ApiKeyResolver(prisma);

    // Use provided RAGService (for testing) or create new one (for production)
    // Note: PersonaResolver is passed through to MemoryRetriever for persona-based memory retrieval
    this.ragService =
      ragService ??
      new ConversationalRAGService(
        prisma,
        memoryManager,
        personaResolver,
        this.apiKeyResolver,
        extractionTrigger
      );

    // Use provided LlmConfigResolver (for testing) or create new one (for production)
    // LlmConfigResolver handles user config overrides (per-personality and global default)
    this.configResolver = configResolver ?? new LlmConfigResolver(prisma);

    // Same pattern for TtsConfigResolver — production wires the cache-invalidation
    // subscription via cacheInvalidation.ts; tests can construct an isolated one.
    this.ttsConfigResolver = ttsConfigResolver ?? new TtsConfigResolver(prisma);

    // SttResolver reads User.defaultSttProviderId + the user's default-TTS
    // config provider directly — no cross-resolver dependency required.
    this.sttResolver = sttResolver ?? new SttResolver(prisma);

    // Kept on the processor so the TTS-regenerate wrapper can hand the job the
    // same cascade the generation pipeline resolved its overrides with.
    this.cascadeResolver = cascadeResolver;

    this.llmGenerationHandler = new LLMGenerationHandler(
      this.ragService,
      prisma,
      this.apiKeyResolver,
      {
        configResolver: this.configResolver,
        embeddingService,
        cascadeResolver,
        ttsConfigResolver: this.ttsConfigResolver,
        sttResolver: this.sttResolver,
      }
    );
  }

  /**
   * Process a single AI job - routes to appropriate handler based on job type
   */
  async processJob(job: Job<AnyJobData>): Promise<AnyJobResult | AccountExportJobResult> {
    // Account-export jobs use job.name for routing (they don't extend BaseJobData)
    if (job.name === (JobType.AccountExport as string)) {
      logger.info({ jobId: job.id, jobType: job.name }, LOG_PROCESSING_JOB);
      return processAccountExportJob(job as unknown as Job<AccountExportJobData>, this.prisma);
    }

    const jobType = job.data.jobType;

    logger.info({ jobId: job.id, jobType }, LOG_PROCESSING_JOB);

    // Route to appropriate handler based on job type
    if ((jobType as string) === 'audio-transcription') {
      return this.processAudioTranscriptionJobWrapper(job as Job<AudioTranscriptionJobData>);
    } else if ((jobType as string) === 'image-description') {
      return this.processImageDescriptionJobWrapper(job as Job<ImageDescriptionJobData>);
    } else if ((jobType as string) === (JobType.TtsRegenerate as string)) {
      return processTtsRegenerateJob(job as Job<TtsRegenerateJobData>, {
        prisma: this.prisma,
        ttsConfigResolver: this.ttsConfigResolver,
        apiKeyResolver: this.apiKeyResolver,
        cascadeResolver: this.cascadeResolver,
      });
    } else if ((jobType as string) === (JobType.VoiceCleanup as string)) {
      return processVoiceCleanupJob(job as Job<VoiceCleanupJobData>);
    } else if ((jobType as string) === 'llm-generation') {
      return this.processLLMGenerationJob(job as Job<LLMGenerationJobData>);
    } else {
      logger.error({ jobType }, 'Unknown job type');
      throw new Error(`Unknown job type: ${String(jobType)}`);
    }
  }

  /**
   * Wrapper for audio transcription job - handles result storage
   *
   * Note: Audio transcription jobs are preprocessing jobs that don't need async delivery.
   * They're consumed via:
   * - BullMQ job return value (for wait=true synchronous requests)
   * - Redis storage (for dependent LLM generation jobs)
   * We intentionally do NOT publish to the Redis stream to avoid "unknown job" warnings
   * in bot-client when it receives results for jobs it didn't track.
   */
  private async processAudioTranscriptionJobWrapper(
    job: Job<AudioTranscriptionJobData>
  ): Promise<AudioTranscriptionResult> {
    // Resolve which STT provider to use via the user's cascade
    // (user-default → tts-derived → voice-engine fallback).
    const sttResult = await this.sttResolver.resolveProvider(job.data.context.userId);

    // Fetch the corresponding API key for BYOK providers. voice-engine needs
    // no key; mistral/elevenlabs need their respective BYOK key. If key
    // resolution fails (no key configured, decryption error, failed key read), fall
    // through to voice-engine — AudioProcessor handles the missing-key dispatch.
    let apiKey: string | undefined;
    if (sttResult.provider !== 'voice-engine') {
      const aiProvider =
        sttResult.provider === 'mistral' ? AIProvider.Mistral : AIProvider.ElevenLabs;
      try {
        // The key is the payer's; the provider choice above is the author's.
        const keyResult = await this.apiKeyResolver.resolveApiKey(
          payerIdOf(job.data.context),
          aiProvider
        );
        if (!keyResult.isGuestMode && keyResult.apiKey !== undefined) {
          apiKey = keyResult.apiKey;
        }
      } catch (error) {
        logger.warn(
          { err: error, userId: job.data.context.userId, provider: sttResult.provider },
          'Failed to resolve STT provider API key — falling back to voice-engine'
        );
      }
    }

    logger.info(
      {
        userId: job.data.context.userId,
        provider: sttResult.provider,
        source: sttResult.source,
        hasApiKey: apiKey !== undefined,
      },
      'STT provider resolved'
    );

    const result = await processAudioTranscriptionJob(job, {
      provider: sttResult.provider,
      apiKey,
    });

    // Store result in Redis for dependent jobs (with userId namespacing)
    const jobId = job.id ?? job.data.requestId;
    const userId = job.data.context.userId;
    if (!userId) {
      logger.warn({ jobId }, 'Audio job missing userId - using fallback key');
    }
    await redisService.storeJobResult(`${userId || 'unknown'}:${jobId}`, result);

    // Note: Do NOT publish to stream - audio transcription is a preprocessing job
    // that doesn't need async delivery to bot-client

    return result;
  }

  /**
   * Wrapper for image description job - handles result storage
   *
   * Note: Image description jobs are preprocessing jobs that don't need async delivery.
   * They're consumed via:
   * - BullMQ job return value (for wait=true synchronous requests)
   * - Redis storage (for dependent LLM generation jobs)
   * We intentionally do NOT publish to the Redis stream to avoid "unknown job" warnings
   * in bot-client when it receives results for jobs it didn't track.
   */
  private async processImageDescriptionJobWrapper(
    job: Job<ImageDescriptionJobData>
  ): Promise<ImageDescriptionResult> {
    const result = await processImageDescriptionJob(job, this.apiKeyResolver);

    // Store result in Redis for dependent jobs (with userId namespacing)
    const jobId = job.id ?? job.data.requestId;
    const userId = job.data.context.userId;
    if (!userId) {
      logger.warn({ jobId }, 'Image job missing userId - using fallback key');
    }
    await redisService.storeJobResult(`${userId || 'unknown'}:${jobId}`, result);

    // Note: Do NOT publish to stream - image description is a preprocessing job
    // that doesn't need async delivery to bot-client

    return result;
  }

  /**
   * Process LLM generation job (may depend on preprocessing jobs)
   */
  private async processLLMGenerationJob(
    job: Job<LLMGenerationJobData>
  ): Promise<LLMGenerationResult> {
    // Idempotency check: prevent duplicate processing of the same
    // (Discord message, personality) pair. Composite key — multi-tag
    // fan-out submits N jobs for one message ID, each targeting a
    // different personality, and they must not collide.
    const triggerMessageId = job.data.context.triggerMessageId;
    const personalityId = job.data.personality.id;
    const reroll = job.data.context.reroll;
    // A reroll re-answers a trigger whose ordinary lock is still held (success
    // keeps it), so it locks on its own (row, attempt) identity instead.
    const lockKey =
      reroll === undefined ? triggerMessageId : `reroll:${reroll.rowId}:${reroll.attemptId}`;
    let lockAcquired = false;

    if (lockKey !== undefined) {
      // The job ID is stable across stall re-runs, so the lock can tell a
      // re-run of this same job (proceed) from a different job for the same
      // (message, personality) pair (skip as duplicate).
      const isNew = await redisService.markMessageProcessing(
        lockKey,
        personalityId,
        job.id ?? job.data.requestId
      );
      if (!isNew) {
        // (message, personality) already being processed - return early without publishing
        logger.warn(
          { jobId: job.id, triggerMessageId, personalityId },
          'Skipping duplicate (message, personality) - already processed'
        );
        return {
          requestId: job.data.requestId,
          success: false,
          error: 'Duplicate message - already processed',
          metadata: {
            triggerMessageId,
            skipReason: 'idempotency_check_failed',
          },
        };
      }
      lockAcquired = true;
    }

    try {
      // Delegate to LLM generation handler
      const result = await this.llmGenerationHandler.processJob(job);

      // Log usage for BYOK tracking (success only; the module decides whose row)
      if (result.success === true) {
        await logGenerationUsage({
          prisma: this.prisma,
          context: job.data.context,
          personality: job.data.personality,
          metadata: result.metadata,
          byok: deriveByok(result.metadata?.isGuestMode),
        });
      }

      // Persist to DB and publish to Redis Stream
      await this.persistAndPublishResult(job, result);

      // Success - keep the lock to prevent reprocessing
      return result;
    } catch (error) {
      // Release lock on failure to allow BullMQ retries
      if (lockAcquired && lockKey !== undefined) {
        logger.warn(
          { jobId: job.id, triggerMessageId, personalityId },
          'Job failed, releasing idempotency lock for retry'
        );
        await redisService.releaseMessageLock(lockKey, personalityId);
      }
      throw error;
    }
  }

  /**
   * Health check - verify processor is ready to handle jobs
   *
   * Checks that all required services are initialized.
   * For a deeper health check (database connectivity, etc.),
   * use the /health endpoint which does async checks.
   */
  healthCheck(): boolean {
    // Verify all internal services are initialized
    const hasRagService = this.ragService !== undefined && this.ragService !== null;
    const hasHandler =
      this.llmGenerationHandler !== undefined && this.llmGenerationHandler !== null;
    const hasApiKeyResolver = this.apiKeyResolver !== undefined && this.apiKeyResolver !== null;
    const hasConfigResolver = this.configResolver !== undefined && this.configResolver !== null;
    const hasPrisma = this.prisma !== undefined && this.prisma !== null;

    return hasRagService && hasHandler && hasApiKeyResolver && hasConfigResolver && hasPrisma;
  }

  /**
   * Persist job result to database and publish to Redis Stream
   * This enables async delivery pattern - results are stored until confirmed delivered
   */
  private async persistAndPublishResult(
    job: Job<LLMGenerationJobData>,
    result: AnyJobResult
  ): Promise<void> {
    const jobId = job.id ?? job.data.requestId;

    // 1. Store the row. A store failure never throws, so the reply still goes out.
    const storeOutcome = await this.storeResult(jobId, job.data.context.userInternalId, result);
    if (storeOutcome === 'already-delivered') {
      return;
    }

    try {
      // 2. Publish to Redis Stream for bot-client to consume
      await redisService.publishJobResult(jobId, result.requestId, result);

      logger.info({ jobId }, 'Result published to Redis Stream');
    } catch (error) {
      logger.error(
        { err: error, jobId },
        'Failed to persist/publish result - bot-client may not receive it!'
      );
      // Don't throw - we still want BullMQ to mark the job as complete
      // The result is in the job's return value as fallback
    }
  }

  /**
   * Store a result under the AUTHOR of the message it answers, so deleting that
   * account deletes the row. An author who no longer exists leaves nothing to
   * store. Never throws: a failed write is logged and the reply is still
   * delivered without a row. `'already-delivered'` means a retry of a job whose
   * row was already confirmed, so the reply must not be sent again.
   */
  private async storeResult(
    jobId: string,
    authorUserId: string | undefined,
    result: AnyJobResult
  ): Promise<StoreOutcome> {
    const fields = {
      requestId: result.requestId,
      // An unknown author is stored as null: only the age-based cleanup removes it
      userId: authorUserId === undefined || authorUserId.length === 0 ? null : authorUserId,
      result: result as unknown as Prisma.InputJsonValue,
      completedAt: new Date(),
    };
    try {
      await this.prisma.jobResult.create({
        data: { jobId, ...fields, status: 'PENDING_DELIVERY' },
      });
      logger.debug({ jobId }, 'Stored result in database');
      return 'ready';
    } catch (error) {
      // userId is the only foreign key on job_results
      if (isPrismaForeignKeyError(error)) {
        logger.warn(
          { jobId },
          'Author account no longer exists; result not stored, so its delivery confirm will get a 404'
        );
        return 'ready';
      }
      if (isPrismaUniqueConstraintError(error)) {
        return this.refreshPendingRow(jobId, fields);
      }
      logger.error(
        { err: error, jobId },
        'Failed to store result; publishing anyway (without a row, its delivery confirm gets a 404)'
      );
      return 'ready';
    }
  }

  /**
   * A retry of the same job hit the `job_id` key. Refresh the row only while it
   * is still PENDING_DELIVERY: a DELIVERED row must not go back to pending, so
   * an unmatched update means the reply was already confirmed.
   */
  private async refreshPendingRow(
    jobId: string,
    fields: StoredResultFields
  ): Promise<StoreOutcome> {
    try {
      const updated = await this.prisma.jobResult.updateMany({
        where: { jobId, status: 'PENDING_DELIVERY' },
        data: fields,
      });
      if (updated.count > 0) {
        return 'ready';
      }
      logger.info({ jobId }, 'Result already delivered; not publishing again');
      return 'already-delivered';
    } catch (error) {
      logger.error(
        { err: error, jobId },
        'Failed to store result; publishing anyway (without a row, its delivery confirm gets a 404)'
      );
      return 'ready';
    }
  }
}
