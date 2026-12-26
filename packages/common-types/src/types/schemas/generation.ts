/**
 * Generation Schemas
 *
 * Zod schemas for AI generation requests, results, and error info.
 */

import { z } from 'zod';
import { incognitoKindSchema } from './message.js';
import {
  FOOTER_STYLES,
  MAX_PRESET_NOTICES_PER_REPLY,
  PRESET_NOTICE_KINDS,
} from '../../constants/footerVocabulary.js';
import { PRESET_CHANGE_NOTICE_ACK_MAX_IDS } from '../../schemas/api/internal.js';
import {
  ApiErrorType,
  ApiErrorCategory,
  QUOTA_FALLBACK_CATEGORIES,
} from '../../constants/index.js';
import { TTS_PROVIDER_IDS } from '../../services/tts/TtsProvider.js';
import { loadedPersonalitySchema, requestContextSchema } from './personality.js';

/**
 * Source of the resolved LLM config in the cascade. Single source of truth:
 * the type, the runtime guard, and the Zod validator all derive from this
 * tuple, so a new layer is a one-line change here.
 */
export const CONFIG_SOURCE_IDS = ['personality', 'user-personality', 'user-default'] as const;

export type ConfigSourceId = (typeof CONFIG_SOURCE_IDS)[number];

/**
 * Generate request schema
 * Full validation schema for /ai/generate endpoint
 */
export const generateRequestSchema = z.object({
  personality: loadedPersonalitySchema,
  message: z.union([z.string(), z.object({}).passthrough()]),
  context: requestContextSchema,
  userApiKey: z.string().optional(),
});

/**
 * Error Info Schema
 *
 * Structured error information for LLM generation failures.
 * Includes classification for retry logic and user-friendly messages.
 */
const errorInfoSchema = z.object({
  /** Error type for retry logic (transient, permanent, unknown) */
  type: z.nativeEnum(ApiErrorType),
  /** Specific error category for user messaging */
  category: z.nativeEnum(ApiErrorCategory),
  /** HTTP status code if available */
  statusCode: z.number().optional(),
  /** User-friendly error message */
  userMessage: z.string(),
  /** Technical details for logging and diagnostics only (e.g., raw HTTP error
   *  message); bot-client must not render this field to users (TASK-1569 owner
   *  ruling — the error spoiler carries category + reference id only). */
  technicalMessage: z.string().optional(),
  /** Approved copy the user must act on (e.g. re-enter a key), rendered plainly by
   *  bot-client outside the error spoiler; never raw exception text. */
  userActionMessage: z.string().optional(),
  /** Unique reference ID for support */
  referenceId: z.string(),
  /** Whether this error should have been retried */
  shouldRetry: z.boolean(),
  /** OpenRouter request ID for support (from x-request-id header) */
  requestId: z.string().optional(),
  /** Unix timestamp (ms) when an active rate-limit window resets.
   *  Populated only on 429 errors that surfaced an `X-RateLimit-Reset` header. */
  rateLimitResetMs: z.number().optional(),
});

/**
 * The memory rows a reroll job wrote, or that a retry of a listed pending row
 * would write, with the reroll they belong to. The gateway reads this back from
 * the stored job result and trusts the ids only when `rowId` and `attemptId`
 * match the route's.
 */
export const rerollMemoryReportSchema = z.object({
  /** From `context.reroll`. */
  rowId: z.string().min(1),
  /** From `context.reroll`. */
  attemptId: z.string().min(1),
  memoryIds: z.array(z.string()).max(100),
  pendingIds: z.array(z.string()).max(100),
});

/**
 * Generation Payload Schema
 *
 * SINGLE SOURCE OF TRUTH for the core AI generation result payload.
 * This is the shared contract between:
 * - HTTP API responses (GenerateResponse.result)
 * - Internal job results (LLMGenerationResult)
 *
 * Following DRY principle while maintaining proper decoupling between
 * API contracts and internal formats.
 */
const generationPayloadSchema = z.object({
  content: z.string(),
  attachmentDescriptions: z.string().optional(),
  referencedMessagesDescriptions: z.string().optional(),
  metadata: z
    .object({
      retrievedMemories: z.number().optional(),
      /** Input/prompt tokens consumed */
      tokensIn: z.number().optional(),
      /** Output/completion tokens consumed */
      tokensOut: z.number().optional(),
      /** Cached prompt tokens read from the provider prefix cache (absent when provider did not report) */
      cacheReadTokens: z.number().optional(),
      /** Prompt tokens written to the provider prefix cache (absent when provider did not report) */
      cacheWriteTokens: z.number().optional(),
      processingTimeMs: z.number().optional(),
      modelUsed: z.string().optional(),
      /**
       * The model id the provider reported serving. Populated on essentially
       * every response, not only routed ones. It differs from `modelUsed`
       * both when a router alias genuinely resolved and when the provider
       * echoes a cosmetically different spelling of the same directly-
       * requested model, so a consumer must not treat mere inequality as
       * evidence of routing. Absent only when the response carried no
       * reported model id at all.
       */
      routedModel: z.string().optional(),
      /**
       * The EFFECTIVE provider that served the request — the fallback route
       * when a swap fired, not the configured one. `fallbackFromProvider`
       * below carries the configured provider on exactly those turns.
       */
      providerUsed: z.string().optional(),
      /**
       * Provider of the fallback attempt that ALSO failed (set by both the
       * auto-promotion fallback and the quota fallback; may equal
       * `providerUsed` when a second model on the same route failed). Lets the
       * `Failed:` footer line name both routes with their reasons, or note
       * `, both models` when the same route failed twice.
       */
      fallbackProviderAttempted: z.string().optional(),
      /**
       * Error category of the failed fallback attempt `fallbackProviderAttempted`
       * names; when several further attempts failed, the first of them.
       */
      fallbackFailureCategory: z.nativeEnum(ApiErrorCategory).optional(),
      /**
       * The configured (or auto-promoted) provider the request was routed
       * AWAY from, set only when a fallback swap actually SERVED the
       * response — `providerUsed` is then the route that served it. Absent
       * on the happy path and on a both-routes-failed error, which carries
       * `fallbackProviderAttempted` instead; the two are produced on
       * disjoint paths. Lets the footer name the route a served swap left
       * (`Fallback: z.ai <reason>` or `Fallback: z.ai unavailable`).
       */
      fallbackFromProvider: z.string().optional(),
      /**
       * `true` when the request was configured for `zai-coding` and
       * ProviderRouter redirected it to OpenRouter upfront because the user
       * had no coding-plan key. Lets the model footer annotate `• via
       * OpenRouter (no coding plan key)` when OpenRouter serves the turn.
       */
      fallthroughTriggered: z.boolean().optional(),
      /** Source of LLM config (derived from CONFIG_SOURCE_IDS — single source of truth). */
      configSource: z.enum(CONFIG_SOURCE_IDS).optional(),
      /** Whether response was generated using guest mode (free model, no API key) */
      isGuestMode: z.boolean().optional(),
      /** Whether cross-turn duplication was detected (same response as previous turn) */
      crossTurnDuplicateDetected: z.boolean().optional(),
      /** Whether fresh mode was active (LTM retrieval skipped; memories kept) */
      freshModeEnabled: z.boolean().optional(),
      /** Whether incognito mode was active (LTM storage skipped) */
      incognitoModeActive: z.boolean().optional(),
      /** How incognito mode was active (see `messageMetadataSchema.incognitoKind`); set with `incognitoModeActive: true` */
      incognitoKind: incognitoKindSchema.optional(),
      /**
       * Extracted thinking/reasoning content from <think> tags.
       * Only present if the model included thinking blocks in its response.
       * Carried as diagnostic metadata alongside the response.
       */
      thinkingContent: z.string().optional(),
      /** Pipeline step that failed (only set on error) */
      failedStep: z.string().optional(),
      /** Last successfully completed pipeline step (only set on error) */
      lastSuccessfulStep: z.string().optional(),
      /** Error stack trace for debugging (only set on error) */
      errorStack: z.string().optional(),
      /** Discord message ID that triggered the request (for idempotency tracking) */
      triggerMessageId: z.string().optional(),
      /**
       * Memory rows this generation wrote, or that a retry of a listed pending
       * row would write. Set ONLY for reroll jobs (empty arrays when nothing
       * was stored, e.g. incognito): the bot echoes them to the reroll
       * commit/abort routes so a failed reroll can remove them.
       */
      rerollMemory: rerollMemoryReportSchema.optional(),
      /** Reason processing was skipped (e.g., 'idempotency_check_failed') */
      skipReason: z.string().optional(),
      /** Resolved response footer style (from config cascade) */
      footerStyle: z.enum(FOOTER_STYLES).optional(),
      /** Redis key for TTS audio buffer (format: tts-audio:{jobId}) */
      ttsAudioKey: z.string().optional(),
      /** MIME type of TTS audio — determines Discord file extension (.wav or .mp3).
       *  Expected values: 'audio/wav' (voice-engine) or 'audio/mpeg' (ElevenLabs).
       *  Consumer defaults to .wav for unrecognized types. */
      ttsAudioContentType: z.string().optional(),
      /** TTS provider that ACTUALLY produced the audio (post-dispatch). May
       *  differ from the user's configured provider if the dispatcher fell
       *  through to a fallback. Surfacing this catches the same misattribution
       *  class that hid the Mistral STT bug — silent fallbacks mean a user
       *  configured Mistral but heard self-hosted output and couldn't tell.
       *  Constrained to the runtime TtsProviderId union (derived from the
       *  shared TTS_PROVIDER_IDS tuple — single source of truth). */
      ttsProviderUsed: z.enum(TTS_PROVIDER_IDS).optional(),
      /** Whether the TTS dispatcher fell through from the configured provider
       *  to a fallback. True iff `ttsProviderUsed` differs from the user's
       *  resolved configured provider for this turn. Surfaces silent-fallback
       *  cases in the diagnostic UI without requiring users to compare
       *  provider IDs themselves. */
      ttsUsedFallback: z.boolean().optional(),
      /** Bot-owner-visible diagnostics from the TTS dispatcher's fallback walk —
       *  e.g., "Mistral skipped because reference audio exceeds 30s". Rendered
       *  by bot-client only when the receiving user is the bot owner; silent
       *  for other users (the audio still plays via fallback, no UX disruption).
       *
       *  Bounded to defend against a future contributor inadvertently sending
       *  a notice that would push the response past Discord's 2000-char per-message
       *  limit. The 500-char per-notice cap and 10-notice array cap each give 2x
       *  headroom over the single-provider-chain worst case. */
      ttsNotices: z.array(z.string().max(500)).max(10).optional(),
      /** A model swap that fired for this turn: either the tier-aware quota
       *  fallback (the configured preset's model was quota-blocked and the
       *  request retargeted to the admin default) or the guest/free ladder
       *  substituting a free model at admission time (`category:
       *  'guest_mode'`). Announced in the footer — a model swap is never
       *  silent (an unexplained voice shift reads as a bug). `mode`
       *  distinguishes the pre-dispatch decision ('proactive') from the
       *  in-turn retry after a fresh failure ('reactive'). */
      quotaFallback: z
        .object({
          fromModel: z.string(),
          toModel: z.string(),
          category: z.enum(QUOTA_FALLBACK_CATEGORIES),
          mode: z.enum(['proactive', 'reactive']),
        })
        .optional(),
      /** Set when the z.ai free-tier piggyback admission DENIED this request:
       *  the piggyback model left the guest pool and a normal free model served.
       *  Carries the boolean only — the deny reason stays in worker logs and
       *  never reaches guest-visible text. */
      piggybackSkipped: z.boolean().optional(),
      /** The denied piggyback model id, spelled as the request carried it.
       *  Meaningful only alongside `piggybackSkipped === true`; rendered in the
       *  footer's temporary-unavailability note. */
      piggybackModel: z.string().optional(),
      /** One-time preset-change notices to show in the footer of this reply. */
      presetNotices: z
        .array(
          z.object({
            presetName: z.string(),
            changeKind: z.enum(PRESET_NOTICE_KINDS),
          })
        )
        .max(MAX_PRESET_NOTICES_PER_REPLY)
        .optional(),
      /** Row ids for the shown preset notices, acknowledged after full delivery. */
      presetNoticeIds: z.array(z.string().uuid()).max(PRESET_CHANGE_NOTICE_ACK_MAX_IDS).optional(),
    })
    .optional(),
});

/**
 * LLM Generation Result Schema
 *
 * SINGLE SOURCE OF TRUTH for internal job results passed through Redis streams.
 * Extends GenerationPayload with success/error fields for internal processing.
 */
export const llmGenerationResultSchema = generationPayloadSchema.extend({
  requestId: z.string(),
  success: z.boolean(),
  error: z.string().optional(),
  // Override content to be optional when success=false
  content: z.string().optional(),
  // Custom error message from personality (for webhook response on failures)
  personalityErrorMessage: z.string().optional(),
  // Structured error info for retry logic and user messaging
  errorInfo: errorInfoSchema.optional(),
});

// Infer TypeScript types from schemas
export type GenerateRequest = z.infer<typeof generateRequestSchema>;

/** Structured error info type for error classification consumers */
export type ApiErrorInfo = z.infer<typeof errorInfoSchema>;

export type LLMGenerationResult = z.infer<typeof llmGenerationResultSchema>;
