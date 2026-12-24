/**
 * Image Description Job Processor
 *
 * Handles image description preprocessing jobs.
 * Processes image attachments using vision models to generate descriptions.
 * Results are stored in Redis for dependent jobs to consume.
 */

import { type Job } from 'bullmq';
import { AIProvider } from '@tzurot/common-types/constants/ai';
import { CONTENT_TYPES } from '@tzurot/common-types/constants/media';
import { TIMEOUTS } from '@tzurot/common-types/constants/timing';
import {
  type ImageDescriptionJobData,
  type ImageDescriptionResult,
  imageDescriptionJobDataSchema,
} from '@tzurot/common-types/types/jobs';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { payerIdOf } from '@tzurot/common-types/utils/payerId';
import { attachmentUrlShape, filenameShape } from '@tzurot/common-types/utils/logContentPreview';
import { describeImage } from '../services/MultimodalProcessor.js';
import { describeImageWithFallback } from '../services/multimodal/describeImageWithFallback.js';
import { withRetry } from '../utils/retry.js';
import { mapWithConcurrency } from '../utils/mapWithConcurrency.js';
import { shouldRetryError, getErrorLogContext } from '../utils/apiErrorParser.js';
import type { ApiKeyResolver } from '../services/ApiKeyResolver.js';
import { provenanceFromResolution, resolveEffectiveTier } from '../services/effectiveTier.js';
import {
  type VisionConfigResult,
  type ResolveVisionConfigOptions,
} from '../services/multimodal/visionAuthResolver.js';

import { VISION_PLACEHOLDER_PREFIX } from '../services/multimodal/visionDescriptionValidity.js';
import { VISION_ATTACHMENT_CONCURRENCY } from '../services/multimodal/constants.js';

const logger = createLogger('ImageDescriptionJob');

/**
 * Vision retry cap: 2 attempts (1 initial + 1 retry). LangChain's 90s internal
 * timeout fires deterministically on provider stalls; retrying beyond 2 attempts
 * doubled wait time without measurable recovery.
 * Revisit after telemetry confirms TIMEOUT retry-success-rate.
 */
const VISION_MAX_ATTEMPTS = 2;

/** Result of processing a single image */
interface ImageProcessResult {
  url: string;
  description?: string;
  error?: string;
  success: boolean;
}

/**
 * Synthesize the legacy no-resolver auth result. Only the legacy test-fixture
 * path reaches this — production always wires an `apiKeyResolver`, and that
 * path hands the auth INPUTS to the fallback loop instead of pre-resolving
 * (see `resolveImageJobAuth`).
 */
function resolveVisionApiKey(): VisionConfigResult {
  // Legacy/no-resolver path: proceed with no user key. `describeImage`
  // self-selects the model (model omitted). `createChatModel` takes the system
  // OpenRouter key only for a FREE model; this call is not marked `botPays`,
  // so a self-selected paid model with no key throws rather than billing the
  // bot. The resolver-wired path never reaches here (it hands the auth INPUTS
  // to the fallback loop instead — see resolveImageJobAuth).
  return {
    kind: 'resolved',
    config: {
      apiKey: '',
      provider: AIProvider.OpenRouter,
      model: '',
      source: 'system',
      isGuestMode: false,
      // Legacy system-key arm: no user key, so no per-key opt-out to carry.
      providerRoutingOptOut: false,
    },
  };
}

/** Per-image auth for `processImageDescriptionJob` — either the fallback-loop INPUTS or legacy pre-resolved fields. */
interface ImageJobAuth {
  /** Present on the resolver-wired path → routes to `describeImageWithFallback`. */
  visionAuth?: ResolveVisionConfigOptions;
  isGuestMode: boolean;
  userApiKey: string | undefined;
  visionProvider: AIProvider | undefined;
  visionModel: string | undefined;
  apiKeySource: 'user' | 'system';
}

/**
 * Derive genuine guest-ness for the resolver-wired auth path: guest means no BYOK key in
 * EITHER chat-capable provider (mirrors `CHAT_CAPABLE_PROVIDERS`), not just OpenRouter. The
 * OpenRouter lookup is the primary probe — a system-key fallback there (`isGuestMode: true`)
 * is exactly the signal `visionAuthResolver`'s guest arm forwards. The ZaiCoding probe only
 * runs when that primary probe already says system, since an OpenRouter user-key result
 * already proves the user isn't a guest and skipping keeps the common authenticated case a
 * single lookup.
 *
 * Any throw (notably when no key exists anywhere at all) degrades to `false` — today's
 * behavior — rather than failing the job; a guest-mode misclassification only costs the
 * piggyback tier's eligibility, not correctness. A stored OpenRouter row that will not
 * decrypt (`UndecryptableApiKeyError`) or a failed key read (`ApiKeyLookupError`) also
 * throws here, so that user is treated as authenticated and loses only guest piggyback eligibility.
 */
async function resolveGuestMode(apiKeyResolver: ApiKeyResolver, userId: string): Promise<boolean> {
  try {
    const result = await apiKeyResolver.resolveApiKey(userId, AIProvider.OpenRouter);
    if (
      resolveEffectiveTier({
        keyProvenance: provenanceFromResolution(result.source, result.apiKey),
      }) === 'paid'
    ) {
      return false;
    }
    const zaiCodingKey = await apiKeyResolver.tryResolveUserKey(userId, AIProvider.ZaiCoding);
    return zaiCodingKey === null;
  } catch (error) {
    logger.warn(
      { err: error, userId },
      'Guest-mode derivation failed for image job auth — treating as authenticated'
    );
    return false;
  }
}

/**
 * Resolve per-image auth for the job:
 * - Resolver wired (production): hand the auth INPUTS to the fallback loop, which resolves
 *   per tier + retries down the model chain + renders the "configure your key" placeholder on
 *   auth-exhaustion. We do NOT pre-resolve — a pre-resolve's broad-free-fallback would consume
 *   the daily free-vision quota a SECOND time against the loop's own once-per-request consume.
 *   `isGuestMode` is derived by `resolveGuestMode` at the call site from a real resolver lookup and
 *   forwarded here, so the loop's guest piggyback tier sees genuine guest-ness for this user
 *   rather than a hardcoded value.
 * - No resolver (legacy test path): resolve once (always synthesizes a `resolved` config, never
 *   fail-fast) and expose the pre-resolved fields for the single-model describeImage.
 *
 * `admissionRequestId` is the free-tier admission anchor and is deliberately the
 * MESSAGE-level id, not the per-job suffixed one — so every vision consult arising from
 * one Discord message shares a single window slot instead of each image job opening its own.
 */
function resolveImageJobAuth(
  apiKeyResolver: ApiKeyResolver | undefined,
  userId: string,
  personality: ImageDescriptionJobData['personality'],
  admissionRequestId: string,
  isGuestMode: boolean
): ImageJobAuth {
  const base: ImageJobAuth = {
    isGuestMode: false,
    userApiKey: undefined,
    visionProvider: undefined,
    visionModel: undefined,
    apiKeySource: 'system',
  };
  if (apiKeyResolver !== undefined) {
    return {
      ...base,
      visionAuth: {
        personality,
        mainProvider: undefined,
        mainApiKey: undefined,
        // Real guest-ness (see resolveGuestMode) — this is what makes the piggyback
        // tier reachable for a genuine guest's own current-message images, not just
        // extended-context ones.
        isGuestMode,
        userId,
        requestId: admissionRequestId,
        apiKeyResolver,
      },
    };
  }
  const authResult = resolveVisionApiKey();
  if (authResult.kind !== 'resolved') {
    return base;
  }
  const { config } = authResult;
  // Normalize the synthesized empty sentinels back to `undefined` so `describeImage`
  // self-selects the model and `createChatModel` gets no empty Authorization header.
  const userApiKey = config.apiKey.length > 0 ? config.apiKey : undefined;
  return {
    isGuestMode: config.isGuestMode,
    userApiKey,
    visionModel: config.model.length > 0 ? config.model : undefined,
    apiKeySource: config.source,
    visionProvider: userApiKey !== undefined ? config.provider : undefined,
  };
}

/**
 * Per-image processing context — options-bag bundles auth + diagnostic fields
 * to keep `processSingleImage` within the max-params lint limit.
 */
interface ProcessSingleImageOptions {
  attachment: ImageDescriptionJobData['attachments'][0];
  personality: ImageDescriptionJobData['personality'];
  isGuestMode: boolean;
  userApiKey: string | undefined;
  visionProvider: AIProvider | undefined;
  /**
   * Pre-resolved vision model from `resolveVisionConfig`. Forwarded to
   * `describeImage` so a forced free-tier downgrade is honored rather than
   * re-selected. `undefined` falls back to `describeImage`'s self-selection.
   */
  model: string | undefined;
  /**
   * Phase-4 vision fallback: the auth INPUTS. When present, the image routes through
   * `describeImageWithFallback` (per-tier auth + retry-down-the-chain, never throws — the
   * loop IS the retry, so no `withRetry` wrapper). When absent (legacy no-resolver path),
   * the single-model `describeImage` runs under `withRetry` with the pre-resolved fields.
   */
  visionAuth?: ResolveVisionConfigOptions;
  loggingContext: {
    userId?: string;
    apiKeySource?: 'user' | 'system';
    jobId?: string;
  };
}

/**
 * Process a single image attachment. With `visionAuth`, the fallback loop owns the retry
 * (down the model chain); otherwise the legacy single-model path retries in place.
 */
async function processSingleImage(options: ProcessSingleImageOptions): Promise<ImageProcessResult> {
  const {
    attachment,
    personality,
    isGuestMode,
    userApiKey,
    visionProvider,
    model,
    visionAuth,
    loggingContext,
  } = options;
  if (visionAuth !== undefined) {
    // The loop never throws — it returns a description or a placeholder — so there's no
    // withRetry (the tier walk IS the retry) and no catch: a placeholder is a valid result.
    // Attribution is not needed on this job's output — not threaded further.
    const { description } = await describeImageWithFallback(attachment, personality, visionAuth, {
      loggingContext,
    });
    return { url: attachment.url, description, success: true };
  }
  try {
    const result = await withRetry(
      () =>
        describeImage(attachment, personality, isGuestMode, userApiKey, {
          skipNegativeCache: true,
          provider: visionProvider,
          model,
          loggingContext: { ...loggingContext, provider: visionProvider },
        }),
      {
        maxAttempts: VISION_MAX_ATTEMPTS,
        globalTimeoutMs: TIMEOUTS.VISION_MODEL * VISION_MAX_ATTEMPTS,
        logger,
        operationName: `Image description (.${filenameShape(attachment.name)?.extension ?? 'unknown'})`,
        shouldRetry: shouldRetryError,
        // Enrich failure logs with errorCategory, statusCode, etc. so post-deploy
        // telemetry can answer: "retry success rate per errorCategory".
        getErrorContext: getErrorLogContext,
      }
    );
    return { url: attachment.url, description: result.value, success: true };
  } catch (error) {
    logger.warn(
      { urlShape: attachmentUrlShape(attachment.url), err: error },
      'Image description failed after retries - continuing with other images'
    );
    return {
      url: attachment.url,
      error: error instanceof Error ? error.message : String(error),
      success: false,
    };
  }
}

/**
 * Build error result when all images fail
 */
function buildAllFailedResult(
  requestId: string,
  results: ImageProcessResult[],
  totalImages: number,
  sourceReferenceNumber?: number
): ImageDescriptionResult {
  const failureDetails = results
    .filter(r => !r.success)
    .map(r => `${attachmentUrlShape(r.url)}: ${r.error}`)
    .join('; ');

  logger.error({ requestId, totalImages, failureDetails }, 'All image descriptions failed');

  return {
    requestId,
    success: false,
    error: `All images failed processing. Details: ${failureDetails}`,
    sourceReferenceNumber,
  };
}

/**
 * Process image description job
 *
 * @param job - BullMQ job with image description data
 * @param apiKeyResolver - Optional resolver for determining guest mode status
 */
export async function processImageDescriptionJob(
  job: Job<ImageDescriptionJobData>,
  apiKeyResolver?: ApiKeyResolver
): Promise<ImageDescriptionResult> {
  const startTime = Date.now();

  // Validate job payload against schema (contract testing)
  const validation = imageDescriptionJobDataSchema.safeParse(job.data);
  if (!validation.success) {
    logger.error({ jobId: job.id, errors: validation.error.format() }, 'Job validation failed');
    throw new Error(`Image description job validation failed: ${validation.error.message}`);
  }

  const { requestId, attachments, personality, context, sourceReferenceNumber, parentRequestId } =
    job.data;

  logger.info(
    { jobId: job.id, requestId, imageCount: attachments.length, personalityName: personality.name },
    'Processing image description job'
  );

  // Keys follow whoever pays; the log fields below stay the author's.
  const payerId = payerIdOf(context);
  const resolvedGuestMode =
    apiKeyResolver !== undefined ? await resolveGuestMode(apiKeyResolver, payerId) : false;

  const { visionAuth, isGuestMode, userApiKey, visionProvider, visionModel, apiKeySource } =
    resolveImageJobAuth(
      apiKeyResolver,
      payerId,
      personality,
      parentRequestId ?? requestId,
      resolvedGuestMode
    );

  const loggingContext = {
    userId: context.userId,
    apiKeySource,
    jobId: typeof job.id === 'string' ? job.id : undefined,
  };

  try {
    // Validate attachments
    for (const attachment of attachments) {
      if (!attachment.contentType.startsWith(CONTENT_TYPES.IMAGE_PREFIX)) {
        throw new Error(`Invalid attachment type: ${attachment.contentType}. Expected image.`);
      }
    }

    // Process all images in parallel, bounded to VISION_ATTACHMENT_CONCURRENCY in flight,
    // with graceful degradation
    const results = await mapWithConcurrency(
      attachments,
      VISION_ATTACHMENT_CONCURRENCY,
      attachment =>
        processSingleImage({
          attachment,
          personality,
          isGuestMode,
          userApiKey,
          visionProvider,
          model: visionModel,
          visionAuth,
          loggingContext,
        })
    );

    // Filter for successful descriptions
    const descriptions = results
      .filter(
        (r): r is ImageProcessResult & { description: string } =>
          r.success && r.description !== undefined
      )
      .map(r => ({ url: r.url, description: r.description }));

    // Placeholder-shaped "descriptions" (the '[Image ...' render of a failure)
    // ARE the wired path's failure mode — the loop never throws, so counting
    // only missing descriptions pins failedCount at 0 and mutes failure-rate
    // monitoring entirely. Placeholder-as-content stays (deliberate design);
    // this restores the signal only.
    const placeholderCount = descriptions.filter(d =>
      d.description.trim().startsWith(VISION_PLACEHOLDER_PREFIX)
    ).length;
    const failedCount = results.length - descriptions.length + placeholderCount;

    if (descriptions.length === 0) {
      return buildAllFailedResult(requestId, results, attachments.length, sourceReferenceNumber);
    }

    if (failedCount > 0) {
      logger.warn(
        { requestId, successCount: descriptions.length, failedCount },
        'Some images failed processing - proceeding with partial results'
      );
    }

    const processingTimeMs = Date.now() - startTime;
    logger.info(
      { jobId: job.id, requestId, processingTimeMs, imageCount: descriptions.length },
      'Image description completed'
    );

    return {
      requestId,
      success: true,
      descriptions,
      sourceReferenceNumber,
      metadata: { processingTimeMs, imageCount: descriptions.length, failedCount },
    };
  } catch (error) {
    const processingTimeMs = Date.now() - startTime;
    logger.error({ err: error, jobId: job.id, requestId }, 'Image description failed');

    return {
      requestId,
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      sourceReferenceNumber,
      metadata: { processingTimeMs, imageCount: attachments.length },
    };
  }
}
