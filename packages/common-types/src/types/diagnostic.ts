/**
 * Diagnostic Types for LLM Flight Recorder
 *
 * These types define the structure of diagnostic data captured during LLM requests.
 * The data is stored as JSONB in the llm_diagnostic_logs table for debugging
 * prompt construction issues.
 *
 * @module diagnostic
 */

import type { TtsProviderId } from '../services/tts/TtsProvider.js';
import type { ApiErrorCategory } from '../constants/error.js';
import type { TurnMode } from './schemas/message.js';

/**
 * Top-level diagnostic payload stored in the database.
 * Contains the complete "narrative" of an LLM request from input to output.
 */
export interface DiagnosticPayload {
  /** Metadata about the request */
  meta: DiagnosticMeta;

  /** Stage 1: Input processing results */
  inputProcessing: DiagnosticInputProcessing;

  /** Stage 2: Memory retrieval results */
  memoryRetrieval: DiagnosticMemoryRetrieval;

  /** Stage 3: Token budget allocation */
  tokenBudget: DiagnosticTokenBudget;

  /** Stage 4: Full assembled prompt (CRITICAL - no truncation) */
  assembledPrompt: DiagnosticAssembledPrompt;

  /** Stage 5: LLM configuration used */
  llmConfig: DiagnosticLlmConfig;

  /** Stage 6: Raw LLM response (FULL - no truncation) */
  llmResponse: DiagnosticLlmResponse;

  /** Stage 7: Post-processing applied */
  postProcessing: DiagnosticPostProcessing;

  /** Timing breakdown */
  timing: DiagnosticTiming;

  /** Error info (present only for failed requests) */
  error?: DiagnosticError;
}

/**
 * Error information for failed requests
 */
export interface DiagnosticError {
  /** Error message */
  message: string;
  /** Error category — always an `ApiErrorCategory` member */
  category: ApiErrorCategory;
  /** Reference ID for support */
  referenceId?: string;
  /** Raw error details (sanitized) */
  rawError?: Record<string, unknown>;
  /** Which pipeline stage failed */
  failedAtStage: string;
}

/**
 * Request metadata for identification and filtering
 */
export interface DiagnosticMeta {
  /** Unique request identifier (used for lookup) */
  requestId: string;
  /** Discord message ID that triggered this request (for lookup by message) */
  triggerMessageId?: string;
  /** Personality UUID */
  personalityId: string;
  /** Personality display name */
  personalityName: string;
  /** Discord ID of the personality owner. Captured at write time as an
   *  immutable telemetry snapshot — survives personality deletion within the
   *  7d log retention window. Used by /inspect view-builders to redact
   *  character internals (system prompt, memory previews) for non-owners.
   *  Stored as Discord snowflake (matching `userId` field semantics) so
   *  bot-client can compare directly against `interaction.user.id` without a
   *  Discord-ID-to-internal-UUID lookup. `null` indicates owner lookup was
   *  unavailable at write time; `/inspect` fails closed by redacting character
   *  internals for non-bot-owner viewers whenever this field is missing or
   *  `null`. */
  personalityOwnerDiscordId?: string | null;
  /** Discord user ID */
  userId: string;
  /** Discord guild ID (null for DMs) */
  guildId: string | null;
  /** Discord channel ID */
  channelId: string;
  /** ISO timestamp of request start */
  timestamp: string;
  /** The privacy mode the turn ran under. Absent on entries written before it
   *  was recorded and on jobs that carried none. */
  turnMode?: TurnMode;
}

/**
 * Which vision model produced an attachment's description, surfaced by the
 * `/inspect` Input view under the description line. `null` on the entry it's
 * paired with means a placeholder (chain exhausted / terminate category) or a
 * non-image attachment — neither has a producing model to name.
 */
export interface AttachmentDescriptionAttribution {
  /** Vision model the tier requested (or, on a cache hit, the cached producer). */
  model: string;
  /** Model the provider actually served, when it differs from the requested one. */
  routedModel?: string;
  /** True when the description came from the canonical description cache. */
  fromCache: boolean;
}

/**
 * Stage 1: Input processing - what the user sent
 */
export interface DiagnosticInputProcessing {
  /** Raw user message text */
  rawUserMessage: string;
  /**
   * Descriptions of processed attachments, paired with the vision model that
   * produced each one (`null` for a placeholder or a non-image attachment).
   */
  attachmentDescriptions: {
    description: string;
    attribution: AttachmentDescriptionAttribution | null;
  }[];
  /** Voice message transcript if any */
  voiceTranscript: string | null;
  /** Discord message IDs being replied to */
  referencedMessageIds: string[];
  /** Full content of referenced messages */
  referencedMessagesContent: string[];
  /** Query string used for memory search */
  searchQuery: string | null;
}

/**
 * Stage 2: Memory retrieval results
 */
export interface DiagnosticMemoryRetrieval {
  /** Memories found during retrieval */
  memoriesFound: DiagnosticMemoryEntry[];
  /** Whether fresh mode was enabled (skips LTM retrieval; memories kept) */
  freshModeEnabled: boolean;
}

/**
 * Individual memory entry with relevance info
 */
export interface DiagnosticMemoryEntry {
  /** Memory UUID */
  id: string;
  /**
   * Similarity score (0-1). On a superseded episode this is the POST-PENALTY
   * score; pair it with {@link originalScore} to recover the raw similarity.
   */
  score: number;
  /**
   * Pre-penalty similarity score of a superseded episode's head chunk. Present
   * only when the episode matched a superseded fact and survived demotion —
   * absence means the score is a raw (undemoted) similarity, so re-calibration
   * reads never mix the two without a marker.
   */
  originalScore?: number;
  /** True only on episodes stamped by episode-supersession filtering (post-penalty `score`). */
  superseded?: true;
  /** Preview: first 100 + last 100 chars */
  preview: string;
  /** Whether this memory was included in the final prompt */
  includedInPrompt: boolean;
}

/**
 * Stage 3: Token budget allocation
 */
export interface DiagnosticTokenBudget {
  /** Total context window size in tokens */
  contextWindowSize: number;
  /** Tokens used by system prompt (base) */
  systemPromptTokens: number;
  /**
   * Tokens of the FINAL current human message: the volatile prefix
   * (context/participants/references AND the selected facts/memories) plus
   * the user's turn. `memoryTokensUsed`/`factTokensUsed` are SUBSETS of this
   * number — the UI derives the prefix-other share by subtracting them.
   * `undefined` on logs written before the S0/S1/V restructure (when volatile
   * content lived inside the system prompt); presence of this field is the
   * version marker the UI branches on.
   */
  currentMessageTokens?: number;
  /** Tokens used by included memories */
  memoryTokensUsed: number;
  /** Tokens used by conversation history */
  historyTokensUsed: number;
  /** Number of memories dropped due to budget */
  memoriesDropped: number;
  /**
   * Tokens consumed by the `<facts>` block (wrapper + statements). Facts take
   * a reserved slice of the memory budget FIRST (episodes get the remainder).
   * Placement changed with the S0/S1/V restructure: facts now render in the
   * current message's volatile prefix, so on NEW logs (currentMessageTokens
   * present) this is a subset of `currentMessageTokens`; on OLD logs it was
   * included in `systemPromptTokens` and the UI subtracts it out there.
   * `undefined` on logs written before fact accounting existed.
   */
  factTokensUsed?: number;
  /** Facts included in the prompt. `undefined` on pre-fact-accounting logs. */
  factsIncluded?: number;
  /** Facts retrieved but dropped for budget. `undefined` on pre-fact-accounting logs. */
  factsDropped?: number;
  /** Number of history messages dropped due to budget */
  historyMessagesDropped: number;
  /**
   * Number of cross-channel messages actually included in the assembled prompt
   * (post-token-budget trim). Surfaces a "cross-channel: N msgs" line in the
   * diagnostic UI so a user can tell at a glance whether their crossChannel
   * setting + maxAge interaction actually produced context. `undefined` when
   * cross-channel was disabled for this turn.
   */
  crossChannelMessagesIncluded?: number;
  /**
   * TTS provider that actually produced the audio for this turn. `undefined`
   * when TTS was disabled or the dispatch failed (no audio attached). Surfaces
   * silent-fallback cases where the user's configured provider failed and the
   * dispatcher fell through to a backup. Pairs with `ttsUsedFallback` for the
   * UI rendering.
   */
  ttsProviderUsed?: TtsProviderId;
  /**
   * Whether `ttsProviderUsed` differs from the user's configured TTS provider
   * for this turn. The bot-client diagnostic UI annotates the TTS line with
   * "(via fallback)" when true so silent fallbacks don't masquerade as the
   * configured provider.
   */
  ttsUsedFallback?: boolean;
}

/**
 * Stage 4: The exact prompt sent to the LLM (NEVER truncate!)
 */
export interface DiagnosticAssembledPrompt {
  /** The EXACT messages array sent to the LLM */
  messages: DiagnosticMessage[];
  /** Estimated total tokens */
  totalTokenEstimate: number;
  /**
   * Per-section map of the system prompt (id, stability tier, char size,
   * offset into the system message). Written from the prompt builder's
   * section model; the prefix-diff tool reads it to annotate cache-miss
   * divergence offsets with the section they landed in. Absent on payloads
   * recorded before the section model shipped.
   */
  systemPromptSections?: DiagnosticPromptSection[];
}

/** One system-prompt section's placement (mirrors ai-worker's SectionDescription). */
export interface DiagnosticPromptSection {
  /** Stable section id (e.g. 'system_identity', 'chat_log') */
  id: string;
  /** Stability tier: S0 cross-persona static · S1 stable prefix (per-persona + per-channel/-speaker) · H history · V volatile */
  tier: 'S0' | 'S1' | 'H' | 'V';
  /** Rendered length in chars (separators excluded) */
  chars: number;
  /** Offset of the section's first char in the system message */
  offset: number;
}

/**
 * A single message in the prompt
 */
export interface DiagnosticMessage {
  /** Message role */
  role: 'system' | 'user' | 'assistant';
  /** Full message content - NO truncation */
  content: string;
}

/**
 * Stage 5: LLM configuration used for generation
 */
export interface DiagnosticLlmConfig {
  /** Model identifier (e.g., "openrouter/anthropic/claude-3.5-sonnet") */
  model: string;
  /** Provider name */
  provider: string;
  /** Sampling temperature */
  temperature?: number;
  /** Top-p sampling */
  topP?: number;
  /** Top-k sampling */
  topK?: number;
  /** Maximum tokens to generate */
  maxTokens?: number;
  /** Frequency penalty */
  frequencyPenalty?: number;
  /** Presence penalty */
  presencePenalty?: number;
  /** Repetition penalty */
  repetitionPenalty?: number;
  /** All parameters for completeness */
  allParams: Record<string, unknown>;
}

/**
 * Stage 6: Raw LLM response (NEVER truncate!)
 */
export interface DiagnosticLlmResponse {
  /** Complete response before any processing */
  rawContent: string;
  /** Finish reason from the API */
  finishReason: string;
  /** Tokens in the prompt */
  promptTokens: number;
  /** Tokens in the completion */
  completionTokens: number;
  /**
   * Prompt tokens served from the provider's prefix cache
   * (`usage.prompt_tokens_details.cached_tokens`). Undefined = provider
   * reported no cache activity; 0 = provider reported no cache read.
   */
  cachedPromptTokens?: number;
  /**
   * Input tokens spent WRITING to the provider's prefix cache on this call
   * (`usage.prompt_tokens_details.cache_write_tokens`, via LangChain's
   * `usage_metadata.input_token_details.cache_creation`). Undefined = the
   * provider reported no cache write on this call.
   */
  cachedWriteTokens?: number;
  /** OpenRouter's `usage.cache_discount` billing adjustment (negative = savings) */
  cacheDiscount?: number;
  /**
   * The model the request ASKED for. For a router alias such as
   * `openrouter/auto` this is the alias itself, not whatever served the call —
   * see `routedModel` for that.
   */
  modelUsed: string;
  /**
   * The model the provider reported having served, from the raw payload's
   * top-level `model` field — populated on essentially every response, not
   * only routed ones. It differs from `modelUsed` both when a router alias
   * genuinely resolved and when the provider echoes a cosmetically
   * different spelling of the same directly-requested model, so mere
   * inequality is not by itself evidence of routing. Undefined when the
   * response carried no such field.
   */
  routedModel?: string;
  /** Debug info for reasoning extraction troubleshooting */
  reasoningDebug?: {
    /** Keys present in additional_kwargs from LangChain response */
    additionalKwargsKeys: string[];
    /** Whether reasoning field exists in additional_kwargs */
    hasReasoningInKwargs: boolean;
    /** Length of reasoning string (if present) */
    reasoningKwargsLength: number;
    /** Keys present in response_metadata */
    responseMetadataKeys: string[];
    /** Whether reasoning_details array exists in response_metadata */
    hasReasoningDetails: boolean;
    /** Whether <reasoning> tags were found in raw content. Always false post-PR-#895 (reasoning extraction moved from transport-layer tag injection to consumer-layer kwargs population) — kept for backward compatibility with old logs. */
    hasReasoningTagsInContent: boolean;
    /** First ~200 chars of raw content for quick visual inspection */
    rawContentPreview: string;
    /** Actual upstream OpenRouter provider that handled the request (e.g. "Parasail", "Chutes", "DekaLLM"). Distinct from LangChain's hardcoded `response_metadata.model_provider = "openai"`. Populated by extractAndPopulateOpenRouterReasoning post-PR-#895. */
    upstreamProvider?: string;
    /** Keys present on raw API response `choices[0].message`. Distinguishes "model returned structured reasoning" (includes `reasoning`/`reasoning_details`) from "model embedded planning into content directly" (just `role`/`content`). Populated post-PR-#895. */
    apiMessageKeys?: string[];
    /** Length of `message.reasoning` from the raw OpenRouter response, captured BEFORE the consumer-layer extractor runs. Compared with reasoningKwargsLength to detect leak class: zero = model emitted no structured reasoning; mismatch = pipeline lost data. Populated post-PR-#895. */
    apiReasoningLength?: number;
  };
}

/**
 * One step in the post-processing pipeline (deduplication, thinking extraction,
 * artifact stripping, etc.). Captured per-step so the /inspect Pipeline Health
 * view can render an explicit checklist instead of inferring step state from
 * scattered flags.
 *
 * Status semantics:
 * - `success` — step ran AND produced a result (e.g. extracted thinking content,
 *   stripped artifacts, detected duplicates)
 * - `skipped` — step ran but produced no result (e.g. no thinking tags found,
 *   no duplicate to remove, no artifacts present)
 * - `error` — step threw or otherwise failed; `reason` should explain
 */
export interface PipelineStep {
  /** Step identifier, e.g. "thinking_extraction", "artifact_strip", "duplicate_detection" */
  name: string;
  /** Outcome of the step */
  status: 'success' | 'skipped' | 'error';
  /** Optional human-readable detail (failure cause, what was extracted, etc.) */
  reason?: string;
  /** Optional per-step duration when measured */
  durationMs?: number;
}

/**
 * Stage 7: Post-processing applied to the response
 */
export interface DiagnosticPostProcessing {
  /** List of transforms applied (legacy — `pipelineSteps` provides richer detail) */
  transformsApplied: string[];
  /** Whether duplicate content was detected and removed */
  duplicateDetected: boolean;
  /** Whether thinking blocks were extracted */
  thinkingExtracted: boolean;
  /** Content of thinking blocks (if extracted) */
  thinkingContent: string | null;
  /** What artifacts were stripped */
  artifactsStripped: string[];
  /** Final content sent to Discord */
  finalContent: string;
  /**
   * Per-step pipeline outcomes (success / skipped / error). Used by the
   * /inspect Pipeline Health view as an explicit checklist. Optional for
   * backward compatibility with logs written before PR #899.
   */
  pipelineSteps?: PipelineStep[];
}

/**
 * Timing breakdown for performance analysis
 */
export interface DiagnosticTiming {
  /** Total end-to-end duration in milliseconds */
  totalDurationMs: number;
  /** Time spent on memory retrieval */
  memoryRetrievalMs?: number;
  /** Time spent on LLM invocation */
  llmInvocationMs?: number;
}
