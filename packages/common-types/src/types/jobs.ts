/**
 * Job Types and Dependencies
 *
 * Defines BullMQ job structures, dependencies, and results for the job chain architecture.
 *
 * IMPORTANT: This file contains both Zod schemas (runtime validation) and TypeScript
 * interfaces (compile-time types). The schemas are the SINGLE SOURCE OF TRUTH for
 * contract testing between api-gateway (producer) and ai-worker (consumer).
 */

import { z } from 'zod';
import {
  type LoadedPersonality,
  type ReferencedChannel,
  type ReferencedMessage,
  type AttachmentMetadata,
  type CrossChannelHistoryGroupEntry,
  type DiscordEnvironment,
  type LLMGenerationResult,
  type GuildMemberInfo,
  type RawAssemblyInputs,
  type SkippedMessage,
  type RerollContext,
  rerollContextSchema,
  loadedPersonalitySchema,
  referencedChannelSchema,
  attachmentMetadataSchema,
  referencedMessageSchema,
  discordEnvironmentSchema,
  guildMemberInfoSchema,
  crossChannelHistoryGroupSchema,
  rawAssemblyInputsSchema,
  skippedMessageSchema,
  CONFIG_SOURCE_IDS,
  type ConfigSourceId,
} from './schemas/index.js';
import { turnModeSchema, type TurnMode } from './schemas/message.js';
import { COALESCING } from '../constants/message.js';
import { JobType, JobStatus } from '../constants/queue.js';
import { DiscordSnowflakeSchema, RetentionNoticeKindSchema } from '../schemas/api/internal.js';
import type { SttProvider } from './sttProvider.js';
import type { FooterStyle } from '../constants/footerVocabulary.js';

/**
 * Job dependency - represents a preprocessing job that must complete first
 */
export interface JobDependency {
  /** Unique job ID */
  jobId: string;
  /** Type of job (audio transcription, image description, etc.) */
  type: JobType;
  /** Current status */
  status: JobStatus;
  /** Redis key where result is stored (if completed) */
  resultKey?: string;
}

/**
 * Job context shared across all job types
 */
export interface JobContext {
  /**
   * Context-payload variant discriminant. `'envelope'` — the only variant —
   * means the producer (bot-client) omits the re-derivable fields
   * (referencedMessages, referencedChannels) and the worker assembles them
   * from `rawAssemblyInputs`. The retired `'legacy'` tolerance (fat fields
   * inline, for jobs queued by a pre-cutover bot) is gone: queued jobs age out
   * within days (removeOnComplete/removeOnFail caps), so nothing pre-cutover
   * can still exist in Redis. See jobContextBaseSchema.
   */
  kind: 'envelope';
  userId: string;
  userInternalId?: string;
  userName?: string;
  /** Discord message ID that triggered this request (for diagnostic lookup) */
  triggerMessageId?: string;
  /** Discord username (e.g., 'lbds137') - used for disambiguation when persona name matches personality name */
  discordUsername?: string;
  /** User's preferred timezone (IANA format, e.g., 'America/New_York') */
  userTimezone?: string;
  channelId?: string;
  serverId?: string;
  sessionId?: string;
  isProxyMessage?: boolean;
  activePersonaId?: string;
  activePersonaName?: string;
  /** Guild-specific info about the active speaker (roles, color, join date) */
  activePersonaGuildInfo?: GuildMemberInfo;
  /**
   * Guild info for other participants (from extended context, keyed by personaId)
   * @example { 'discord:user-123': { roles: ['Admin', 'Developer'], displayColor: '#FF5733' } }
   */
  participantGuildInfo?: Record<string, GuildMemberInfo>;
  /** Attachments from triggering message */
  attachments?: AttachmentMetadata[];
  /** Image attachments from extended context (limited by maxImages setting) */
  extendedContextAttachments?: AttachmentMetadata[];
  environment?: DiscordEnvironment;
  referencedMessages?: ReferencedMessage[];
  referencedChannels?: ReferencedChannel[];
  /** Weigh-in mode: read-the-room prompt framing (system instruction, current
   *  channel only). Controls FRAMING, not anonymity — see `incognito`. */
  isWeighIn?: boolean;
  /** Anonymity for chime-in / random summons: when true (the default for those
   *  commands), skip persona injection + LTM read + memory write + STM epoch.
   *  When false, the summon is personal (persona + memories + recorded) while
   *  keeping the weigh-in framing. Defaults to `isWeighIn` when unset so existing
   *  weigh-in payloads stay anonymous. */
  incognito?: boolean;
  /** Cross-channel conversation history (grouped by channel, for cross-channel context) */
  crossChannelHistory?: CrossChannelHistoryGroupEntry[];
  /** Whether the triggering message was a voice message (used for voice-only TTS mode) */
  isVoiceMessage?: boolean;
  /**
   * The author's privacy mode when the triggering message arrived. Every
   * producer sends it; absent leaves no past and no trace.
   */
  turnMode?: TurnMode;
  /**
   * Raw Discord-origin assembly inputs, the source worker-side context
   * assembly derives the job's context from. See rawAssemblyInputsSchema.
   * Optional on this type; llmGenerationContextSchema rejects a generation
   * job without it.
   */
  rawAssemblyInputs?: RawAssemblyInputs;
  /**
   * Skipped activation-trigger messages coalesced into this generation job
   * under the latest-wins hold. The worker stores one deferred-memory
   * interaction per skipped message for its own author.
   */
  skippedMessages?: SkippedMessage[];
  /** Set when this job regenerates an existing reply (a reroll); see rerollContextSchema. */
  reroll?: RerollContext;
}

/**
 * Response destination configuration
 */
export interface ResponseDestination {
  type: 'discord' | 'webhook' | 'api';
  channelId?: string;
  webhookUrl?: string;
  callbackUrl?: string;
}

/**
 * Base job data - common fields for all job types
 */
interface BaseJobData {
  /** Unique request ID */
  requestId: string;
  /** Job type */
  jobType: JobType;
  /** Where to send the result */
  responseDestination: ResponseDestination;
  /** User's API key (for BYOK) */
  userApiKey?: string;
}

/**
 * Context of a preprocessing (audio / image) child job. `payerUserId` is set
 * only when the parent job is a reroll; absent means the author pays. Read it
 * through `payerIdOf`.
 */
export type PreprocessingJobContext = Pick<JobContext, 'userId' | 'channelId'> & {
  payerUserId?: string;
};

/**
 * Audio transcription job data
 */
export interface AudioTranscriptionJobData extends BaseJobData {
  jobType: JobType.AudioTranscription;
  /** Audio attachment to transcribe */
  attachment: AttachmentMetadata;
  /** Who the job is for, and who pays for it */
  context: PreprocessingJobContext;
  /** If from a referenced message, the reference number (1-indexed) */
  sourceReferenceNumber?: number;
}

/**
 * Image description job data
 */
export interface ImageDescriptionJobData extends BaseJobData {
  jobType: JobType.ImageDescription;
  /** Image attachments to describe */
  attachments: AttachmentMetadata[];
  /** Personality for vision model selection and system prompt */
  personality: LoadedPersonality;
  /** Who the job is for, and who pays for it */
  context: PreprocessingJobContext;
  /** If from a referenced message, the reference number (1-indexed) */
  sourceReferenceNumber?: number;
  /**
   * Message-level request id — the anchor free-tier admission counts by, so every
   * vision consult arising from one Discord message shares a single window slot.
   * Distinct from `requestId`, which carries a per-job suffix that keeps BullMQ job
   * ids unique. Optional: in-flight jobs enqueued without it fall back to `requestId`
   * at the consumer.
   */
  parentRequestId?: string;
}

/**
 * LLM generation job data
 */
export interface LLMGenerationJobData extends BaseJobData {
  jobType: JobType.LLMGeneration;
  /** Personality configuration */
  personality: LoadedPersonality;
  /** User's message */
  message: string | object;
  /** Full context */
  context: JobContext;
  /**
   * Cascade tier that produced the resolved LLM config, stamped by the gateway's
   * single-resolution step (jobChainOrchestrator). Diagnostic-only — surfaced via
   * /inspect and consumed by GenerationStep. Optional: absent on in-flight jobs
   * enqueued before this field existed, and on the gateway resolve-failure
   * fallback path; ConfigStep defaults it to 'personality'.
   */
  configSource?: ConfigSourceId;
  /** Optional dependencies (preprocessing jobs) */
  dependencies?: JobDependency[];
  /**
   * Preprocessed attachments from dependency jobs
   * Populated by AIJobProcessor after fetching audio transcriptions and image descriptions
   * @internal
   */
  __preprocessedAttachments?: string;
}

/**
 * Union type for all job data types
 */
/**
 * TTS audio-regeneration job data (the voice reattach after Edit Response or reroll).
 *
 * The gateway route derives every field server-side from the owner-scoped
 * history lookup: the caller sends only the primary stored Discord message id,
 * never text. `text` is the STORED (i.e. already edited) reply text; `userId`
 * is the reply author's (persona owner's) Discord snowflake (resolves the TTS
 * config and voice overrides) and `payerUserId` is the authenticated caller's
 * (whose audio keys are used). They differ when the bot owner edits or rerolls
 * someone else's reply; then only voices already in the payer's provider
 * account are used, never a new clone.
 */
export interface TtsRegenerateJobData extends BaseJobData {
  jobType: JobType.TtsRegenerate;
  /** The stored (edited) reply text to synthesize. */
  text: string;
  /** Reply author's (persona owner's) Discord snowflake — resolves the TTS config and voice overrides, not the audio keys. */
  userId: string;
  /** Authenticated caller's Discord snowflake — the only user whose audio keys are used. */
  payerUserId: string;
  /** Personality the reply belongs to (the per-personality TTS tier). */
  personalityId: string;
  /** Discord channel of the reply — keys the channel-scoped voice override. */
  channelId: string;
}

export type AnyJobData =
  | AudioTranscriptionJobData
  | ImageDescriptionJobData
  | LLMGenerationJobData
  | TtsRegenerateJobData
  | VoiceCleanupJobData;

/**
 * Why an audio transcription failed. Carried across the BullMQ/Redis job boundary
 * (where Error instances can't survive serialization) so bot-client can pick the
 * right user-facing message: a self-hosted STT timeout or an over-the-cap "too long"
 * read very differently from a generic failure. Set only when `success === false`.
 *
 * - `timeout`             — voice-engine STT exceeded its budget (long audio / slow CPU).
 * - `too_long`            — audio exceeded the hard duration cap (rejected before inference).
 * - `too_large`           — audio attachment exceeded the download byte cap (rejected before inference).
 * - `unsupported_format`  — the audio bytes could not be decoded (rejected before inference).
 * - `unavailable`         — no STT provider produced text (BYOK failed + voice-engine down/empty).
 * - `rate_limited`        — user exceeded the hourly free voice-engine STT rate limit.
 * - `other`               — any other failure.
 */
const STT_FAILURE_REASONS = [
  'timeout',
  'too_long',
  'too_large',
  'unsupported_format',
  'unavailable',
  'rate_limited',
  'other',
] as const;

export type SttFailureReason = (typeof STT_FAILURE_REASONS)[number];

/**
 * Audio transcription result
 */
export interface AudioTranscriptionResult {
  requestId: string;
  success: boolean;
  /** Transcribed text (uses 'content' for consistency with LLMGenerationResult) */
  content?: string;
  /** Original attachment URL (for converting to ProcessedAttachment) */
  attachmentUrl?: string;
  /** Original attachment name */
  attachmentName?: string;
  /** If from a referenced message, the reference number (1-indexed) */
  sourceReferenceNumber?: number;
  /** Error message if failed */
  error?: string;
  /** Machine-readable failure cause (set only when success=false). Drives the
   *  bot-client's user-facing message — see {@link SttFailureReason}. */
  failureReason?: SttFailureReason;
  /** Which STT provider produced the transcript; surfaced as user-visible attribution. */
  provider?: SttProvider;
  /**
   * User's resolved `footerStyle` user-default. When `'off'`, bot-client
   * suppresses the `-# via X` attribution line beneath voice
   * transcripts. Optional for backward compatibility: `undefined` preserves
   * the legacy behavior of always showing the footer when a provider is
   * known. Resolved server-side by the transcribe route's own inline read
   * (`resolveFooterStyle` in `services/api-gateway/src/routes/ai/transcribe.ts`):
   * a direct user lookup of `configDefaults.footerStyle`, failing open to the
   * default — deliberately NOT the full `ConfigCascadeResolver`, so the
   * admin-default tier is not consulted here (that gap is TASK-1659). This
   * keeps bot-client from fetching user preferences separately for every
   * voice message.
   *
   * **Populated only on the synchronous `?wait=true` path** of the
   * api-gateway transcribe route. Asynchronous-polling callers receive
   * `undefined` here and must resolve user preferences separately. The
   * sole caller, bot-client, always uses `?wait=true`, so this matters
   * only if a future caller adopts polling.
   */
  footerStyle?: FooterStyle;
  metadata?: {
    processingTimeMs?: number;
    duration?: number;
  };
}

/**
 * Image description result
 */
export interface ImageDescriptionResult {
  requestId: string;
  success: boolean;
  /** Descriptions for each image */
  descriptions?: {
    url: string;
    description: string;
  }[];
  /** If from a referenced message, the reference number (1-indexed) */
  sourceReferenceNumber?: number;
  /** Error message if failed */
  error?: string;
  metadata?: {
    processingTimeMs?: number;
    imageCount?: number;
    /** Number of images that failed processing (graceful degradation) */
    failedCount?: number;
  };
}

/**
 * LLM generation result - imported from schemas.ts as schema-derived type
 * @see generationPayloadSchema, llmGenerationResultSchema in schemas.ts
 */
// Type re-exported from schemas.ts to prevent drift

/**
 * Union type for all job results
 */
/**
 * TTS audio-regeneration result.
 *
 * `skipped` means voice was turned off between the edit and the job's
 * execution (route pre-gate or the job's defensive re-check) — no synthesis,
 * no bill. `regenerated` carries the Redis key + content type the gateway
 * returns to bot-client, which reads the buffer back and reattaches the file.
 * A synthesis failure THROWS (BullMQ failure), so the gateway's
 * `waitUntilFinished` rejects and the route maps it to a failure response —
 * there is no failed-but-resolved shape on this result.
 */
export interface TtsRegenerateResult {
  requestId: string;
  /**
   * True whenever the job did what it was asked: `regenerated`, and also the
   * deliberate voice-off `skipped` (nothing was owed). A synthesis failure
   * throws instead, so a resolved result never carries `false`; the field
   * exists so the result joins the `success`-bearing job-result union.
   */
  success: true;
  status: 'regenerated' | 'skipped';
  /** Redis key of the stored audio buffer (`tts-audio:{jobId}`); set on `regenerated`. */
  key?: string;
  /** HTTP content type of the stored audio (e.g. 'audio/ogg'); set on `regenerated`. */
  contentType?: string;
  /** Provider that actually produced the audio (post-fallback walk). */
  providerUsed?: string;
  /** Whether `providerUsed` differed from the user's configured provider. */
  usedFallback?: boolean;
}

/**
 * Voice-cleanup result. `cleaned` ran the deletes for every slug; `no-engine`
 * and `endpoint-missing` complete without deleting (nothing to clean on this
 * deployment, or an engine that predates the delete endpoint). A failure throws
 * so BullMQ retries the whole job.
 */
export interface VoiceCleanupResult {
  requestId: string;
  success: true;
  status: 'cleaned' | 'no-engine' | 'endpoint-missing';
  /** Number of slugs in the job payload. */
  slugCount: number;
}

export type AnyJobResult =
  | AudioTranscriptionResult
  | ImageDescriptionResult
  | LLMGenerationResult
  | TtsRegenerateResult
  | VoiceCleanupResult;

// ============================================================================
// ZOD SCHEMAS FOR CONTRACT TESTING
// ============================================================================

// ----------------------------------------------------------------------------
// RESULT SCHEMAS
// These schemas define the contract for job results returned by ai-worker
// ----------------------------------------------------------------------------

/**
 * Audio Transcription Result Schema
 * SINGLE SOURCE OF TRUTH for audio transcription job results
 *
 * Produced by: ai-worker (AudioTranscriptionJob.ts)
 * Consumed by: api-gateway (transcribe.ts), ai-worker (DependencyStep.ts)
 */
export const audioTranscriptionResultSchema = z.object({
  requestId: z.string(),
  success: z.boolean(),
  /** Transcribed text (uses 'content' for consistency with LLMGenerationResult) */
  content: z.string().optional(),
  /** Original attachment URL (for converting to ProcessedAttachment) */
  attachmentUrl: z.string().optional(),
  /** Original attachment name */
  attachmentName: z.string().optional(),
  /** If from a referenced message, the reference number (1-indexed) */
  sourceReferenceNumber: z.number().optional(),
  /** Error message if failed */
  error: z.string().optional(),
  /** Machine-readable failure cause (set only when success=false) — see SttFailureReason. */
  failureReason: z.enum(STT_FAILURE_REASONS).optional(),
  metadata: z
    .object({
      processingTimeMs: z.number().optional(),
      duration: z.number().optional(),
    })
    .optional(),
});

/**
 * Response Destination Schema
 * Where to send job results
 */
const responseDestinationSchema = z.object({
  type: z.enum(['discord', 'webhook', 'api']),
  channelId: z.string().optional(),
  webhookUrl: z.string().optional(),
  callbackUrl: z.string().optional(),
});

/**
 * Job Dependency Schema
 * Represents a preprocessing job that must complete first
 */
const jobDependencySchema = z.object({
  jobId: z.string(),
  type: z.nativeEnum(JobType),
  status: z.nativeEnum(JobStatus),
  resultKey: z.string().optional(),
});

/**
 * Job Context Schema
 * Shared context across all job types
 */
const jobContextBaseSchema = z.object({
  /**
   * Context-payload variant — `'envelope'` is the only shape. Required with no
   * default: a payload missing the discriminant fails loud at BOTH the gateway
   * enqueue and the worker's ValidationStep, instead of limping to ContextStep's
   * runtime gate. (The old `.default('legacy')` tolerance existed for jobs
   * queued by a pre-cutover bot; queue retention caps age those out within
   * days, so the tolerance only delayed the rejection by one pipeline step.)
   * The envelope-requires-rawAssemblyInputs invariant is enforced by the LLM
   * context schema's superRefine, not here, so the audio/image schemas can
   * still `.pick()` from this base.
   */
  kind: z.literal('envelope'),
  userId: z.string(),
  userInternalId: z.string().optional(),
  userName: z.string().optional(),
  triggerMessageId: z.string().optional(),
  discordUsername: z.string().optional(),
  userTimezone: z.string().optional(),
  channelId: z.string().optional(),
  serverId: z.string().optional(),
  sessionId: z.string().optional(),
  isProxyMessage: z.boolean().optional(),
  activePersonaId: z.string().optional(),
  activePersonaName: z.string().optional(),
  activePersonaGuildInfo: guildMemberInfoSchema.optional(),
  participantGuildInfo: z.record(z.string(), guildMemberInfoSchema).optional(),
  attachments: z.array(attachmentMetadataSchema).optional(),
  extendedContextAttachments: z.array(attachmentMetadataSchema).optional(),
  environment: discordEnvironmentSchema.optional(),
  referencedMessages: z.array(referencedMessageSchema).optional(),
  referencedChannels: z.array(referencedChannelSchema).optional(),
  /** Weigh-in mode: read-the-room prompt framing (controls framing, not anonymity). */
  isWeighIn: z.boolean().optional(),
  /** Anonymity for chime-in/random: skip persona + LTM read/write + epoch when true. */
  incognito: z.boolean().optional(),
  crossChannelHistory: z.array(crossChannelHistoryGroupSchema).optional(),
  isVoiceMessage: z.boolean().optional(),
  /** Privacy mode at arrival; absent leaves no past and no trace. */
  turnMode: turnModeSchema.optional(),
  rawAssemblyInputs: rawAssemblyInputsSchema.optional(),
  skippedMessages: z.array(skippedMessageSchema).max(COALESCING.MAX_SKIPPED_MESSAGES).optional(),
  reroll: rerollContextSchema.optional(),
});

/**
 * LLM-generation context schema: the base plus the envelope invariant. The
 * payload MUST carry `rawAssemblyInputs` (worker-side assembly is the only
 * path), enforced here so a malformed thin payload fails loud at both the
 * gateway enqueue and the worker's ValidationStep.
 *
 * superRefine (→ ZodEffects) is applied ONLY here, not on the base, so the
 * audio/image schemas can still `.pick()` from jobContextBaseSchema.
 */
const llmGenerationContextSchema = jobContextBaseSchema.superRefine((data, ctx) => {
  if (data.rawAssemblyInputs === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['rawAssemblyInputs'],
      message: "context.kind 'envelope' requires rawAssemblyInputs",
    });
  }
});

/**
 * Base Job Data Schema
 * Common fields for all job types
 */
const baseJobDataSchema = z.object({
  requestId: z.string(),
  jobType: z.nativeEnum(JobType),
  responseDestination: responseDestinationSchema,
  userApiKey: z.string().optional(),
  /** Schema version for backward compatibility */
  version: z.literal(1).default(1),
});

/** See `PreprocessingJobContext`. */
const preprocessingJobContextSchema = jobContextBaseSchema
  .pick({ userId: true, channelId: true })
  .extend({ payerUserId: z.string().min(1).optional() });

/**
 * Audio Transcription Job Data Schema
 * SINGLE SOURCE OF TRUTH for audio transcription job payloads
 */
export const audioTranscriptionJobDataSchema = baseJobDataSchema.extend({
  jobType: z.literal(JobType.AudioTranscription),
  attachment: attachmentMetadataSchema,
  context: preprocessingJobContextSchema,
  sourceReferenceNumber: z.number().optional(),
});

/**
 * Image Description Job Data Schema
 * SINGLE SOURCE OF TRUTH for image description job payloads
 */
export const imageDescriptionJobDataSchema = baseJobDataSchema.extend({
  jobType: z.literal(JobType.ImageDescription),
  attachments: z
    .array(attachmentMetadataSchema)
    .min(1, 'At least one image attachment is required'),
  personality: loadedPersonalitySchema,
  context: preprocessingJobContextSchema,
  sourceReferenceNumber: z.number().optional(),
  parentRequestId: z.string().optional(),
});

/**
 * LLM Generation Job Data Schema
 * SINGLE SOURCE OF TRUTH for LLM generation job payloads
 */
export const llmGenerationJobDataSchema = baseJobDataSchema.extend({
  jobType: z.literal(JobType.LLMGeneration),
  personality: loadedPersonalitySchema,
  message: z.union([z.string(), z.object({}).passthrough()]),
  context: llmGenerationContextSchema,
  configSource: z.enum(CONFIG_SOURCE_IDS).optional(),
  dependencies: z.array(jobDependencySchema).optional(),
  /**
   * Preprocessed attachments from dependency jobs
   * Populated by AIJobProcessor after fetching audio transcriptions and image descriptions
   * @internal
   */
  __preprocessedAttachments: z.string().optional(),
});

/**
 * Fact Extraction Job Data Schema (memory Phase 2)
 * SINGLE SOURCE OF TRUTH for fact-extraction job payloads.
 *
 * The worker reads episode content by sourceMemoryIds from THIS payload — never
 * from the Redis pending-list, which is cleared at enqueue time. windowStart is
 * the first pending episode id and anchors the deterministic jobId.
 */
export const factExtractionJobDataSchema = baseJobDataSchema.extend({
  jobType: z.literal(JobType.FactExtraction),
  channelId: z.string(),
  personalityId: z.string().uuid(),
  /** Episode Memory.ids to extract facts from (the batch window). */
  sourceMemoryIds: z.array(z.string().uuid()).min(1),
  /** First pending episode id — the deterministic-jobId anchor, for traceability. */
  windowStart: z.string().uuid(),
  /** Owner-initiated backfill jobs skip the per-personality daily budget: the
   * tripwire bounds MALFUNCTIONS (runaway loops), not deliberate finite work —
   * a backfill's job set is fixed at enqueue time. The worker gates both
   * tryConsume and the busy-path refund on this flag. */
  budgetExempt: z.boolean().optional(),
  /** Count of provider-busy delay cycles this job has been through. The worker
   * increments it on each busy requeue and ejects the batch (fail-to-skip)
   * past the cap — a batch that times out on EVERY attempt is a poison batch,
   * and unbounded delay cycles would block it in the queue forever. No schema
   * upper bound: the cap is application logic (MAX_BUSY_CYCLES_PER_JOB in
   * factExtractionSetup), not a validity constraint on the payload. */
  busyCycles: z.number().int().min(0).optional(),
  /** Explicit deliberate re-extraction flag (e.g. `memory:backfill-facts
   * --include-covered`). When true, the worker ignores `facts_extracted_at`
   * and atomically replaces prior observed facts citing this group instead
   * of adding duplicate rows. Default/false skips already-extracted episodes
   * before calling the model. */
  forceReextract: z.boolean().optional(),
});

export type FactExtractionJobData = z.infer<typeof factExtractionJobDataSchema>;

/**
 * Archive Summary Job Data Schema (memory-archive slice B1)
 * SINGLE SOURCE OF TRUTH for archive-summary job payloads. One job = one memory
 * row; the BullMQ jobId is the memory id itself, so an enqueue storm dedupes to
 * the single in-flight job for that row.
 */
export const archiveSummaryJobDataSchema = baseJobDataSchema.extend({
  jobType: z.literal(JobType.ArchiveSummary),
  /** The memory row to summarize. */
  memoryId: z.string().uuid(),
  personalityId: z.string().uuid(),
  /** Why this row was enqueued: 'write' from the store-path trigger,
   *  'retrieval' from the split-mode lazy fill in ai-worker's fact-retrieval
   *  helper, 'sweep' from the operator `memory:summarize` command. */
  reason: z.enum(['write', 'retrieval', 'sweep']),
});
export type ArchiveSummaryJobData = z.infer<typeof archiveSummaryJobDataSchema>;

/**
 * TTS Regenerate Job Data Schema
 * SINGLE SOURCE OF TRUTH for TTS audio-regeneration job payloads.
 *
 * Produced by api-gateway's tts-regenerate route (text resolved server-side
 * from the owner-scoped history row); consumed by ai-worker's
 * TtsRegenerateJob.
 */
export const ttsRegenerateJobDataSchema = baseJobDataSchema.extend({
  jobType: z.literal(JobType.TtsRegenerate),
  /** The stored (edited) reply text to synthesize. */
  text: z.string().min(1),
  /** Reply author's (persona owner's) Discord snowflake — resolves the TTS config and voice overrides, not the audio keys. */
  userId: z.string().min(1),
  /** Authenticated caller's Discord snowflake — the only user whose audio keys are used. */
  payerUserId: z.string().min(1),
  /** Personality the reply belongs to (the per-personality TTS tier). */
  personalityId: z.string().min(1),
  /** Discord channel of the reply — keys the channel-scoped voice override. */
  channelId: z.string().min(1),
});

/**
 * Voice Cleanup Job Data Schema
 * SINGLE SOURCE OF TRUTH for voice-cleanup job payloads.
 *
 * Produced by api-gateway when a character's voice sample is replaced or
 * removed, its slug changes, or it is deleted; consumed by ai-worker's
 * VoiceCleanupJob. The payload carries slugs only: the worker resolves the
 * version to keep from the gateway at run time.
 */
export const voiceCleanupJobDataSchema = baseJobDataSchema.extend({
  jobType: z.literal(JobType.VoiceCleanup),
  /** Character slugs whose stored voice copies should be cleaned up. */
  slugs: z.array(z.string().min(1)).min(1),
});
export type VoiceCleanupJobData = z.infer<typeof voiceCleanupJobDataSchema>;

/**
 * Build one archive-summary job payload.
 *
 * The single constructor for this payload: ai-worker's write/retrieval
 * trigger and the operator pre-warm sweep in packages/tooling both call it,
 * so the two producers cannot drift on the requestId shape or the envelope
 * fields. The BullMQ jobId is the memory id itself (set by the caller), so a
 * re-enqueue of the same row dedupes to the single in-flight job.
 */
export function buildArchiveSummaryJobData(input: {
  memoryId: string;
  personalityId: string;
  reason: ArchiveSummaryJobData['reason'];
}): ArchiveSummaryJobData {
  return {
    requestId: `archive-summary-${input.memoryId}`,
    jobType: JobType.ArchiveSummary,
    responseDestination: { type: 'api' },
    version: 1,
    memoryId: input.memoryId,
    personalityId: input.personalityId,
    reason: input.reason,
  };
}

/** One DM recipient inside a broadcast batch. */
const releaseBroadcastRecipientSchema = z.object({
  /** Deterministic ReleaseDeliveryLog row id — the per-recipient delivery ledger key. */
  deliveryLogId: z.string().uuid(),
  /** Internal users.id UUID (delivery reporting joins on this). */
  userId: z.string().uuid(),
  /** Discord snowflake the DM is sent to. */
  discordUserId: DiscordSnowflakeSchema,
  /**
   * The user's most recent prior release DM still standing (ledger rows with
   * a sentMessageId and no messageDeletedAt). The worker deletes it before
   * sending, so a DM channel holds at most one release note; the ledger row
   * id comes back on the delivery report to stamp messageDeletedAt.
   */
  previousDm: z
    .object({
      deliveryLogId: z.string().uuid(),
      messageId: z.string(),
    })
    .optional(),
});

/**
 * Release-Broadcast DM Job Data Schema
 * SINGLE SOURCE OF TRUTH for broadcast DM batch payloads.
 *
 * The worker re-filters recipients against the delivery log (pending-only)
 * before sending, so a stalled-and-rerun batch never double-DMs.
 */
export const releaseBroadcastDmJobDataSchema = baseJobDataSchema.extend({
  jobType: z.literal(JobType.ReleaseBroadcastDm),
  /** ReleaseAnnouncement row this batch delivers. */
  releaseId: z.string().uuid(),
  /** Announcement version label (log/trace context only). */
  version: z.string().min(1),
  /** Pre-formatted DM body (the worker appends the opt-out footer). */
  body: z.string().min(1),
  recipients: z.array(releaseBroadcastRecipientSchema).min(1).max(50),
});

export type ReleaseBroadcastDmJobData = z.infer<typeof releaseBroadcastDmJobDataSchema>;
export type ReleaseBroadcastRecipient = z.infer<typeof releaseBroadcastRecipientSchema>;

/** One recipient inside a retention-notify batch, either notice kind. */
const retentionNotifyRecipientSchema = z.object({
  /** Internal users.id UUID — the grace stamp and re-check key on. */
  userId: z.string().uuid(),
  /** Discord snowflake the notice DM is sent to. */
  discordUserId: DiscordSnowflakeSchema,
  /** Present for `reminder` recipients: the warning's send time, which anchors the deadline the reminder quotes. */
  notifiedAt: z.string().datetime().optional(),
});

/**
 * Job data for one retention notice-DM batch (Phase 3's reachable branch),
 * carrying either the warning (first notice, starts the grace clock) or the
 * reminder (second and last notice, sent partway through grace).
 *
 * The worker re-filters recipients against the matching eligibility predicate
 * before sending (a user active since cohort resolution must not receive a
 * notice), composes the notice body itself (Discord copy belongs to
 * bot-client), and reports each outcome to the gateway — a `sent` warning
 * stamps the grace clock, a `sent` reminder stamps the reminder clock, and a
 * permanent bounce stamps the unreachable flag that re-routes the user to the
 * existing purge branch, for either notice kind.
 */
export const retentionNotifyDmJobDataSchema = baseJobDataSchema.extend({
  jobType: z.literal(JobType.RetentionNotifyDm),
  /** Operator run label (audit/log context; also the deterministic-jobId seed). */
  runId: z.string().min(1),
  /** Which of the two grace-cycle notices this batch carries. */
  notice: RetentionNoticeKindSchema,
  recipients: z.array(retentionNotifyRecipientSchema).min(1).max(50),
});

export type RetentionNotifyRecipient = z.infer<typeof retentionNotifyRecipientSchema>;

/** Which configured role a drifted model id serves. */
const catalogDriftKindSchema = z.enum(['default', 'free-default', 'global']);
export type CatalogDriftKind = z.infer<typeof catalogDriftKindSchema>;

/** One drifted config-model pair discovered by a catalog drift check. */
const catalogDriftEntrySchema = z.object({
  /** LlmConfig row id — names the config to re-point. */
  configId: z.string().uuid(),
  /** Config display name (owner-facing alert field). */
  configName: z.string().min(1),
  /** The model id that no longer resolves against the OpenRouter catalog. */
  modelId: z.string().min(1),
  /** The configured role the model serves. */
  kind: catalogDriftKindSchema,
});

/**
 * Job data for one catalog-drift owner-alert batch: every drift newly
 * detected in a single catalog-refresh cycle rides ONE job (api-gateway's
 * CatalogDriftChecker produces it; bot-client's owner-alert worker renders it
 * as a single embed). Redis sentinels, not the payload, carry the
 * alerts-once-per-delisting dedup — so the job id is unique per cycle.
 */
export const catalogDriftAlertJobDataSchema = baseJobDataSchema.extend({
  jobType: z.literal(JobType.CatalogDriftAlert),
  /** All newly-detected drifts this cycle. Cap = the checker's candidate ceiling: four default pointers + the isGlobal take-100. */
  drifts: z.array(catalogDriftEntrySchema).min(1).max(104),
});

export type CatalogDriftEntry = z.infer<typeof catalogDriftEntrySchema>;

/**
 * Job data for one generic owner-channel alert (ai-worker produces it;
 * bot-client's owner-alert worker renders it as one embed). Dedup lives in a
 * Redis sentinel keyed by `alertKey`, not in the payload. Callers must keep
 * row content (conversation text, metadata) out of every string field.
 */
export const ownerAlertJobDataSchema = baseJobDataSchema.extend({
  jobType: z.literal(JobType.OwnerAlert),
  /** Stable key naming the alert condition (dedup + log correlation). */
  alertKey: z.string().min(1).max(100),
  /** Embed title (Discord caps at 256; the consumer clamps further). */
  title: z.string().min(1).max(200),
  /** Embed description. */
  description: z.string().min(1).max(1500),
  /** Optional embed fields. */
  fields: z
    .array(z.object({ name: z.string().min(1).max(100), value: z.string().min(1).max(500) }))
    .max(10)
    .default([]),
});

export type OwnerAlertJobData = z.infer<typeof ownerAlertJobDataSchema>;

/**
 * Union schema for all job data types
 * Used for generic job validation
 */
export const anyJobDataSchema = z.discriminatedUnion('jobType', [
  audioTranscriptionJobDataSchema,
  imageDescriptionJobDataSchema,
  llmGenerationJobDataSchema,
  factExtractionJobDataSchema,
  releaseBroadcastDmJobDataSchema,
  retentionNotifyDmJobDataSchema,
  catalogDriftAlertJobDataSchema,
  ownerAlertJobDataSchema,
  archiveSummaryJobDataSchema,
  ttsRegenerateJobDataSchema,
  voiceCleanupJobDataSchema,
]);
