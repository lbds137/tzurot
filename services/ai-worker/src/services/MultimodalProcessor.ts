/**
 * Multimodal Content Processor (Orchestrator)
 *
 * Coordinates processing of images and audio to extract text descriptions/transcriptions.
 * Delegates to specialized processors:
 * - VisionProcessor: Image descriptions using vision models
 * - AudioProcessor: Audio transcriptions via ElevenLabs STT or voice-engine
 *
 * This allows multimodal content to be:
 * 1. Stored as text in conversation history (for long-term context)
 * 2. Embedded and retrieved in RAG/LTM systems
 * 3. Used with personality's system prompt (including jailbreaks)
 */

import { AttachmentType } from '@tzurot/common-types/constants/media';
import { getSystemSetting } from '@tzurot/common-types/services/SystemSettingsService';
import { RETRY_CONFIG } from '@tzurot/common-types/constants/timing';
import { type AttachmentMetadata } from '@tzurot/common-types/types/schemas/discord';
import { classifyForPreprocessing } from '@tzurot/common-types/utils/attachmentPreprocessingPlan';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { type AttachmentDescriptionAttribution } from '@tzurot/common-types/types/diagnostic';
import { type SttDispatch } from '@tzurot/common-types/types/sttProvider';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { filenameShape } from '@tzurot/common-types/utils/logContentPreview';
import { withParallelRetry } from '../utils/parallelRetry.js';
import { shouldRetryError, parseApiError } from '../utils/apiErrorParser.js';
import { describeImage, type VisionLoggingContext } from './multimodal/VisionProcessor.js';
import { describeImageWithFallback } from './multimodal/describeImageWithFallback.js';
import { type ResolveVisionConfigOptions } from './multimodal/visionAuthResolver.js';
import type { KeyProvenance } from './effectiveTier.js';
import { transcribeAudio } from './multimodal/AudioProcessor.js';
import { VISION_ATTACHMENT_CONCURRENCY } from './multimodal/constants.js';
import { isDeterministicSttRejection } from './multimodal/sttRejection.js';
import { sniffPlainWebmForAudioOnly } from './multimodal/plainWebmAudioSniff.js';

const logger = createLogger('MultimodalProcessor');

// Re-export public functions for backwards compatibility
export { describeImage, deriveApiKeySource } from './multimodal/VisionProcessor.js';
export { transcribeAudio } from './multimodal/AudioProcessor.js';

export interface ProcessedAttachment {
  type: AttachmentType;
  description: string; // Text description/transcription for history
  originalUrl: string; // For current turn (send raw media)
  metadata: AttachmentMetadata;
  /** Which vision model produced `description`; null for placeholders and non-image attachments. */
  attribution?: AttachmentDescriptionAttribution | null;
  /**
   * The description is a processing-failure notice, not content. Set for
   * every failure kind (audio, image, file); currently read only by the
   * audio render, which skips the voice-transcript wrapper for it.
   */
  processingFailed?: boolean;
  /** Internal STT engine identifier for audio attachments (not user-visible). */
  sttEngine?: string;
  /** Internal STT engine/model version identifier for audio attachments (not user-visible). */
  sttVersion?: string;
}

/**
 * Auth + diagnostic options for vision/audio processing — bundled to keep param count
 * within max-params and mirror the per-call-site context plumbing.
 */
export interface ProcessAttachmentOptions {
  /** Whether user is in guest mode (uses free models) */
  isGuestMode: boolean;
  /**
   * API key for the single-model `describeImage` path, used only when there is no
   * `visionAuth`. Nothing here checks that it belongs to the vision model's
   * provider; with `visionAuth`, each tier resolves its own key.
   */
  userApiKey?: string;
  /**
   * Resolved STT dispatch (provider + matching BYOK key when applicable).
   * Computed once at the pipeline-step level via SttResolver so per-user
   * preferences are honored on in-band attachment transcription, not just
   * on the dedicated AudioTranscriptionJob path.
   */
  sttDispatch?: SttDispatch;
  /** Diagnostic context for vision-failure logging + source-aware fallback strings */
  loggingContext?: VisionLoggingContext;
  /**
   * Phase-4 vision fallback: the auth INPUTS (not a pre-resolved config). When present,
   * image attachments route through `describeImageWithFallback`, which resolves auth
   * per fallback tier and retries down the chain on a retryable failure. When absent
   * (legacy / no-`apiKeyResolver` paths), images use the single-model `describeImage`
   * with `userApiKey` above.
   */
  visionAuth?: ResolveVisionConfigOptions;
}

/**
 * The legacy single-model `describeImage` dispatch inputs. Both the caller-supplied
 * branch and the shared-asset branch are checked against this one shape.
 */
type LegacyDescribeDispatch = Pick<ProcessAttachmentOptions, 'isGuestMode' | 'userApiKey'> & {
  /** Forced model; only the shared-asset arm sets one. */
  model: string | undefined;
  /** Set only on the shared-asset arm, which is instance-funded. */
  keyProvenance?: KeyProvenance;
  providerRoutingOptOut?: boolean;
  /** Set only on the instance-funded shared-asset arm; the user arm never carries it. */
  botPays?: true;
};

/**
 * Re-shape vision auth so the call is funded and configured by the INSTANCE
 * rather than by the user who happened to trigger it.
 *
 * A sticker description is keyed by the sticker's immutable snowflake and
 * shared: every user and every character reads the same record, and only a
 * describe at an equal or higher vision tier replaces it (pinned in
 * `AssetDescriptionStore.test.ts`). Two consequences follow, and the second is
 * the one that actually decides it:
 *
 * - Billing a BYOK user for a permanent shared artifact is surprising ("why was
 *   I charged for a sticker I sent once?").
 * - More importantly, under first-sighter-pays the artifact's QUALITY becomes a
 *   lottery: whoever sights a sticker first decides, via their key's model, how
 *   well it is described for later readers at that tier or below. Instance-funded means
 *   instance-CONFIGURED — the operator's vision settings write the permanent
 *   record.
 *
 * Expressed by clearing the user-attributed inputs, which routes the existing
 * resolver down its system-key path. Deliberately NOT a new auth branch: the
 * fallback chain, quota handling, and failure rendering all stay shared.
 */
function asInstanceFundedAuth(base: ResolveVisionConfigOptions): ResolveVisionConfigOptions {
  return {
    ...base,
    isGuestMode: true,
    userId: undefined,
    mainApiKey: undefined,
    mainProvider: undefined,
  };
}

/**
 * The model that writes a permanent shared-asset description.
 *
 * MUST be paired with {@link asInstanceFundedAuth} and passed as an explicit
 * model override, because `isGuestMode` is not only an auth signal in this
 * codebase — `selectVisionModel` reads it as a TIER selector and free-forces
 * the model at every priority level, and `composeVisionTiers` uses it to pick
 * the chain's floor. Setting it for auth purposes alone would therefore
 * collapse every sticker onto the free vision floor, which is the exact
 * opposite of "the operator's settings write the permanent record" — and
 * permanently so, since the description is cached under an immutable snowflake
 * and the canonical cache's tier-promotion can never fire for an asset whose
 * every describe is pinned to the lowest tier.
 *
 * Uses the operator's configured paid floor rather than the personality's own
 * vision model on purpose: the artifact is shared, so ONE operator-chosen model
 * should write it regardless of which character happened to see the sticker
 * first. That also keeps the record reproducible — the same sticker gets the
 * same treatment everywhere.
 *
 * ACCEPTED LIMIT: that guarantee covers the PRIMARY attempt only. If the pinned
 * model fails on a retryable category, the fallback chain's lower tiers still
 * degrade to the free floor (`composeVisionTiers` picks the floor from
 * `isGuestMode`, and the resolver force-downgrades every non-primary tier for a
 * guest). So a sticker whose paid describe fails can still end up with a
 * free-tier description. Deliberate: "free but described" beats "undescribed",
 * and it matches the degradation every other guest-path call already gets.
 * The durable store is tier-aware (an equal or higher tier replaces the row;
 * pinned in `AssetDescriptionStore.test.ts`). The describe gates treat a row
 * below the caller's tier as a miss (pinned in `visionDescribeGates.test.ts`),
 * except when the caller's model has a cached failure — then the row serves
 * instead of the placeholder, also pinned in `visionDescribeGates.test.ts` —
 * so when a higher-tier caller reaches the row with no cached failure it
 * re-describes, and a successful describe upgrades it. Callers at or below the
 * row's tier are served the row's description.
 */
export function sharedAssetVisionModel(): string {
  return getSystemSetting('fallbackVisionModel');
}

/** Internal per-attachment outcome carrying retry classification without leaking it onto `ProcessedAttachment`. */
interface SingleAttachmentOutcome {
  processed: ProcessedAttachment;
  failureKind?: 'transient' | 'permanent';
}

/** Transcribe an audio attachment and shape the result; `prefetched` carries bytes a caller already fetched. */
async function transcribeAudioAttachment(
  attachment: AttachmentMetadata,
  sttDispatch: SttDispatch | undefined,
  prefetched?: ArrayBuffer
): Promise<SingleAttachmentOutcome> {
  // In-band attachment STT honors the user's resolved STT preference (or
  // the voice-engine fallback when no caller computed one).
  const dispatch: SttDispatch = sttDispatch ?? { provider: 'voice-engine' };
  const transcribed = await transcribeAudio(attachment, dispatch, prefetched);
  logger.info(
    {
      file: filenameShape(attachment.name),
      requestedSttProvider: dispatch.provider,
      actualSttProvider: transcribed.actualProvider,
    },
    'Processed audio attachment'
  );
  return {
    processed: {
      type: AttachmentType.Audio,
      description: transcribed.text,
      originalUrl: attachment.url,
      metadata: attachment,
      ...(transcribed.sttEngine !== undefined ? { sttEngine: transcribed.sttEngine } : {}),
      ...(transcribed.sttVersion !== undefined ? { sttVersion: transcribed.sttVersion } : {}),
    },
  };
}

/**
 * Process a single image attachment (including shared-asset instance funding).
 */
async function processImageAttachment(
  attachment: AttachmentMetadata,
  personality: LoadedPersonality,
  options: ProcessAttachmentOptions
): Promise<SingleAttachmentOutcome> {
  const { isGuestMode, userApiKey, loggingContext = {}, visionAuth } = options;
  // A shared asset is instance-funded on EVERY path, not just the one the
  // primary caller uses. Deciding it here — rather than at each
  // `processAttachments` call site — is deliberate: several callers omit the
  // `visionAuth` bundle entirely (DependencyStep's legacy branch, the RAG
  // sites without an apiKeyResolver), and a rule enforced at N
  // call sites is a rule that silently stops holding at the N+1th.
  const isSharedAsset = attachment.isSticker === true;

  // EVERY caller-supplied dispatch input is replaced for a shared asset, in
  // one literal rather than field-by-field at the call. The caller resolved
  // its dispatch inputs for the TRIGGERING USER; a shared asset uses none of
  // that, and overriding only some of them produces mismatched pairs — a
  // stale key or tier silently un-does the instance-funding rule. Keeping them
  // adjacent is what makes a future addition visibly belong here too.
  const dispatch: LegacyDescribeDispatch = isSharedAsset
    ? {
        isGuestMode: true,
        userApiKey: undefined,
        // Not optional polish — see sharedAssetVisionModel: the auth re-shape
        // sets `isGuestMode`, which doubles as a tier selector, so without an
        // explicit model the description lands on the free floor forever.
        model: sharedAssetVisionModel(),
        // Instance-funded: never a user key, so the pinned routing stays.
        keyProvenance: 'system',
        providerRoutingOptOut: false,
        // The bot's own OpenRouter key pays on the no-auth describe path (a
        // shared asset with no visionAuth), where no per-tier key is resolved.
        botPays: true,
      }
    : { isGuestMode, userApiKey, model: undefined };

  // Phase-4 path: when the caller supplied auth inputs, retry down the fallback chain
  // (the wrapper resolves per-tier auth + never throws). Otherwise fall back to the
  // single-model describeImage (legacy / no-resolver path).
  const effectiveAuth =
    visionAuth !== undefined && isSharedAsset ? asInstanceFundedAuth(visionAuth) : visionAuth;
  let description: string;
  let attribution: AttachmentDescriptionAttribution | null = null;
  let failureKind: 'transient' | 'permanent' | undefined;
  if (effectiveAuth !== undefined) {
    const result = await describeImageWithFallback(attachment, personality, effectiveAuth, {
      loggingContext,
      model: dispatch.model,
    });
    description = result.description;
    attribution = result.attribution;
    failureKind = result.failureKind;
  } else {
    description = await describeImage(
      attachment,
      personality,
      dispatch.isGuestMode,
      dispatch.userApiKey,
      {
        skipNegativeCache: true,
        loggingContext,
        model: dispatch.model,
        keyProvenance: dispatch.keyProvenance,
        providerRoutingOptOut: dispatch.providerRoutingOptOut,
        botPays: dispatch.botPays,
        onAttribution: a => {
          attribution = a;
        },
      }
    );
  }
  logger.info({ file: filenameShape(attachment.name) }, 'Processed image attachment');
  return {
    processed: {
      type: AttachmentType.Image,
      description,
      originalUrl: attachment.url,
      metadata: attachment,
      attribution,
      ...(failureKind !== undefined ? { processingFailed: true } : {}),
    },
    ...(failureKind !== undefined ? { failureKind } : {}),
  };
}

/**
 * Process a single attachment (helper function for retry logic)
 */
async function processSingleAttachment(
  attachment: AttachmentMetadata,
  personality: LoadedPersonality,
  options: ProcessAttachmentOptions
): Promise<SingleAttachmentOutcome> {
  // The gateway's classifier: audio-or-voice first, then image, else file.
  const kind = classifyForPreprocessing(attachment);
  if (kind === 'image') {
    return processImageAttachment(attachment, personality, options);
  } else if (kind === 'audio') {
    return transcribeAudioAttachment(attachment, options.sttDispatch);
  }

  // A voice recording re-uploaded as a plain file arrives `video/webm` with
  // no voice flag; its bytes decide whether it is audio.
  const audioOnly = await sniffPlainWebmForAudioOnly(attachment);
  if (audioOnly !== null) {
    logger.info(
      { file: filenameShape(attachment.name), byteLength: audioOnly.byteLength },
      'Plain WebM upload is audio-only; routing to STT'
    );
    return transcribeAudioAttachment(attachment, options.sttDispatch, audioOnly);
  }

  // No processor exists for this content-type (video, documents, archives…).
  // An audio-only WebM was already routed to STT above; this stub is what a
  // WebM with a video track (or any other unprocessed type) receives.
  // Return an honest stub rather than null: a null here used to fall into the
  // failure-mapping in processAttachments, which fabricated an "Audio
  // transcription failed" description — a soundless video then read to the
  // model (and the user) as a broken voice message.
  logger.info(
    { file: filenameShape(attachment.name), contentType: attachment.contentType },
    'Attachment type unsupported — passing through as file stub'
  );
  return {
    processed: {
      type: AttachmentType.File,
      description: `Attachment type ${attachment.contentType} is not supported — content not analyzed`,
      originalUrl: attachment.url,
      metadata: attachment,
    },
  };
}

/**
 * Process all attachments to extract text descriptions.
 * Uses retryService for consistent parallel retry behavior (RETRY_CONFIG.MAX_ATTEMPTS = 3).
 */
export async function processAttachments(
  attachments: AttachmentMetadata[],
  personality: LoadedPersonality,
  options: ProcessAttachmentOptions
): Promise<ProcessedAttachment[]> {
  const { isGuestMode, userApiKey, sttDispatch, loggingContext = {}, visionAuth } = options;
  logger.info(
    {
      attachmentCount: attachments.length,
      personalityModel: personality.model,
      maxAttempts: RETRY_CONFIG.MAX_ATTEMPTS,
      isGuestMode,
      hasUserApiKey: userApiKey !== undefined,
      userId: loggingContext.userId,
      apiKeySource: loggingContext.apiKeySource,
    },
    'Processing attachments in parallel'
  );

  // Use retryService for consistent retry behavior.
  //
  // `describeImageWithFallback` degrades to a placeholder without throwing, so
  // `classifyResult` inspects its `failureKind`: a transiently exhausted vision
  // chain gets one delayed outer re-attempt (attempt 1 -> attempt 2 after
  // `RETRY_CONFIG.INITIAL_DELAY_MS`) and counts honestly as failed if still
  // exhausted; permanent failures (terminate category, user-key auth, all-failFast)
  // count as failed immediately without retrying. Thrown errors (audio/STT,
  // legacy single-model `describeImage`) keep up to `maxAttempts` via `shouldRetry`,
  // excluding deterministic STT rejections.
  //
  // Second-walk side effects: `zaiFreeTierAdmission.admit(userId, requestId)` is
  // idempotent per `(userId, requestId)` because `visionAuth.requestId` is passed
  // unchanged across both attempts; `visionFallbackQuota` meters per walk (a
  // system-key downgrade spends a second unit on attempt 2, capped at 2 total by
  // `attempt === 1`). Note that `retryDelayMs: RETRY_CONFIG.INITIAL_DELAY_MS`
  // applies to every retry round, including thrown audio/STT and legacy
  // single-model `describeImage` retries, not just vision placeholders.
  const results = await withParallelRetry(
    attachments,
    attachment =>
      processSingleAttachment(attachment, personality, {
        isGuestMode,
        userApiKey,
        sttDispatch,
        loggingContext,
        visionAuth,
      }),
    {
      maxAttempts: RETRY_CONFIG.MAX_ATTEMPTS,
      // Also bounds audio and document attachments on this path, not only images.
      concurrency: VISION_ATTACHMENT_CONCURRENCY,
      retryDelayMs: RETRY_CONFIG.INITIAL_DELAY_MS,
      logger,
      operationName: 'Attachment processing',
      shouldRetry: error => !isDeterministicSttRejection(error) && shouldRetryError(error),
      classifyResult: (outcome, attempt) => {
        if (outcome.failureKind === undefined) {
          return 'success';
        }
        return outcome.failureKind === 'transient' && attempt === 1 ? 'retry' : 'failed';
      },
    }
  );

  // Separate successes from failures and add fallback descriptions for thrown errors
  const processed: ProcessedAttachment[] = results.map((result, index) => {
    const attachment = attachments[index];

    if (result.value !== undefined) {
      return result.value.processed;
    }

    // Failed after all retries - provide fallback description with error category
    // Same classifier as the routing in processSingleAttachment, so a voice-flagged
    // image/* attachment (routed to STT) fails with the transcription wording.
    const isImage = attachment !== undefined && classifyForPreprocessing(attachment) === 'image';
    const errorCategory =
      result.error !== undefined ? parseApiError(result.error).category : 'unknown';
    const fallbackDescription = isImage
      ? `Image processing failed after ${result.attempts} attempts (${errorCategory})`
      : `Audio transcription failed after ${result.attempts} attempts (${errorCategory})`;

    logger.warn(
      {
        file: filenameShape(attachment?.name),
        attempts: result.attempts,
        error: result.error,
      },
      '[MultimodalProcessor] Using fallback description after all retries failed'
    );

    return {
      type: isImage ? AttachmentType.Image : AttachmentType.Audio,
      description: fallbackDescription,
      originalUrl: attachment?.url ?? '',
      metadata: attachment,
      processingFailed: true,
    };
  });

  const successCount = results.filter(r => r.status === 'success').length;
  logger.info(
    {
      total: attachments.length,
      succeeded: successCount,
      failed: attachments.length - successCount,
    },
    'Parallel processing complete'
  );

  return processed;
}
