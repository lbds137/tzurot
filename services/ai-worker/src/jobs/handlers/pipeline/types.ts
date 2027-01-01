/**
 * Pipeline Types for LLM Generation
 *
 * Defines the context and step interfaces for the generation pipeline.
 * This pattern ensures thread-safety by passing state through function arguments
 * instead of storing it on class instances.
 */

import type { Job } from 'bullmq';
import type { AIProvider } from '@tzurot/common-types/constants/ai';
import type { ResolvedConfigOverrides } from '@tzurot/common-types/schemas/api/configOverrides';
import type { AudioProviderId } from '@tzurot/common-types/types/audio-provider';
import type { LLMGenerationJobData } from '@tzurot/common-types/types/jobs';
import type { AttachmentMetadata } from '@tzurot/common-types/types/schemas/discord';
import type { LLMGenerationResult } from '@tzurot/common-types/types/schemas/generation';
import type {
  CrossChannelHistoryGroupEntry,
  StoredReferencedMessage,
} from '@tzurot/common-types/types/schemas/message';
import type { SttDispatch } from '@tzurot/common-types/types/sttProvider';
import type { DiagnosticCollector } from '../../../services/DiagnosticCollector.js';
import type { EffectiveTier, KeyProvenance } from '../../../services/effectiveTier.js';
import type { ProcessedAttachment } from '../../../services/MultimodalProcessor.js';
import type { FallbackRoute } from '../../../services/ProviderRouter.js';
import type { QuotaFallbackCategory, QuotaFallbackInfo } from '../../../services/quotaFallback.js';
import type { AssetDescriptionRow } from '../../../services/multimodal/AssetDescriptionStore.js';

/**
 * Conversation history entry (raw format from job data)
 */
export interface ConversationHistoryEntry {
  /** Message ID (Discord message ID for extended context, UUID for DB history) */
  id?: string;
  role: string;
  content: string;
  createdAt?: string;
  tokenCount?: number;
  /** Whether this message was forwarded from another channel */
  isForwarded?: boolean;
  /** User's persona ID */
  personaId?: string;
  /** User's persona display name */
  personaName?: string;
  /** Discord username for disambiguation when persona name matches personality name */
  discordUsername?: string;
  /** AI personality ID (for multi-AI channel attribution) */
  personalityId?: string;
  /** AI personality's display name (for multi-AI channel attribution) */
  personalityName?: string;
  /** Structured metadata (referenced messages, attachments) - formatted at prompt time */
  messageMetadata?: {
    // The schema type, not a hand-written copy of it: a re-declaration here
    // makes any new stored-reference field invisible to this path until
    // someone remembers to update it in three places.
    referencedMessages?: StoredReferencedMessage[];
  };
}

/**
 * Participant in a conversation
 */
export interface Participant {
  personaId: string;
  personaName: string;
  isActive: boolean;
}

/**
 * Resolved LLM configuration with user overrides applied
 */
export interface ResolvedConfig {
  /** Effective personality with config overrides */
  effectivePersonality: LLMGenerationJobData['personality'];
  /** Source of the config */
  configSource: 'personality' | 'user-personality' | 'user-default';
}

/**
 * Resolved API key information
 */
export interface ResolvedAuth {
  /** The resolved API key (undefined means use system key) */
  apiKey: string | undefined;
  /**
   * The effective provider after any routing decisions. May differ from the
   * `LlmConfig.provider` when ProviderRouter applied a fallthrough (e.g.,
   * configured `zai-coding` redirected to `openrouter` for a user without a
   * z.ai-coding key).
   *
   * Typed as `AIProvider | undefined` (not `string | undefined`) because the
   * sole producer is `ProviderRouter.resolveRoute`, whose `effectiveProvider`
   * field is `AIProvider`. Narrowing here lets consumers (e.g., the vision
   * cross-provider auth path) avoid `as AIProvider` casts and catches
   * mis-assignments at compile time.
   */
  provider: AIProvider | undefined;
  /** Whether in guest mode (free models only) */
  isGuestMode: boolean;
  /** Origin of the resolved API key ('user' | 'system' | 'none'), computed at the AuthStep seam. */
  keyProvenance: KeyProvenance;
  /** Effective capability/routing tier ('paid' | 'free'), computed once at the AuthStep seam via resolveEffectiveTier. */
  effectiveTier: EffectiveTier;
  /**
   * The user's provider-routing opt-out for their own OpenRouter key. A
   * user-level fact resolved once per job, NOT tied to the key currently
   * resolved here: a fallback hop can swap the key, so the request builder
   * applies it only when the attempt's `keyProvenance` is `'user'` and the
   * provider is OpenRouter. `false` for guest-mode and no-user jobs.
   */
  providerRoutingOptOut: boolean;
  /**
   * Audio-provider credentials keyed by provider id. One key authorizes ALL
   * of that provider's audio endpoints (TTS + STT + cloning) — Mistral's
   * `/v1/audio/speech` and `/v1/audio/transcriptions` use the same key, as
   * does ElevenLabs across cloning + TTS + Scribe.
   *
   * **Required on the type**. AuthStep always sets it — empty `Map` if no
   * audio keys are configured. Required-but-possibly-empty is the right
   * shape: consumers can do `auth.audioProviderKeys.get('elevenlabs')`
   * without a defensive `?? new Map()`, and TS rejects test fixtures that
   * forget the field.
   */
  audioProviderKeys: ReadonlyMap<AudioProviderId, string>;
  /**
   * Resolved STT dispatch (provider + matching BYOK key when applicable).
   * Computed by AuthStep from `audioProviderKeys` + `SttResolver` so the
   * downstream attachment-processing path picks up the user's STT preference
   * without each step needing to re-resolve. Optional because AuthStep can
   * skip computation when no SttResolver is wired (test fixtures); the
   * downstream consumers fall back to a voice-engine dispatch in that case.
   */
  sttDispatch?: SttDispatch;
  /**
   * `true` when ProviderRouter auto-promoted an OpenRouter `z-ai/<model>`
   * request to z.ai-direct. Together with `fallback`, enables GenerationStep
   * to retry-with-fallback if the promoted z.ai request fails.
   */
  wasAutoPromoted?: boolean;
  /**
   * Set `true` only when ProviderRouter took the no-coding-plan-key
   * fallthrough (`zai-coding` → OpenRouter); absent otherwise. Threaded into
   * result metadata so the footer can annotate `• via OpenRouter (no coding
   * plan key)` when OpenRouter serves the turn.
   */
  fallthroughTriggered?: boolean;
  /**
   * Pre-computed OpenRouter passthrough route — populated only when
   * `wasAutoPromoted` is true, the OpenRouter catalog does not confirm the
   * model absent, and the OpenRouter key resolves. Contains everything
   * GenerationStep needs to swap to OpenRouter on a z.ai failure (catalog
   * drift defense in depth — the whitelist may go stale if z.ai deprecates
   * a model).
   *
   * `model` is the ORIGINAL `z-ai/<model>` namespaced form (not the
   * stripped form sent to z.ai), so the OpenRouter retry uses the right
   * route on its end. Shape defined in `services/ai-worker/src/services/ProviderRouter.ts`.
   */
  fallback?: FallbackRoute;
  /**
   * Set when AuthStep's PROACTIVE quota check retargeted the resolved model
   * (the configured preset was already known-doomed via the exhaustion/rate
   * caches). GenerationStep threads it into result metadata so the footer
   * announces the swap — retargeting is never silent.
   */
  quotaFallback?: QuotaFallbackInfo;
  /** Set by the guest-mode z.ai piggyback denial — the boolean only, never
   *  the deny reason; threaded to result metadata for the footer note. */
  piggybackSkipped?: boolean;
  /** The denied piggyback model id, as the request carried it; set by the
   *  guest-mode piggyback denial alongside `piggybackSkipped`. */
  piggybackModel?: string;
  /**
   * Set ONLY when AuthStep's DEMOTION tier fired — a known-doomed promoted
   * route moved to its OpenRouter passthrough, same model, different pool.
   *
   * The demotion keeps the user's model, so the reactive quota retarget is
   * still owed if the passthrough fails. But the demotion also means the quota
   * error never reaches the reactive tier to be classified: the doom cache
   * short-circuits it. This carries the category that was classified up here so
   * the tier stays eligible.
   *
   * Deliberately distinct from `quotaFallback` above, which the proactive
   * RETARGET also sets — that path has already spent the reactive tier, and
   * inheriting from it would retarget the admin default to itself.
   */
  inheritedQuotaCategory?: QuotaFallbackCategory;
}

/** One trigger attachment as DownloadAttachmentsStep received it, with its download outcome. */
export interface TriggerAttachmentDownload {
  /** The attachment before download: `url` is still the CDN URL. */
  original: AttachmentMetadata;
  /** The downloaded copy (`url` is a data URL, CDN URL in `originalUrl`), or null when its download failed. */
  downloaded: AttachmentMetadata | null;
}

/**
 * Preprocessing results from dependency jobs
 */
export interface PreprocessingResults {
  /** Processed attachments from direct message */
  processedAttachments: ProcessedAttachment[];
  /** Attachments from referenced messages, keyed by reference number */
  referenceAttachments: Record<number, ProcessedAttachment[]>;
  /** Processed attachments from extended context (inline processing) */
  extendedContextAttachments?: ProcessedAttachment[];
}

/**
 * Prepared context for RAG generation
 */
export interface PreparedContext {
  /** Raw conversation history entries */
  rawConversationHistory: ConversationHistoryEntry[];
  /** Oldest timestamp in history (for LTM deduplication) */
  oldestHistoryTimestamp?: number;
  /** Oldest timestamp over refs + cross-channel ONLY (no current-channel
   * history) — the pessimistic component of the STM/LTM cutoff; the budget
   * pre-pass combines it with the EXACT oldest-shipped history timestamp. */
  nonHistoryOldestTimestamp?: number;
  /** All participants in the conversation */
  participants: Participant[];
  /** Cross-channel conversation history groups (from other channels with same personality) */
  crossChannelHistory?: CrossChannelHistoryGroupEntry[];
  /**
   * Generated roster blurbs for the sibling characters in this window, keyed by
   * personality id. Fetched in ContextStep rather than at render time because
   * the roster renders twice per turn (budget pre-pass + shipped prompt) and
   * both passes must see identical input. Undefined when the feature switch is
   * off, when no sibling has a renderable blurb, or when the fetch failed —
   * all three render name-only, which is the degrade this feature is designed
   * around.
   */
  characterBlurbs?: Record<string, string>;
  /**
   * The pair's recent-days digest text when the render gate passed; undefined =
   * omit the section. Fetched in ContextStep rather than at render time for the
   * same reason as characterBlurbs — the volatile prefix renders twice per turn
   * and both passes must see identical input.
   */
  recentDaysDigest?: string;
  /**
   * Durable captions for the window's distinct custom emoji, newest ref first.
   * Read in ContextStep off `discord_asset_descriptions` (the same scan the
   * prompt renders); undefined = the window carries no described emoji, and no
   * legend section renders. Fetched here rather than at render time for the
   * same reason as characterBlurbs — the volatile prefix renders twice per
   * turn and both passes must see identical input.
   */
  emojiLegendRows?: AssetDescriptionRow[];
}

/**
 * Generation context that flows through the pipeline
 *
 * This object accumulates state as it passes through each step.
 * It is created fresh for each job, ensuring thread safety.
 */
export interface GenerationContext {
  /**
   * The BullMQ job being processed.
   *
   * **Ordering invariant the types cannot express**:
   * `job.data.context.extendedContextAttachments` is optional on the wire — the
   * thin envelope genuinely omits it — but `ExtendedContextResolutionStep`
   * resolves it into a real array early in the pipeline, and every step after
   * that point may treat it as present. Its ABSENCE used to be an unnamed
   * instruction ("derive the list from the raw envelope"), which is what let a
   * `?? []` in an unrelated step silently disable extended-context vision
   * service-wide.
   *
   * A step inserted BEFORE that resolution gets no compiler help telling
   * "not yet resolved" apart from "resolved to nothing". If you add one, read
   * the field only after resolution, or resolve it yourself — do not
   * reintroduce a meaning for absence.
   */
  job: Job<LLMGenerationJobData>;

  /** Processing start time */
  startTime: number;

  /** Absolute epoch-ms deadline for the job's whole LLM phase, stamped once at
   * GenerationStep entry (`Date.now() + TIMEOUTS.LLM_JOB_BUDGET`). Every fallback
   * layer READS it (pre-hop checks) and threads it into attempts. Undefined only
   * before GenerationStep runs (tests/legacy). */
  llmDeadline?: number;

  /**
   * The trigger message's attachments in message order, as DownloadAttachmentsStep
   * received them after the sticker gate, each with its download outcome. Set by
   * DownloadAttachmentsStep; read by DependencyStep, which renders exactly one
   * entry per original. Worker-internal pipeline state, deliberately not on the
   * job payload. Undefined when DownloadAttachmentsStep did not run (a test that
   * starts mid-pipeline) or found no attachments: DependencyStep then treats
   * `job.data.context.attachments` as both the originals and their downloads.
   */
  triggerAttachmentDownloads?: TriggerAttachmentDownload[];

  /** Preprocessing results from dependency jobs (set by DependencyStep) */
  preprocessing?: PreprocessingResults;

  /** Resolved LLM config with user overrides (set by ConfigStep) */
  config?: ResolvedConfig;

  /** Resolved config cascade overrides (set by ConfigStep) */
  configOverrides?: ResolvedConfigOverrides;

  /** Resolved API key/auth info (set by AuthStep) */
  auth?: ResolvedAuth;

  /** Prepared conversation context (set by ContextStep) */
  preparedContext?: PreparedContext;

  /** Final response (set by GenerationStep) */
  result?: LLMGenerationResult;

  /**
   * Diagnostic collector instance, populated by GenerationStep so later
   * pipeline stages (notably TTSStep) can record additional data before
   * the orchestrator finalizes + stores the diagnostic log. Optional
   * because GenerationStep only sets it when the diagnostic flight-recorder
   * is active for this job (debug mode / always-on per config).
   *
   * Storage is asymmetric by design: success-path persistence happens
   * post-pipeline in the orchestrator (after TTSStep contributes its
   * attribution data), while error paths persist inline in GenerationStep
   * because the pipeline aborts before reaching TTSStep on failure.
   */
  diagnosticCollector?: DiagnosticCollector;
}

/**
 * Pipeline step interface
 *
 * Each step processes the context and returns an updated context.
 * Steps should be stateless and idempotent where possible.
 */
export interface IPipelineStep {
  /** Name of this step (for logging) */
  readonly name: string;

  /**
   * Process this step
   * @param context - Current context
   * @returns Updated context with this step's results added (sync or async)
   */
  process(context: GenerationContext): GenerationContext | Promise<GenerationContext>;
}
