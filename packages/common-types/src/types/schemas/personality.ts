/**
 * Personality Schemas
 *
 * Zod schemas for loaded personality configuration, mentioned personas,
 * referenced channels, guild member info, and request context.
 */

import { z } from 'zod';
import { COALESCING } from '../../constants/message.js';
import {
  discordEnvironmentSchema,
  attachmentMetadataSchema,
  guildMemberInfoSchema,
} from './discord.js';
import { rawAssemblyInputsSchema } from './rawEnvelope.js';
import { THINKING_LEVELS } from '../../schemas/llmAdvancedParams.js';
import {
  crossChannelHistoryGroupSchema,
  referencedMessageSchema,
  turnModeSchema,
} from './message.js';

/**
 * Custom Fields Schema
 * Validates custom JSON fields for personality metadata
 * Allows arbitrary key-value pairs for extensibility
 */
export const customFieldsSchema = z.record(z.string(), z.unknown()).nullable();

/**
 * Explicitly-SET call params for one vision model tier. Only the numeric
 * sampling/output knobs a captioning call can honor — reasoning and
 * contextWindowTokens are text-generation concepts and deliberately absent.
 * `createChatModel`'s per-model param filtering sanitizes downstream.
 */
export const visionTierParamsSchema = z.object({
  // Bounds mirror the snake_case siblings in schemas/llmAdvancedParams.ts
  // (SamplingParamsSchema / max_tokens): this schema crosses the BullMQ
  // job-payload boundary, so it range-validates like every other boundary
  // schema instead of trusting the DB-side write validation alone.
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().positive().optional(),
  topP: z.number().min(0).max(1).optional(),
  topK: z.number().int().min(0).optional(),
  minP: z.number().min(0).max(1).optional(),
  topA: z.number().min(0).max(1).optional(),
  frequencyPenalty: z.number().min(-2).max(2).optional(),
  presencePenalty: z.number().min(-2).max(2).optional(),
  repetitionPenalty: z.number().min(0).max(2).optional(),
  /** Determinism knob — applies to captioning (reproducible descriptions) as much as text. */
  seed: z.number().int().optional(),
});

export type VisionTierParams = z.infer<typeof visionTierParamsSchema>;

/** The vision-callable param keys, derived from the schema so the two can't drift. */
export const VISION_TIER_PARAM_KEYS = Object.keys(
  visionTierParamsSchema.shape
) as (keyof VisionTierParams)[];

/**
 * Pick the explicitly-SET vision-callable params off any params-bearing config
 * (a mapped LlmConfig row, a resolved config). Undefined when none are set —
 * no entry beats an empty object. Single shared picker: the vision resolver
 * uses it at resolution time so `ResolvedVisionConfig.params` is the ONE
 * carrier the gateway stamp reads.
 */
export function pickVisionTierParams(
  source: Partial<Record<keyof VisionTierParams, number>>
): VisionTierParams | undefined {
  const out: VisionTierParams = {};
  let found = false;
  for (const key of VISION_TIER_PARAM_KEYS) {
    const value = source[key];
    if (value !== undefined) {
      out[key] = value;
      found = true;
    }
  }
  return found ? out : undefined;
}

/**
 * Loaded Personality Schema
 *
 * This is the SINGLE SOURCE OF TRUTH for the LoadedPersonality type.
 * The TypeScript type is inferred from this schema using z.infer.
 *
 * Represents a personality loaded from the database with all configuration.
 */
export const loadedPersonalitySchema = z.object({
  // Identity
  id: z.string(),
  name: z.string(),
  displayName: z.string(),
  slug: z.string(),
  /** Internal user UUID of the personality owner. Used for diagnostic-log
   * snapshots so /inspect can render the right view for owner vs non-owner.
   * Already queried by PERSONALITY_SELECT — exposed here so consumers can
   * read it without going back to the DB. */
  ownerId: z.string(),

  // Core configuration
  systemPrompt: z.string(),
  model: z.string(),
  visionModel: z.string().optional(),
  /**
   * Ordered vision-model fallback chain the worker retries down when the primary
   * vision model FAILS at runtime (auto-fallback). Gateway-stamped from the
   * DB-resolved defaults (`AdminSettings.globalDefaultVisionConfigId` →
   * `freeDefaultVisionConfigId`) since the worker has no Prisma — all DB resolution
   * stays gateway-side, the worker just walks the list. Absent/empty = no admin
   * fallback tiers configured; the worker still has its local T2 (native main-model
   * vision) and T5 (hardcoded floor) tiers. The worker composes + dedupes the full
   * chain; this carries only the tiers it can't compute locally.
   */
  visionFallbackModels: z.array(z.string()).optional(),
  /**
   * Explicitly-SET call params of the resolved vision config(s), keyed by model
   * name — covers the primary vision model AND the fallback-tier models (each
   * tier uses ITS config's params). Gateway-stamped from the vision cascade
   * (`stampResolvedConfig`); the worker looks up by the tier's resolved model
   * at invoke time. Absent key / absent map = no explicit params for that
   * model — the vision call uses system defaults (`AI_DEFAULTS.VISION_TEMPERATURE`).
   * Without this carrier, dashboard-set vision-preset params are decorative.
   */
  visionConfigParams: z.record(z.string(), visionTierParamsSchema).optional(),
  /**
   * Provider routing key (e.g. 'openrouter', 'zai-coding'). Drives
   * provider-tier baseURL selection in ModelFactory and any auto-fallthrough
   * decisions in ProviderRouter. String-typed (not the AIProvider enum)
   * because the DB column is a free-form string and may carry future provider
   * values not yet in the enum. Defaults to 'openrouter' to preserve
   * pre-zai-coding behavior for any LoadedPersonality constructed without
   * explicit provider data.
   */
  provider: z.string().default('openrouter'),

  // LLM parameters
  temperature: z.number(),
  maxTokens: z.number().optional(),
  topP: z.number().optional(),
  topK: z.number().optional(),
  frequencyPenalty: z.number().optional(),
  presencePenalty: z.number().optional(),
  repetitionPenalty: z.number().optional(),
  contextWindowTokens: z.number(),

  // Advanced sampling parameters (from user LLM config)
  minP: z.number().optional(),
  topA: z.number().optional(),
  seed: z.number().optional(),

  // Output control
  logitBias: z.record(z.string(), z.number()).optional(),
  responseFormat: z
    .object({
      type: z.enum(['text', 'json_object']),
    })
    .optional(),

  // Canonical thinking level (for reasoning models: o1/o3, Claude, DeepSeek R1, GLM).
  // Absent means "send nothing, take the provider default"; 'off' explicitly disables.
  thinking: z.enum(THINKING_LEVELS).optional(),

  // OpenRouter-specific routing/transform params
  transforms: z.array(z.string()).optional(),
  route: z.literal('fallback').optional(),
  verbosity: z.enum(['low', 'medium', 'high']).optional(),

  // Avatar URL with path-based cache-busting (timestamp embedded in filename)
  // e.g., /avatars/cold-1705827727111.png
  avatarUrl: z.string().optional(),

  // Character definition fields
  characterInfo: z.string(),
  personalityTraits: z.string(),
  personalityTone: z.string().optional(),
  personalityAge: z.string().optional(),
  personalityAppearance: z.string().optional(),
  personalityLikes: z.string().optional(),
  personalityDislikes: z.string().optional(),
  conversationalGoals: z.string().optional(),
  conversationalExamples: z.string().optional(),

  // Custom error message for this personality (shown to users on LLM failures)
  errorMessage: z.string().optional(),

  // Voice configuration (prerequisite for TTS — personality must have voice reference set up)
  /** Whether this personality has a voice reference configured for TTS.
   * Defaults to false — DB column has @default(false), and Zod provides the same default
   * for objects constructed without this field. */
  voiceEnabled: z.boolean().default(false),
});

/**
 * Mentioned persona schema
 * Information about a user mentioned in the message via @mention
 */
export const mentionedPersonaSchema = z.object({
  personaId: z.string(),
  personaName: z.string(),
});

/**
 * Referenced channel schema
 * Information about a channel mentioned in the message via #channel
 * Used for LTM scoping (retrieving memories from specific channels)
 */
export const referencedChannelSchema = z.object({
  channelId: z.string(),
  channelName: z.string(),
  topic: z.string().optional(),
  guildId: z.string().optional(),
});

/**
 * One skipped activation-trigger message coalesced into a survivor generation job.
 * Carries the Discord message ID (to resolve the already-persisted history row)
 * and the Discord user ID of that message's author (for per-author incognito
 * evaluation and to record one deferred-memory interaction per skipped message).
 */
export const skippedMessageSchema = z.object({
  messageId: z.string().min(1),
  authorId: z.string().min(1),
  /**
   * This entry's OWN author's privacy mode when their message arrived. Absent
   * means the producer is older than this field; the worker then reads the store.
   */
  turnMode: turnModeSchema.optional(),
});

export type SkippedMessage = z.infer<typeof skippedMessageSchema>;

/**
 * Marks a generation job as a reroll of an existing assistant reply. The
 * worker keys its processed-lock on `rowId` + `attemptId` instead of the
 * trigger message (which already holds the original turn's lock), skips TTS,
 * and reports the memory ids it wrote.
 */
export const rerollContextSchema = z.object({
  /** History row of the reply being replaced. */
  rowId: z.string().min(1),
  /** One id per click; makes the lock key unique to this attempt. */
  attemptId: z.string().min(1),
  /** Discord id of whoever clicked; pays for keys, quotas and usage. No fallback to the author. */
  payerUserId: z.string().min(1),
  /**
   * Triggered rerolls only: the trigger row's creation time (ISO). History
   * assembly drops rows created at or after it, so the old reply and anything
   * that followed it cannot leak into the regenerated turn.
   */
  historyBefore: z.string().datetime().optional(),
  /**
   * The rerolled reply was a personal turn under the requester's
   * `/memory incognito` session: the persona stays, the memory write is
   * skipped. Distinct from `context.incognito`, which strips the persona.
   */
  skipMemoryWrite: z.boolean().optional(),
});

export type RerollContext = z.infer<typeof rerollContextSchema>;

// guildMemberInfoSchema lives in discord.ts (Discord member data; also needed
// by rawEnvelope.ts, which personality.ts imports — defining it here would
// create a schema-module cycle).

/**
 * Request context schema
 * Includes all contextual information about a message
 */
export const requestContextSchema = z.object({
  // Context-payload variant — 'envelope' is the only value: the producer
  // omits the re-derivable fields (referencedMessages, mentionedPersonas,
  // referencedChannels) and the worker assembles them from rawAssemblyInputs.
  // Optional here (kept off the inferred type's required set so existing
  // RequestContext construction sites don't all need it), but the job-schema
  // layer requires it — an absent kind fails loud at the gateway enqueue
  // (jobContextBaseSchema), as does a missing rawAssemblyInputs
  // (llmGenerationContextSchema).
  kind: z.literal('envelope').optional(),
  userId: z.string(), // Discord ID of the author; their BYOK keys pay, except on a reroll (reroll.payerUserId)
  userInternalId: z.string().optional(), // Author's internal UUID (usage logging, except a reroll paid by someone else)
  userName: z.string().optional(),
  // Discord message ID that triggered this request (for diagnostic lookup)
  triggerMessageId: z.string().optional(),
  // Discord username (e.g., 'lbds137') - for disambiguation when persona name matches personality name
  discordUsername: z.string().optional(),
  // User's preferred timezone (IANA format, e.g., 'America/New_York')
  userTimezone: z.string().optional(),
  channelId: z.string().optional(),
  serverId: z.string().optional(),
  sessionId: z.string().optional(),
  isProxyMessage: z.boolean().optional(),
  // Active speaker persona
  activePersonaId: z.string().optional(),
  activePersonaName: z.string().optional(),
  // Guild-specific info about the active speaker (roles, color, join date)
  activePersonaGuildInfo: guildMemberInfoSchema.optional(),
  // Guild info for other participants (from extended context, keyed by personaId)
  // Note: Only available for extended context participants; DB history doesn't store guild info
  participantGuildInfo: z.record(z.string(), guildMemberInfoSchema).optional(),
  // Attachments (from triggering message)
  attachments: z.array(attachmentMetadataSchema).optional(),
  // Extended context attachments (proactively fetched images, limited by maxImages setting)
  extendedContextAttachments: z.array(attachmentMetadataSchema).optional(),
  // Discord environment
  environment: discordEnvironmentSchema.optional(),
  // Referenced messages (from replies and message links)
  referencedMessages: z.array(referencedMessageSchema).optional(),
  // Mentioned users (from @mentions in message content)
  mentionedPersonas: z.array(mentionedPersonaSchema).optional(),
  // Referenced channels (from #channel mentions - used for LTM scoping)
  referencedChannels: z.array(referencedChannelSchema).optional(),
  // Weigh-in mode flag (read-the-room framing; anonymity is controlled by `incognito`)
  isWeighIn: z.boolean().optional(),
  // Anonymity for chime-in/random: skip persona + LTM read/write + epoch when true
  incognito: z.boolean().optional(),
  // Cross-channel conversation history (grouped by channel)
  crossChannelHistory: z.array(crossChannelHistoryGroupSchema).optional(),
  // Whether the triggering message was a voice message (for voice-only TTS mode)
  isVoiceMessage: z.boolean().optional(),
  /**
   * The author's privacy mode when the triggering message arrived. Absent means
   * the producer is older than this field; the worker then reads the store.
   */
  turnMode: turnModeSchema.optional(),
  // Raw Discord-origin assembly inputs the worker assembles context from.
  // Optional here like `kind`; the job-schema layer (llmGenerationContextSchema)
  // rejects a generation job without it.
  rawAssemblyInputs: rawAssemblyInputsSchema.optional(),
  // Skipped activation-trigger messages coalesced into this survivor generation job
  skippedMessages: z.array(skippedMessageSchema).max(COALESCING.MAX_SKIPPED_MESSAGES).optional(),
  // Set when this job regenerates an existing reply (see rerollContextSchema)
  reroll: rerollContextSchema.optional(),
});

// Infer TypeScript types from schemas
export type LoadedPersonality = z.infer<typeof loadedPersonalitySchema>;

/**
 * Check if a personality has voice enabled for TTS.
 * Centralizes the check — use this instead of reading the field directly
 * so TTS gating logic has a single source of truth.
 */
export function isVoiceEnabled(personality: LoadedPersonality): boolean {
  return personality.voiceEnabled === true;
}

export type MentionedPersona = z.infer<typeof mentionedPersonaSchema>;

export type ReferencedChannel = z.infer<typeof referencedChannelSchema>;

export type RequestContext = z.infer<typeof requestContextSchema>;
