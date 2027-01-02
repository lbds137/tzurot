/**
 * LLM Generation Handler
 *
 * Handles LLM generation jobs using a Pipeline Pattern for thread safety
 * and separation of concerns.
 *
 * BYOK Security Model:
 * - API keys are NEVER passed through BullMQ jobs in plaintext
 * - Keys are resolved at runtime using ApiKeyResolver
 * - Keys are decrypted only in ai-worker, stored encrypted in DB
 *
 * Pipeline Pattern:
 * This handler uses a stateless pipeline where each step receives a context
 * object and returns an updated context. This ensures:
 * - Thread safety: No instance state, no race conditions
 * - Testability: Each step can be tested independently
 * - Extensibility: New steps can be added without modifying existing code
 */

import { type Job } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { type ConversationalRAGService } from '../../services/ConversationalRAGService.js';
import {
  ApiErrorCategory,
  ApiErrorType,
  USER_ERROR_MESSAGES,
} from '@tzurot/common-types/constants/error';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { type LLMGenerationJobData } from '@tzurot/common-types/types/jobs';
import { type LLMGenerationResult } from '@tzurot/common-types/types/schemas/generation';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { undecryptableApiKeyMessage } from '@tzurot/common-types/utils/providerDisplayName';
import {
  ConversationHistoryService,
  writeTriggerVoiceTranscriptionMetadata,
} from '@tzurot/conversation-history';
import type {
  LlmConfigResolver,
  TtsConfigResolver,
  ConfigCascadeResolver,
  SttResolver,
} from '@tzurot/config-resolver';
import { VisionDescriptionWriter } from '../../services/context/visionDescriptionWriter.js';
import {
  ApiKeyLookupError,
  UndecryptableApiKeyError,
  type ApiKeyResolver,
} from '../../services/ApiKeyResolver.js';
import {
  creditExhaustionCache,
  keyInvalidCache,
  rateLimitCache,
  freeTierRequestQuota,
  zaiFreeTierAdmission,
  zaiFreeTierFailureReactor,
  checkModelListedInCatalog,
} from '../../redis.js';
import { type QuotaFallbackCaches } from '../../services/quotaFallback.js';
import { type QuotaFallbackDeps } from './pipeline/steps/quotaFallbackRunner.js';
import type { EmbeddingServiceInterface } from '../../utils/duplicateDetection.js';
import { persistSuccessDiagnostic } from './pipeline/steps/successDiagnostic.js';
import { buildContextStep } from './pipeline/contextStepFactory.js';
import {
  type IPipelineStep,
  type GenerationContext,
  ValidationStep,
  NormalizationStep,
  DependencyStep,
  ConfigStep,
  AuthStep,
  ExtendedContextResolutionStep,
  DownloadAttachmentsStep,
  GenerationStep,
  TTSStep,
} from './pipeline/index.js';

const logger = createLogger('LLMGenerationHandler');

/**
 * Classify a pipeline-level failure for the user-facing errorInfo.
 *
 * An unreadable stored BYOK key is AUTHENTICATION plus the approved re-enter
 * copy as `userActionMessage` (bot-client renders it plainly, outside the
 * spoiler); the copy is built from the approved function, never `error.message`,
 * and `technicalMessage` is omitted (the spoiler carries category + ref only;
 * `technicalMessage` is log-only, and raw key-decryption text is already logged).
 * A failed stored-key READ is a transient SERVER_ERROR:
 * the key was never seen, so neither the re-enter copy nor guest mode applies.
 * TRANSIENT is a label; `shouldRetry` stays false and resending is the user's lever (TASK-1497).
 * A failed DownloadAttachments step is MEDIA_NOT_FOUND; anything else is UNKNOWN
 * with `technicalMessage` populated for log/diagnostic use.
 */
function classifyPipelineFailure(
  error: unknown,
  failedStep: string | undefined,
  technicalMessage: string
): {
  category: ApiErrorCategory;
  type: ApiErrorType;
  errorInfoMessages: { technicalMessage?: string; userActionMessage?: string };
} {
  if (error instanceof ApiKeyLookupError) {
    return {
      category: ApiErrorCategory.SERVER_ERROR,
      type: ApiErrorType.TRANSIENT,
      errorInfoMessages: { technicalMessage },
    };
  }
  if (error instanceof UndecryptableApiKeyError) {
    return {
      category: ApiErrorCategory.AUTHENTICATION,
      type: ApiErrorType.PERMANENT,
      errorInfoMessages: { userActionMessage: undecryptableApiKeyMessage(error.provider) },
    };
  }
  return {
    category:
      failedStep === 'DownloadAttachments'
        ? ApiErrorCategory.MEDIA_NOT_FOUND
        : ApiErrorCategory.UNKNOWN,
    type: ApiErrorType.PERMANENT,
    errorInfoMessages: { technicalMessage },
  };
}

/**
 * Handler for LLM generation jobs
 *
 * Uses the Pipeline Pattern to process jobs through discrete steps:
 * 1. ValidationStep - Validates job data against schema
 * 2. NormalizationStep - Normalizes legacy data formats (roles, timestamps)
 * 3. ConfigStep - Resolves LLM config with user overrides
 * 4. AuthStep - Resolves API key (BYOK) and handles guest mode
 * 5. ExtendedContextResolutionStep - Resolves `extendedContextAttachments` once,
 *    so no later step has to read meaning into the field being absent
 * 6. DownloadAttachmentsStep - Fetches attachment bytes from Discord CDN and
 *    embeds them as data URLs (replaces the old sync download in api-gateway)
 * 7. DependencyStep - Fetches preprocessing results (audio/image) from Redis
 * 8. ContextStep - Prepares conversation history and participants
 * 9. GenerationStep - Calls RAG service to generate response
 * 10. TTSStep - Synthesizes audio from response text (non-critical, graceful degradation)
 *
 * Most steps are stateless - context flows through as function arguments,
 * ensuring thread safety when handling concurrent jobs. One exception:
 * DownloadAttachmentsStep rewrites `job.data.context.attachments[].url` to
 * data URLs in-place so every later step sees the pre-downloaded bytes
 * without a new cross-step contract. Safe because `job.data` is this
 * worker's own deserialized copy of the BullMQ payload; the mutation is
 * not visible to Redis or to other workers.
 *
 * ## Error Handling / Failure Behavior
 *
 * **All pipeline steps are critical** - any failure stops the pipeline and returns
 * an error result. There are no "optional" steps that can be skipped on failure.
 *
 * **ValidationStep** runs outside try/catch:
 * - Validation errors indicate programming errors (malformed job data)
 * - These propagate as exceptions and fail the BullMQ job directly
 * - No error result is returned; the job goes to the failed queue
 *
 * **Steps 2-10** run inside try/catch:
 * - Errors are caught and converted to error results with `success: false`
 * - Error results include `failedStep` and `lastSuccessfulStep` for debugging
 * - These are "soft failures" - the job completes but reports an error to the client
 * - A failed stored-key read (`ApiKeyLookupError`) is no exception: it soft-fails as a
 *   transient SERVER_ERROR, so the user can resend (whether BullMQ retries LLM jobs at
 *   all is TASK-1497's question)
 *
 * This design ensures:
 * - Thrown exceptions (validation errors) are the only path to the BullMQ failed queue
 * - Application-level errors (API rate limits, model unavailable) return error messages to users
 * - Debugging information is always available in the error result metadata
 */
export class LLMGenerationHandler {
  private readonly pipeline: IPipelineStep[];

  constructor(
    ragService: ConversationalRAGService,
    private readonly prisma: PrismaClient,
    apiKeyResolver?: ApiKeyResolver,
    options: {
      configResolver?: LlmConfigResolver;
      embeddingService?: EmbeddingServiceInterface;
      cascadeResolver?: ConfigCascadeResolver;
      ttsConfigResolver?: TtsConfigResolver;
      sttResolver?: SttResolver;
    } = {}
  ) {
    const { configResolver, embeddingService, cascadeResolver, ttsConfigResolver, sttResolver } =
      options;

    // Tier-aware quota fallback (profiles Phase 0): both hooks share the
    // worker-local doom-caches and the resolver's admin-default readers.
    // Wired only when the full dependency set exists (production always;
    // test fixtures that omit resolvers get the disabled passthrough).
    const quotaFallbackCaches: QuotaFallbackCaches = {
      creditExhaustion: creditExhaustionCache,
      keyInvalid: keyInvalidCache,
      rateLimit: rateLimitCache,
      catalogPresence: checkModelListedInCatalog,
    };
    const quotaFallbackDeps: QuotaFallbackDeps | undefined =
      configResolver !== undefined && apiKeyResolver !== undefined
        ? {
            configResolver,
            caches: quotaFallbackCaches,
            // Never-throwing by contract (see ApiKeyResolver): these run
            // inside the runner's error handling, where a fresh throw would
            // replace the original quota error.
            resolveSystemKey: () => apiKeyResolver.resolveSystemOpenRouterKey(),
            resolveUserOpenRouterKey: userId => apiKeyResolver.resolveUserOpenRouterKey(userId),
          }
        : undefined;
    // Build the pipeline with all steps
    // Order matters: each step may depend on results from previous steps
    //
    // Pipeline Order Rationale:
    // - ValidationStep: Must be first to validate job data before any processing
    // - NormalizationStep: Normalizes legacy data formats (roles, timestamps) after validation.
    //   Handles "User"/"Assistant" → "user"/"assistant" and Date → ISO string conversions.
    //   Must run before any step that processes conversation history.
    // - ConfigStep: Resolves LLM config (needed by AuthStep for BYOK validation)
    // - AuthStep: Resolves API key (BYOK/system) and guest mode flags
    // - DownloadAttachmentsStep: Fetches Discord CDN bytes and embeds them as data: URLs.
    //   Runs before DependencyStep so extended-context vision processing consumes
    //   pre-downloaded bytes instead of re-fetching per attachment.
    //   MultimodalProcessor's plain-WebM sniff (multimodal/plainWebmAudioSniff.ts)
    //   relies on this ordering too — it reads the data: URL DownloadAttachmentsStep
    //   already produced, so moving attachment processing ahead of it would
    //   re-download every plain video/webm from the CDN.
    // - DependencyStep: Fetches preprocessing results AND processes extended context attachments.
    //   Runs after AuthStep because extended context vision processing needs the user's BYOK key
    //   to avoid leaking system API keys.
    //   DependencyStep only reads from Redis (preprocessing jobs) and calls MultimodalProcessor,
    //   neither of which depend on running before Config/Auth.
    // - ContextStep: Builds conversation history (needs preprocessing from DependencyStep)
    // - GenerationStep: Calls RAG service (needs all prior context)
    // The worker persists rich attachment descriptions onto the trigger
    // user message post-vision (its own Prisma — an AI-domain write, same
    // class as memory writes).
    const visionDescriptionWriter = new VisionDescriptionWriter(
      new ConversationHistoryService(prisma),
      (scope, triggerMessageId, stt) =>
        writeTriggerVoiceTranscriptionMetadata(prisma, scope, triggerMessageId, stt)
    );

    this.pipeline = [
      new ValidationStep(),
      new NormalizationStep(),
      new ConfigStep(cascadeResolver),
      new AuthStep(apiKeyResolver, configResolver, undefined, sttResolver, {
        quotaFallbackCaches,
        zaiFreeTierAdmission,
      }),
      // Must precede DownloadAttachmentsStep: it resolves
      // `extendedContextAttachments` once so no later step interprets the
      // field's absence, and it puts extended-context images through the same
      // download + queue-age gate as trigger attachments.
      new ExtendedContextResolutionStep(),
      new DownloadAttachmentsStep(),
      new DependencyStep(apiKeyResolver, visionDescriptionWriter),
      // Handler (and thus this pipeline) is constructed once at worker
      // startup — the data source, assembler, and their wrapped services are
      // constructed once here, not re-allocated per job.
      buildContextStep(prisma, apiKeyResolver),
      new GenerationStep(ragService, prisma, embeddingService, quotaFallbackDeps, {
        freeTierQuota: freeTierRequestQuota,
        onZaiFreeTierFailure: zaiFreeTierFailureReactor,
      }),
      new TTSStep(ttsConfigResolver),
    ];
  }

  /**
   * Process LLM generation job through the pipeline
   */
  async processJob(job: Job<LLMGenerationJobData>): Promise<LLMGenerationResult> {
    const startTime = Date.now();

    // Initialize context - this is the only state, and it's scoped to this call
    let context: GenerationContext = {
      job,
      startTime,
    };

    // Run validation first (outside try/catch so validation errors propagate)
    // Validation errors indicate programming errors and should fail the job
    const validationStep = this.pipeline[0];
    context = await validationStep.process(context);

    logger.info(
      { jobId: job.id, requestId: job.data.requestId, personality: job.data.personality?.name },
      'Processing job through pipeline'
    );

    // Track which step we're on for error reporting
    let currentStepName = 'unknown';
    let lastSuccessfulStep = 'ValidationStep';

    try {
      // Execute remaining pipeline steps in order (skip validation, already done)
      for (let i = 1; i < this.pipeline.length; i++) {
        const step = this.pipeline[i];
        currentStepName = step.name;

        logger.debug({ jobId: job.id, step: step.name }, 'Executing pipeline step');

        context = await step.process(context);
        lastSuccessfulStep = step.name;
      }

      // Verify we have a result
      if (!context.result) {
        throw new Error('Pipeline completed but no result was generated');
      }

      // Success-path diagnostic store runs here, after TTSStep, so TTS attribution
      // lands in the saved log (error paths store inside GenerationStep).
      persistSuccessDiagnostic(this.prisma, context);

      const processingTimeMs = Date.now() - startTime;
      logger.info(
        { jobId: job.id, processingTimeMs, success: context.result.success },
        'Job completed'
      );

      return context.result;
    } catch (error) {
      const processingTimeMs = Date.now() - startTime;

      logger.error(
        {
          err: error,
          jobId: job.id,
          processingTimeMs,
          failedStep: currentStepName,
          lastSuccessfulStep,
        },
        'Pipeline failed'
      );

      // Classification rules: see `classifyPipelineFailure`.
      const technicalMessage = error instanceof Error ? error.message : String(error);
      const { category, type, errorInfoMessages } = classifyPipelineFailure(
        error,
        currentStepName,
        technicalMessage
      );

      // Return error result with step information for debugging
      // Include model info if available (ConfigStep may have populated it)
      return {
        requestId: job.data.requestId,
        success: false,
        error: technicalMessage,
        personalityErrorMessage: job.data.personality.errorMessage,
        errorInfo: {
          type,
          category,
          userMessage: USER_ERROR_MESSAGES[category],
          ...errorInfoMessages,
          referenceId: job.id ?? randomUUID(),
          shouldRetry: false,
        },
        metadata: {
          processingTimeMs,
          failedStep: currentStepName,
          lastSuccessfulStep,
          errorStack: error instanceof Error ? error.stack : undefined,
          // Include model/provider/config info (from context if available, otherwise from job data)
          modelUsed: context.config?.effectivePersonality.model ?? job.data.personality.model,
          providerUsed: context.auth?.provider,
          configSource: context.config?.configSource,
          isGuestMode: context.auth?.isGuestMode ?? false,
          footerStyle: context.configOverrides?.footerStyle,
        },
      };
    }
  }
}
