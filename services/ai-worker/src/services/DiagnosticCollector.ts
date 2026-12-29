/**
 * DiagnosticCollector - Flight Recorder for LLM Requests
 *
 * A stateful class that accumulates diagnostic data as the request flows through
 * the AI generation pipeline. Each pipeline stage calls a recording method to
 * capture its contribution to the final prompt/response.
 *
 * Usage:
 *   const collector = new DiagnosticCollector(requestId, personality);
 *   collector.recordInputProcessing(...);
 *   collector.recordMemoryRetrieval(...);
 *   // ... more stages ...
 *   const payload = collector.finalize();
 *
 * The resulting payload can be stored in llm_diagnostic_logs for later debugging.
 */

import type { BaseMessage } from '@langchain/core/messages';
import type { ApiErrorCategory } from '@tzurot/common-types/constants/error';
import { FINISH_REASONS } from '@tzurot/common-types/constants/finishReasons';
import { AttachmentType } from '@tzurot/common-types/constants/media';
import { type TtsProviderId } from '@tzurot/common-types/services/tts/TtsProvider';
import {
  type DiagnosticPayload,
  type DiagnosticMeta,
  type DiagnosticInputProcessing,
  type DiagnosticMemoryRetrieval,
  type DiagnosticMemoryEntry,
  type DiagnosticTokenBudget,
  type DiagnosticAssembledPrompt,
  type DiagnosticPromptSection,
  type DiagnosticLlmConfig,
  type DiagnosticLlmResponse,
  type DiagnosticPostProcessing,
  type DiagnosticTiming,
  type DiagnosticError,
} from '@tzurot/common-types/types/diagnostic';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { sanitizeLogMessage, sanitizeObject } from '@tzurot/common-types/utils/logSanitizer';
import { convertMessageToDiagnostic } from './diagnostics/messageConversion.js';
import type { MemoryDocument } from './ConversationalRAGTypes.js';
import type {
  DiagnosticCollectorOptions,
  InputProcessingData,
  MemoryRetrievalData,
  TokenBudgetData,
  LlmConfigData,
  LlmResponseData,
  PostProcessingData,
} from './diagnostics/DiagnosticTypes.js';
import {
  getDefaultInputProcessing,
  getDefaultMemoryRetrieval,
  getDefaultTokenBudget,
  getDefaultAssembledPrompt,
  getDefaultLlmConfig,
  getDefaultLlmResponse,
  getDefaultPostProcessing,
} from './diagnostics/DiagnosticDefaults.js';

// Re-export types for backward compatibility
export type { DiagnosticCollectorOptions } from './diagnostics/DiagnosticTypes.js';

const logger = createLogger('DiagnosticCollector');

/** Maximum characters for memory preview (first N + last N) */
const MEMORY_PREVIEW_LENGTH = 100;

/**
 * Accumulates diagnostic data throughout the LLM request pipeline.
 *
 * This class is designed to be passed through the pipeline stages, with each
 * stage calling the appropriate recording method. The finalize() method
 * assembles all recorded data into a DiagnosticPayload for storage.
 */
export class DiagnosticCollector {
  private readonly startTime: number;
  private readonly meta: DiagnosticMeta;

  // Accumulated data from each stage
  private inputProcessing: DiagnosticInputProcessing | null = null;
  private memoryRetrieval: DiagnosticMemoryRetrieval | null = null;
  private tokenBudget: DiagnosticTokenBudget | null = null;
  private assembledPrompt: DiagnosticAssembledPrompt | null = null;
  private llmConfig: DiagnosticLlmConfig | null = null;
  private llmResponse: DiagnosticLlmResponse | null = null;
  private postProcessing: DiagnosticPostProcessing | null = null;
  private errorData: DiagnosticError | null = null;

  // Timing markers
  private memoryRetrievalStartMs: number | null = null;
  private memoryRetrievalEndMs: number | null = null;
  private llmInvocationStartMs: number | null = null;
  private llmInvocationEndMs: number | null = null;

  constructor(options: DiagnosticCollectorOptions) {
    this.startTime = Date.now();
    this.meta = {
      requestId: options.requestId,
      triggerMessageId: options.triggerMessageId,
      personalityId: options.personalityId,
      personalityName: options.personalityName,
      // Recorded explicitly as null when owner lookup was unavailable
      personalityOwnerDiscordId: options.personalityOwnerDiscordId ?? null,
      userId: options.userId,
      guildId: options.guildId,
      channelId: options.channelId,
      timestamp: new Date().toISOString(),
      // Recorded at creation so a failed turn's entry carries the mode too.
      turnMode: options.turnMode,
    };
  }

  /**
   * Record Stage 1: Input processing results
   */
  recordInputProcessing(data: InputProcessingData): void {
    const audioAttachment = data.processedAttachments.find(
      att => att.type === AttachmentType.Audio
    );
    this.inputProcessing = {
      rawUserMessage: data.rawUserMessage,
      attachmentDescriptions: data.processedAttachments.map(att => ({
        description: att.description ?? `[${att.type}]`,
        attribution: att.attribution ?? null,
      })),
      voiceTranscript: audioAttachment?.description ?? null,
      referencedMessageIds: data.referencedMessages?.map(m => m.discordMessageId) ?? [],
      referencedMessagesContent: data.referencedMessages?.map(m => m.content) ?? [],
      searchQuery: data.searchQuery,
    };
  }

  /**
   * Mark the start of memory retrieval for timing
   */
  markMemoryRetrievalStart(): void {
    this.memoryRetrievalStartMs = Date.now();
  }

  /**
   * Record Stage 2: Memory retrieval results
   */
  recordMemoryRetrieval(data: MemoryRetrievalData): void {
    this.memoryRetrievalEndMs = Date.now();

    // Build a set of selected memory IDs for quick lookup
    const selectedIds = new Set(data.selectedMemories.map(m => m.metadata?.id).filter(Boolean));

    this.memoryRetrieval = {
      memoriesFound: data.retrievedMemories.map(mem => this.buildMemoryEntry(mem, selectedIds)),
      freshModeEnabled: data.freshModeEnabled,
    };
  }

  /**
   * Build a diagnostic memory entry with preview
   */
  private buildMemoryEntry(
    memory: MemoryDocument,
    selectedIds: Set<string | undefined>
  ): DiagnosticMemoryEntry {
    const content = memory.pageContent;
    const preview = this.buildPreview(content);
    // Superseded episodes carry the pre-penalty score on their stamped metadata;
    // surfacing both keeps later penalty/threshold re-calibration from reading
    // demoted scores as raw similarities. Absent on clean entries.
    const supersession = memory.metadata?.supersession;

    return {
      id: memory.metadata?.id ?? 'unknown',
      score: memory.metadata?.score ?? 0,
      preview,
      includedInPrompt: selectedIds.has(memory.metadata?.id),
      ...(supersession?.originalScore !== undefined
        ? { originalScore: supersession.originalScore }
        : {}),
      ...(supersession?.superseded === true ? { superseded: true } : {}),
    };
  }

  /**
   * Build a preview string: first N + " ... " + last N characters
   */
  private buildPreview(content: string): string {
    if (content.length <= MEMORY_PREVIEW_LENGTH * 2) {
      return content;
    }
    const first = content.substring(0, MEMORY_PREVIEW_LENGTH);
    const last = content.substring(content.length - MEMORY_PREVIEW_LENGTH);
    return `${first} ... ${last}`;
  }

  /**
   * Record Stage 3: Token budget allocation.
   *
   * Replaces `this.tokenBudget` wholesale — must be called BEFORE
   * `recordTtsDispatch` or the TTS attribution fields it appends will be
   * silently overwritten. Pipeline order (LLM-stage budget → TTSStep)
   * already enforces this, but the ordering matters if a future caller
   * inverts it.
   */
  recordTokenBudget(data: TokenBudgetData): void {
    this.tokenBudget = {
      contextWindowSize: data.contextWindowSize,
      systemPromptTokens: data.systemPromptTokens,
      ...(data.currentMessageTokens !== undefined && {
        currentMessageTokens: data.currentMessageTokens,
      }),
      memoryTokensUsed: data.memoryTokensUsed,
      historyTokensUsed: data.historyTokensUsed,
      memoriesDropped: data.memoriesDropped,
      historyMessagesDropped: data.historyMessagesDropped,
      ...(data.factTokensUsed !== undefined && { factTokensUsed: data.factTokensUsed }),
      ...(data.factsIncluded !== undefined && { factsIncluded: data.factsIncluded }),
      ...(data.factsDropped !== undefined && { factsDropped: data.factsDropped }),
      ...(data.crossChannelMessagesIncluded !== undefined && {
        crossChannelMessagesIncluded: data.crossChannelMessagesIncluded,
      }),
    };
  }

  /**
   * Record Stage 3b: TTS dispatch result (post-pipeline-stage data).
   *
   * Called by TTSStep after the dispatcher returns. Mutates the existing
   * `tokenBudget` payload to add TTS-attribution fields. Must run AFTER
   * `recordTokenBudget` (TTSStep runs after the LLM/budget step in the
   * pipeline order) — if it runs before, the LLM-time recordTokenBudget
   * will overwrite the TTS fields back to undefined.
   *
   * No-op if `tokenBudget` hasn't been initialized yet (defensive guard
   * for unusual call orders / test fixtures).
   */
  recordTtsDispatch(data: { providerUsed: TtsProviderId; usedFallback: boolean }): void {
    if (this.tokenBudget === null) {
      logger.warn(
        { requestId: this.meta.requestId, providerUsed: data.providerUsed },
        'recordTtsDispatch called before recordTokenBudget — TTS attribution dropped'
      );
      return;
    }
    this.tokenBudget = {
      ...this.tokenBudget,
      ttsProviderUsed: data.providerUsed,
      ttsUsedFallback: data.usedFallback,
    };
  }

  /**
   * Record Stage 4: Assembled prompt (the exact messages sent to the LLM).
   * `systemPromptSections` maps each system-prompt section's tier/size/offset —
   * the prefix-diff tool reads it to name the section a divergence landed in.
   */
  recordAssembledPrompt(
    messages: BaseMessage[],
    tokenEstimate: number,
    systemPromptSections?: DiagnosticPromptSection[]
  ): void {
    this.assembledPrompt = {
      messages: messages.map(msg => convertMessageToDiagnostic(msg)),
      totalTokenEstimate: tokenEstimate,
      ...(systemPromptSections !== undefined ? { systemPromptSections } : {}),
    };
  }

  /**
   * Record Stage 5: LLM configuration
   */
  recordLlmConfig(data: LlmConfigData): void {
    this.llmConfig = {
      model: data.model,
      provider: data.provider,
      temperature: data.temperature,
      topP: data.topP,
      topK: data.topK,
      maxTokens: data.maxTokens,
      frequencyPenalty: data.frequencyPenalty,
      presencePenalty: data.presencePenalty,
      repetitionPenalty: data.repetitionPenalty,
      allParams: {
        // Core
        model: data.model,
        provider: data.provider,
        // Basic sampling
        temperature: data.temperature,
        topP: data.topP,
        topK: data.topK,
        maxTokens: data.maxTokens,
        frequencyPenalty: data.frequencyPenalty,
        presencePenalty: data.presencePenalty,
        repetitionPenalty: data.repetitionPenalty,
        // Advanced sampling
        minP: data.minP,
        topA: data.topA,
        seed: data.seed,
        // Output control
        logitBias: data.logitBias,
        responseFormat: data.responseFormat,
        // Thinking (canonical level)
        thinking: data.thinking,
        // OpenRouter-specific
        transforms: data.transforms,
        route: data.route,
        verbosity: data.verbosity,
      },
    };
  }

  /**
   * Reset LLM timing markers for a new retry iteration.
   * Prevents stale end timestamps from a prior attempt mixing with a new start,
   * which would produce negative llmInvocationMs values in diagnostics.
   */
  resetLlmTimingForRetry(): void {
    this.llmInvocationStartMs = null;
    this.llmInvocationEndMs = null;
  }

  /**
   * Mark the start of LLM invocation for timing
   */
  markLlmInvocationStart(): void {
    this.llmInvocationStartMs = Date.now();
  }

  /**
   * Record Stage 6: Raw LLM response
   */
  recordLlmResponse(data: LlmResponseData): void {
    this.llmInvocationEndMs = Date.now();

    this.llmResponse = {
      rawContent: data.rawContent,
      finishReason: data.finishReason,
      promptTokens: data.promptTokens,
      completionTokens: data.completionTokens,
      cachedPromptTokens: data.cachedPromptTokens,
      cachedWriteTokens: data.cachedWriteTokens,
      cacheDiscount: data.cacheDiscount,
      modelUsed: data.modelUsed,
      routedModel: data.routedModel,
      reasoningDebug: data.reasoningDebug,
    };
  }

  /**
   * Record partial LLM response data when invocation fails.
   * Called from error paths where recordLlmResponse() was never reached.
   * Ensures /admin debug shows something useful instead of "[not recorded]".
   */
  recordPartialLlmResponse(data: Partial<LlmResponseData>): void {
    // Only set if not already recorded (successful response takes priority)
    if (this.llmResponse !== null) {
      return;
    }

    this.llmInvocationEndMs = Date.now();
    this.llmResponse = {
      rawContent: data.rawContent ?? '[empty — LLM returned no content]',
      finishReason: data.finishReason ?? FINISH_REASONS.UNKNOWN,
      promptTokens: data.promptTokens ?? 0,
      completionTokens: data.completionTokens ?? 0,
      cachedPromptTokens: data.cachedPromptTokens,
      cachedWriteTokens: data.cachedWriteTokens,
      cacheDiscount: data.cacheDiscount,
      modelUsed: data.modelUsed ?? 'unknown',
      routedModel: data.routedModel,
      reasoningDebug: data.reasoningDebug,
    };
  }

  /**
   * Record an error that occurred during processing.
   * Call this before finalize() when the request fails.
   */
  recordError(data: {
    message: string;
    category: ApiErrorCategory;
    referenceId?: string;
    rawError?: Record<string, unknown>;
    failedAtStage: string;
  }): void {
    // Sanitize before stringify/truncation so secrets are stripped in both full and truncated previews.
    let sanitizedRawError =
      data.rawError === undefined
        ? undefined
        : (sanitizeObject(data.rawError) as Record<string, unknown>);
    if (sanitizedRawError !== undefined) {
      const MAX_ERROR_SIZE = 50000; // ~50KB
      const errorJson = JSON.stringify(sanitizedRawError);
      if (errorJson.length > MAX_ERROR_SIZE) {
        sanitizedRawError = {
          _truncated: true,
          _originalSize: errorJson.length,
          preview: errorJson.substring(0, MAX_ERROR_SIZE),
        };
      }
    }

    this.errorData = {
      message: sanitizeLogMessage(data.message),
      category: data.category,
      referenceId: data.referenceId,
      rawError: sanitizedRawError,
      failedAtStage: data.failedAtStage,
    };
  }

  /**
   * Record Stage 7: Post-processing transforms
   */
  recordPostProcessing(data: PostProcessingData): void {
    const transforms: string[] = [];
    const artifactsStripped: string[] = [];

    // Track what transforms were applied
    if (data.rawContent !== data.deduplicatedContent) {
      transforms.push('duplicate_removal');
    }
    if (data.thinkingContent !== null && data.thinkingContent.length > 0) {
      transforms.push('thinking_extraction');
    }
    if (data.deduplicatedContent !== data.strippedContent) {
      transforms.push('artifact_strip');
      // Could enumerate specific artifacts here if we tracked them
      artifactsStripped.push('response_artifacts');
    }
    if (data.strippedContent !== data.finalContent) {
      transforms.push('placeholder_replacement');
    }

    // Build per-step pipeline outcomes for the /inspect Pipeline Health view.
    // Each step is recorded as success | skipped so the renderer can show an
    // explicit checklist without cross-referencing flags.
    const pipelineSteps: NonNullable<DiagnosticPostProcessing['pipelineSteps']> = [
      data.rawContent !== data.deduplicatedContent
        ? {
            name: 'duplicate_removal',
            status: 'success',
            reason: `removed ${(data.rawContent.length - data.deduplicatedContent.length).toLocaleString()} chars`,
          }
        : { name: 'duplicate_removal', status: 'skipped', reason: 'no duplicate detected' },
      data.thinkingContent !== null && data.thinkingContent.length > 0
        ? {
            name: 'thinking_extraction',
            status: 'success',
            reason: `extracted ${data.thinkingContent.length.toLocaleString()} chars`,
          }
        : { name: 'thinking_extraction', status: 'skipped', reason: 'no reasoning content found' },
      data.deduplicatedContent !== data.strippedContent
        ? {
            name: 'artifact_strip',
            status: 'success',
            reason: `stripped ${(data.deduplicatedContent.length - data.strippedContent.length).toLocaleString()} chars`,
          }
        : { name: 'artifact_strip', status: 'skipped', reason: 'no artifacts present' },
      data.strippedContent !== data.finalContent
        ? {
            name: 'placeholder_replacement',
            status: 'success',
            reason: 'placeholder text replaced',
          }
        : {
            name: 'placeholder_replacement',
            status: 'skipped',
            reason: 'no placeholders to replace',
          },
    ];

    this.postProcessing = {
      transformsApplied: transforms,
      duplicateDetected: data.rawContent !== data.deduplicatedContent,
      thinkingExtracted: data.thinkingContent !== null,
      thinkingContent: data.thinkingContent,
      artifactsStripped,
      finalContent: data.finalContent,
      pipelineSteps,
    };
  }

  /**
   * Finalize and return the complete diagnostic payload.
   * Call this at the end of the pipeline to get the data for storage.
   */
  finalize(): DiagnosticPayload {
    const endTime = Date.now();
    const totalDurationMs = endTime - this.startTime;

    // Calculate sub-timings
    const timing: DiagnosticTiming = {
      totalDurationMs,
    };

    if (this.memoryRetrievalStartMs !== null && this.memoryRetrievalEndMs !== null) {
      timing.memoryRetrievalMs = this.memoryRetrievalEndMs - this.memoryRetrievalStartMs;
    }

    if (this.llmInvocationStartMs !== null && this.llmInvocationEndMs !== null) {
      timing.llmInvocationMs = this.llmInvocationEndMs - this.llmInvocationStartMs;
    }

    // Build the complete payload with defaults for missing stages
    const payload: DiagnosticPayload = {
      meta: this.meta,
      inputProcessing: this.inputProcessing ?? getDefaultInputProcessing(),
      memoryRetrieval: this.memoryRetrieval ?? getDefaultMemoryRetrieval(),
      tokenBudget: this.tokenBudget ?? getDefaultTokenBudget(),
      assembledPrompt: this.assembledPrompt ?? getDefaultAssembledPrompt(),
      llmConfig: this.llmConfig ?? getDefaultLlmConfig(),
      llmResponse: this.llmResponse ?? getDefaultLlmResponse(),
      postProcessing: this.postProcessing ?? getDefaultPostProcessing(),
      timing,
    };

    // Include error data if present (for failed requests)
    if (this.errorData !== null) {
      payload.error = this.errorData;
    }

    // Log completion for debugging
    logger.debug(
      {
        requestId: this.meta.requestId,
        totalDurationMs,
        hasError: this.errorData !== null,
        stages: {
          inputProcessing: this.inputProcessing !== null,
          memoryRetrieval: this.memoryRetrieval !== null,
          tokenBudget: this.tokenBudget !== null,
          assembledPrompt: this.assembledPrompt !== null,
          llmConfig: this.llmConfig !== null,
          llmResponse: this.llmResponse !== null,
          postProcessing: this.postProcessing !== null,
        },
      },
      'Finalized diagnostic payload'
    );

    return payload;
  }
}
