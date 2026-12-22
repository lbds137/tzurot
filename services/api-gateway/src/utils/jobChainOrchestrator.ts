/**
 * Job Chain Orchestrator
 *
 * Orchestrates creation of preprocessing jobs and main LLM generation jobs.
 * Handles job dependencies to ensure preprocessing completes before generation.
 */

import { filterStickersBySetting } from '@tzurot/common-types/services/stickerVisionGate';
import {
  JobType,
  JOB_PREFIXES,
  JOB_REQUEST_SUFFIXES,
  REDIS_KEY_PREFIXES,
  JobStatus,
} from '@tzurot/common-types/constants/queue';
import {
  type AudioTranscriptionJobData,
  type ImageDescriptionJobData,
  type LLMGenerationJobData,
  type JobDependency,
  type JobContext,
  type PreprocessingJobContext,
  type ResponseDestination,
  audioTranscriptionJobDataSchema,
  imageDescriptionJobDataSchema,
  llmGenerationJobDataSchema,
} from '@tzurot/common-types/types/jobs';
import { type AttachmentMetadata } from '@tzurot/common-types/types/schemas/discord';
import { type ReferenceAuthorRole } from '@tzurot/common-types/types/schemas/message';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { planPreprocessing } from '@tzurot/common-types/utils/attachmentPreprocessingPlan';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { filenameShape } from '@tzurot/common-types/utils/logContentPreview';
import { isOwnPersonaVoice } from '@tzurot/common-types/utils/ownVoice';
import { payerIdOf } from '@tzurot/common-types/utils/payerId';
import type { LlmConfigResolver, VisionConfigResolver } from '@tzurot/config-resolver';
import { flowProducer } from '../queue.js';
import { assertJobIdShape } from './validatedQueue.js';
import { stampResolvedConfig } from './stampResolvedConfig.js';
import type { FlowJob } from 'bullmq';

const logger = createLogger('JobChainOrchestrator');

/** Parameters for creating audio transcription jobs */
interface AudioJobParams {
  audioAttachments: AttachmentMetadata[];
  requestId: string;
  requestIdSuffix: string;
  userId: string;
  payerUserId: string | undefined;
  channelId: string | undefined;
  responseDestination: ResponseDestination;
  queueName: string;
  referenceNumber?: number;
}

/** Parameters for creating image description jobs */
interface ImageJobParams {
  imageAttachments: AttachmentMetadata[];
  requestId: string;
  requestIdSuffix: string;
  userId: string;
  payerUserId: string | undefined;
  channelId: string | undefined;
  responseDestination: ResponseDestination;
  personality: LoadedPersonality;
  queueName: string;
  referenceNumber?: number;
}

/** Result from creating preprocessing jobs */
interface PreprocessingJobsResult {
  children: FlowJob[];
  dependencies: JobDependency[];
}

/**
 * Context of a preprocessing child. The `payerUserId` key exists only when
 * someone other than the job's default (the author) was named, i.e. a reroll.
 */
function childContext(
  userId: string,
  channelId: string | undefined,
  payerUserId: string | undefined
): PreprocessingJobContext {
  return { userId, channelId, ...(payerUserId !== undefined && { payerUserId }) };
}

/**
 * Create audio transcription child jobs for a set of audio attachments
 */
function createAudioTranscriptionJobs(params: AudioJobParams): PreprocessingJobsResult {
  const {
    audioAttachments,
    requestId,
    requestIdSuffix,
    userId,
    payerUserId,
    channelId,
    responseDestination,
    queueName,
    referenceNumber,
  } = params;

  const children: FlowJob[] = [];
  const dependencies: JobDependency[] = [];

  for (let i = 0; i < audioAttachments.length; i++) {
    const attachment = audioAttachments[i];
    const audioRequestId = `${requestId}${requestIdSuffix}${JOB_REQUEST_SUFFIXES.AUDIO}-${i}`;
    const jobId = `${JOB_PREFIXES.AUDIO_TRANSCRIPTION}${audioRequestId}`;

    const jobData: AudioTranscriptionJobData = {
      requestId: audioRequestId,
      jobType: JobType.AudioTranscription,
      attachment,
      context: childContext(userId, channelId, payerUserId),
      responseDestination,
      ...(referenceNumber !== undefined && { sourceReferenceNumber: referenceNumber }),
    };

    const validation = audioTranscriptionJobDataSchema.safeParse(jobData);
    if (!validation.success) {
      const errorContext = referenceNumber !== undefined ? `referenced message ` : '';
      logger.error(
        { requestId: audioRequestId, referenceNumber, errors: validation.error.format() },
        `${errorContext}Audio transcription job validation failed`
      );
      throw new Error(
        `${errorContext}Audio transcription job validation failed: ${validation.error.message}`
      );
    }

    children.push({
      name: JobType.AudioTranscription,
      data: jobData,
      queueName,
      // Release the parent once all children settle even if this child throws or
      // double-stalls: DependencyStep and mergeTriggerAttachments emit NO_RESULT
      // failure stubs when a child leaves no Redis result.
      opts: { jobId, ignoreDependencyOnFailure: true },
    });

    dependencies.push({
      jobId,
      type: JobType.AudioTranscription,
      status: JobStatus.Queued,
      resultKey: `${REDIS_KEY_PREFIXES.JOB_RESULT}${userId || 'unknown'}:${jobId}`,
    });

    logger.info(
      { jobId, requestId: audioRequestId, referenceNumber, file: filenameShape(attachment.name) },
      'Added audio transcription child job'
    );
  }

  return { children, dependencies };
}

/**
 * Create image description child job for a set of image attachments
 */
function createImageDescriptionJob(params: ImageJobParams): PreprocessingJobsResult {
  const {
    imageAttachments,
    requestId,
    requestIdSuffix,
    userId,
    payerUserId,
    channelId,
    responseDestination,
    personality,
    queueName,
    referenceNumber,
  } = params;

  if (imageAttachments.length === 0) {
    return { children: [], dependencies: [] };
  }

  const imageRequestId = `${requestId}${requestIdSuffix}${JOB_REQUEST_SUFFIXES.IMAGE}`;
  const jobId = `${JOB_PREFIXES.IMAGE_DESCRIPTION}${imageRequestId}`;

  const jobData: ImageDescriptionJobData = {
    requestId: imageRequestId,
    // Bare message-level id: the free-tier admission anchor, so every vision consult
    // arising from this message shares one window slot. `requestId` above stays
    // per-job-unique (suffixed) for BullMQ job-id uniqueness.
    parentRequestId: requestId,
    jobType: JobType.ImageDescription,
    attachments: imageAttachments,
    personality,
    context: childContext(userId, channelId, payerUserId),
    responseDestination,
    ...(referenceNumber !== undefined && { sourceReferenceNumber: referenceNumber }),
  };

  const validation = imageDescriptionJobDataSchema.safeParse(jobData);
  if (!validation.success) {
    const errorContext = referenceNumber !== undefined ? `referenced message ` : '';
    logger.error(
      { requestId: imageRequestId, referenceNumber, errors: validation.error.format() },
      `${errorContext}Image description job validation failed`
    );
    throw new Error(
      `${errorContext}Image description job validation failed: ${validation.error.message}`
    );
  }

  const children: FlowJob[] = [
    {
      name: JobType.ImageDescription,
      data: jobData,
      queueName,
      // Release the parent once all children settle even if this child throws or
      // double-stalls: DependencyStep and mergeTriggerAttachments emit NO_RESULT
      // failure stubs when a child leaves no Redis result.
      opts: { jobId, ignoreDependencyOnFailure: true },
    },
  ];

  const dependencies: JobDependency[] = [
    {
      jobId,
      type: JobType.ImageDescription,
      status: JobStatus.Queued,
      resultKey: `${REDIS_KEY_PREFIXES.JOB_RESULT}${userId || 'unknown'}:${jobId}`,
    },
  ];

  logger.info(
    { jobId, requestId: imageRequestId, referenceNumber, imageCount: imageAttachments.length },
    'Added image description child job'
  );

  return { children, dependencies };
}

/**
 * Process attachments and create preprocessing jobs for them
 */
function processAttachmentsForJobs(
  attachments: AttachmentMetadata[],
  params: {
    requestId: string;
    requestIdSuffix: string;
    userId: string;
    payerUserId: string | undefined;
    channelId: string | undefined;
    responseDestination: ResponseDestination;
    personality: LoadedPersonality;
    queueName: string;
    referenceNumber?: number;
    referenceAuthorRole?: ReferenceAuthorRole;
  }
): PreprocessingJobsResult {
  // THE sticker kill switch. This is where the spend is committed: every
  // `image/*` attachment below becomes an ImageDescription child job that
  // BullMQ runs to completion before the generation job starts. A sticker
  // filtered anywhere downstream has already been billed — the filter would
  // only discard a description we paid for.
  //
  // Both call sites funnel through here (trigger attachments and each
  // referenced message's), so one gate covers every sticker in the request.
  //
  // Read per call rather than threaded: this whole collection path is
  // synchronous, so every read lands in one tick and they cannot observe a
  // mid-request flip — the hazard `keepStickersIf`'s explicit-boolean form
  // exists to prevent elsewhere.
  //
  // The plan's reference voice-only gate (see `planPreprocessing`) drops
  // non-voice audio on a referenced message; the `files` bucket gets no job.
  const { audio, images, skippedNonVoiceReferenceAudio } = planPreprocessing(
    filterStickersBySetting(attachments),
    { referenceNumber: params.referenceNumber }
  );
  if (skippedNonVoiceReferenceAudio > 0) {
    logger.info(
      {
        requestId: params.requestId,
        referenceNumber: params.referenceNumber,
        skippedCount: skippedNonVoiceReferenceAudio,
      },
      'Skipped audio transcription jobs for non-voice reference attachments'
    );
  }
  const children: FlowJob[] = [];
  const dependencies: JobDependency[] = [];

  // Create audio transcription jobs — but not for a persona's own voice
  // reference: ai-worker's render side already discards the transcript for
  // an assistant-authored reference (isOwnPersonaVoice), so dispatching STT
  // here would run and bill (or load the self-hosted voice-engine) for
  // output that's thrown away downstream. Image-description jobs are
  // unaffected — an assistant reference's images still need describing.
  if (audio.length > 0 && isOwnPersonaVoice(params.referenceAuthorRole)) {
    logger.info(
      {
        requestId: params.requestId,
        referenceNumber: params.referenceNumber,
        skippedCount: audio.length,
      },
      'Skipped audio transcription jobs for own-persona-voice reference'
    );
  } else if (audio.length > 0) {
    const audioResult = createAudioTranscriptionJobs({
      audioAttachments: audio,
      requestId: params.requestId,
      requestIdSuffix: params.requestIdSuffix,
      userId: params.userId,
      payerUserId: params.payerUserId,
      channelId: params.channelId,
      responseDestination: params.responseDestination,
      queueName: params.queueName,
      referenceNumber: params.referenceNumber,
    });
    children.push(...audioResult.children);
    dependencies.push(...audioResult.dependencies);
  }

  // Create image description job
  const imageResult = createImageDescriptionJob({
    imageAttachments: images,
    requestId: params.requestId,
    requestIdSuffix: params.requestIdSuffix,
    userId: params.userId,
    payerUserId: params.payerUserId,
    channelId: params.channelId,
    responseDestination: params.responseDestination,
    personality: params.personality,
    queueName: params.queueName,
    referenceNumber: params.referenceNumber,
  });
  children.push(...imageResult.children);
  dependencies.push(...imageResult.dependencies);

  return { children, dependencies };
}

/** Base params shared by every preprocessing job in a chain (per-job suffix/ref added at call site). */
interface BasePreprocessingParams {
  requestId: string;
  userId: string;
  payerUserId: string | undefined;
  channelId: string | undefined;
  responseDestination: ResponseDestination;
  personality: LoadedPersonality;
  queueName: string;
}

/**
 * Collect preprocessing child jobs for direct attachments AND referenced-message
 * attachments. Both share the (already config-stamped) `baseJobParams.personality`.
 */
function collectPreprocessingJobs(
  context: JobContext,
  baseJobParams: BasePreprocessingParams
): PreprocessingJobsResult {
  const { requestId } = baseJobParams;
  const children: FlowJob[] = [];
  const dependencies: JobDependency[] = [];

  // Process direct attachments
  if (context.attachments && context.attachments.length > 0) {
    logger.info(
      { requestId, attachmentCount: context.attachments.length },
      'Attachments detected - creating preprocessing jobs as flow children'
    );
    const result = processAttachmentsForJobs(context.attachments, {
      ...baseJobParams,
      requestIdSuffix: '',
    });
    children.push(...result.children);
    dependencies.push(...result.dependencies);

    logger.info(
      { requestId, totalChildren: children.length },
      'Built preprocessing child jobs for direct attachments'
    );
  }

  // Process attachments from referenced messages. In thin (kind:'envelope')
  // mode the bot drops context.referencedMessages, so fall back to the raw
  // envelope's snapshots: they carry the same attachments + referenceNumber
  // (buildRawReference), and the worker preserves raw reference numbers, so the
  // dep jobs' sourceReferenceNumber keys still line up with the assembled refs.
  // Without this fallback, a reply/link to an image goes undescribed under thin.
  const referencedMessages =
    context.referencedMessages ?? context.rawAssemblyInputs?.rawReferencedMessages ?? [];
  if (referencedMessages.length > 0) {
    for (const refMsg of referencedMessages) {
      if (!refMsg.attachments || refMsg.attachments.length === 0) {
        continue;
      }
      const result = processAttachmentsForJobs(refMsg.attachments, {
        ...baseJobParams,
        requestIdSuffix: `-ref${refMsg.referenceNumber}`,
        referenceNumber: refMsg.referenceNumber,
        referenceAuthorRole: refMsg.authorRole,
      });
      children.push(...result.children);
      dependencies.push(...result.dependencies);
    }

    logger.info(
      {
        requestId,
        referencedMessageCount: referencedMessages.length,
        totalChildren: children.length,
      },
      'Built preprocessing child jobs including referenced messages'
    );
  }

  return { children, dependencies };
}

/**
 * Derive the LLM generation job id for a request id.
 *
 * The dedup reservation is written before the chain is built, so the route needs
 * the same derivation `createJobChain` uses — one source of truth keeps the two
 * call sites from drifting.
 */
export function llmJobIdFor(requestId: string): string {
  return `${JOB_PREFIXES.LLM_GENERATION}${requestId}`;
}

/**
 * Orchestrate job chain creation using BullMQ FlowProducer
 *
 * Flow:
 * 1. If attachments exist, categorize them (audio vs images)
 * 2. Build child jobs array (preprocessing jobs)
 * 3. Create flow with LLM as parent, preprocessing as children
 * 4. BullMQ runs children FIRST (in parallel), then releases the parent once all
 *    children settle (complete or fail — children set `ignoreDependencyOnFailure`)
 * 5. Return the parent (LLM) job ID
 *
 * **Parallel Preprocessing**: BullMQ FlowProducer automatically executes all child jobs
 * concurrently (audio transcription + image description run simultaneously). Each child
 * sets `ignoreDependencyOnFailure: true`, so a failed child is removed from pending
 * dependencies rather than parking the parent in `waiting-children` indefinitely; the
 * parent still waits for any healthy siblings before running, and DependencyStep emits
 * `NO_RESULT` failure stubs for missing child results.
 */
export async function createJobChain(params: {
  requestId: string;
  personality: LoadedPersonality;
  message: string | object;
  context: JobContext;
  responseDestination: ResponseDestination;
  userApiKey?: string;
  llmConfigResolver?: LlmConfigResolver;
  visionConfigResolver?: VisionConfigResolver;
}): Promise<string> {
  const {
    requestId,
    message,
    context,
    responseDestination,
    userApiKey,
    llmConfigResolver,
    visionConfigResolver,
  } = params;

  const config = await import('@tzurot/common-types/config/config').then(m => m.getConfig());
  const QUEUE_NAME = config.QUEUE_NAME;

  // Resolve the user's effective text + vision models once and stamp both onto the
  // personality used by EVERY job in this chain (conversation + image-desc).
  const { personality, configSource } = await stampResolvedConfig(
    params.personality,
    context.userId,
    requestId,
    llmConfigResolver,
    visionConfigResolver
  );

  // Build child jobs (preprocessing jobs that must settle before the LLM job runs).
  // Both direct + referenced-message attachments share the config-stamped personality.
  const { children, dependencies } = collectPreprocessingJobs(context, {
    requestId,
    userId: context.userId,
    payerUserId: context.reroll === undefined ? undefined : payerIdOf(context),
    channelId: context.channelId,
    responseDestination,
    personality,
    queueName: QUEUE_NAME,
  });

  // Create LLM generation job as parent (runs once all children settle)
  const llmJobId = llmJobIdFor(requestId);
  const llmJobData: LLMGenerationJobData = {
    requestId,
    jobType: JobType.LLMGeneration,
    personality,
    message,
    context,
    responseDestination,
    userApiKey,
    configSource,
    dependencies: dependencies.length > 0 ? dependencies : undefined,
  };

  // Validate job payload against schema (contract testing)
  const validation = llmGenerationJobDataSchema.safeParse(llmJobData);
  if (!validation.success) {
    logger.error(
      { requestId, errors: validation.error.format() },
      'LLM generation job validation failed'
    );
    throw new Error(`LLM generation job validation failed: ${validation.error.message}`);
  }

  // flowProducer.add bypasses addValidatedJob, so the jobId colon guard must
  // run here too — BullMQ rejects colon-bearing custom ids, and a colon can
  // arrive via any future requestId/runId shape (an ISO timestamp did once).
  assertJobIdShape(llmJobId);
  for (const child of children) {
    assertJobIdShape(child.opts?.jobId);
  }

  // Create flow with LLM as parent, preprocessing as children.
  // FlowProducer runs children in parallel and queues the parent once every
  // child settles (each child sets `ignoreDependencyOnFailure: true`, so a
  // failing child releases its dependency instead of parking the parent in
  // `waiting-children`).
  const flow = await flowProducer.add({
    name: JobType.LLMGeneration,
    data: llmJobData,
    queueName: QUEUE_NAME,
    opts: { jobId: llmJobId },
    children: children.length > 0 ? children : undefined,
  });

  // Residual exposure, documented rather than fenced: the enqueue has already
  // succeeded, so anything that throws from here to the return propagates into
  // the caller's catch, which reads it as an enqueue failure and releases the
  // dedup reservation for a job that really exists. The generate route scopes
  // its try to this function precisely to avoid that shape at its own level;
  // this is the same shape one layer down. Left as-is on a cost argument, not
  // an impossibility one: the only statement in the gap is a pino log of
  // well-formed primitives, and the alternative — swallowing logger errors in
  // a catch — hides a real failure permanently in exchange. Unverified in both
  // directions: no test covers a throwing logger here.
  logger.info(
    { jobId: llmJobId, requestId, personalityName: personality.name, childCount: children.length },
    'Created flow - LLM will wait for all children to settle'
  );

  // Return parent job ID (the LLM job)
  return flow.job.id ?? llmJobId;
}
