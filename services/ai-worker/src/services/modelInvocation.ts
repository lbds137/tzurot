/**
 * Model Invocation
 *
 * The model-invoke-and-clean step of the RAG pipeline, extracted out of
 * `ConversationalRAGService` purely for size — that file counts at the
 * `max-lines` ceiling, and this step has no other reason to live separately
 * from its caller.
 */

import { type BaseMessage } from '@langchain/core/messages';
import { TEXT_LIMITS } from '@tzurot/common-types/constants/discord';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { payerIdOf } from '@tzurot/common-types/utils/payerId';
import { contentDigest, contentPreview } from '@tzurot/common-types/utils/logContentPreview';
import { contentToText } from '../utils/baseMessageContent.js';
import { readRoutedModel } from './multimodal/readRoutedModel.js';
import { type LLMInvoker } from './LLMInvoker.js';
import {
  handleOpenRouter402AffordableRetry,
  type AffordableBudgetInvokeParams,
  type BaseInvokeOptions,
} from './openRouterAffordableRetry.js';
import { type PromptBuilder } from './PromptBuilder.js';
import { type ResponsePostProcessor } from './ResponsePostProcessor.js';
import { type ConversationInputProcessor } from './ConversationInputProcessor.js';
import {
  buildInvocationMessages,
  buildModelSamplingConfig,
  countMediaAttachments,
} from './RAGUtils.js';
import { checkModelReasoningSupport } from '../redis.js';
import { authCacheKeyId } from './effectiveTier.js';
import { promptCacheGateFires } from './modelFactory/promptCacheGate.js';
import { providerRoutingFields } from './modelFactory/providerRoutingOptOut.js';
import { resolveModelName, resolveProvider } from './modelFactory/modelResolution.js';
import { interveningShippedText, logGeneratedResponse } from './cacheObservability.js';
import { exclamationsPer1kChars } from './registerMetrics.js';
import {
  parseResponseMetadata,
  recordPreInvocationDiagnostics,
  recordLlmResponseDiagnostic,
  recordPostProcessingDiagnostics,
} from './diagnostics/DiagnosticRecorders.js';
import type { DiagnosticCollector } from './DiagnosticCollector.js';
import type { ModelInvocationOptions, ModelInvocationResult } from './ConversationalRAGTypes.js';
import type { ModelConfig } from './modelFactory/types.js';

// The log NAME stays 'ConversationalRAGService' although the module moved:
// `logGeneratedResponse`'s contract is to emit through the CALLER's logger so
// the 'Generated response' line keeps its service name in production log
// queries (see its doc-comment in cacheObservability.ts), and every other
// line here carried that name before the extraction too.
const logger = createLogger('ConversationalRAGService');

/**
 * Dependencies `invokeModelAndClean` needs from its owning service. Passed as
 * one object rather than four parameters, and taken as an argument rather than
 * read off `this`, so the invocation half is testable without constructing the
 * whole RAG service.
 */
export interface ModelInvocationDeps {
  promptBuilder: PromptBuilder;
  llmInvoker: LLMInvoker;
  responsePostProcessor: ResponsePostProcessor;
  inputProcessor: ConversationInputProcessor;
}

/**
 * The session_id wire value for a turn: contentDigest of the channel id, or
 * undefined when the turn carries no channel id (no session_id is injected —
 * the same wire shape as before hashing). A helper so the caller's branch
 * count is unchanged.
 */
function wireSessionId(channelId: string | undefined): string | undefined {
  return channelId !== undefined ? contentDigest(channelId) : undefined;
}

/**
 * Invoke `llmInvoker.invokeWithRetry` with a single OpenRouter 402
 * affordable-budget retry when the remaining balance can fund a capped reply.
 */
async function invokeWithAffordableBudgetRetry(
  params: AffordableBudgetInvokeParams
): Promise<BaseMessage> {
  const baseInvokeOptions: BaseInvokeOptions = {
    messages: params.messages,
    modelName: params.modelName,
    cacheKeyId: params.cacheKeyId,
    provider: params.provider,
    imageCount: params.imageCount,
    audioCount: params.audioCount,
    maxAttempts: params.maxAttempts,
    llmDeadline: params.llmDeadline,
  };

  try {
    return await params.llmInvoker.invokeWithRetry({
      ...baseInvokeOptions,
      model: params.model,
      expectsRawResponse: params.expectsRawResponse,
    });
  } catch (err) {
    return handleOpenRouter402AffordableRetry(params, baseInvokeOptions, err);
  }
}

/** Invoke the model and clean up the response */
// eslint-disable-next-line max-lines-per-function -- Core orchestration method with diagnostic logging
export async function invokeModelAndClean(
  deps: ModelInvocationDeps,
  opts: ModelInvocationOptions
): Promise<ModelInvocationResult> {
  const {
    personality,
    systemPrompt,
    systemPromptSections,
    serializedHistory,
    currentMessage,
    historyMessages,
    crossChannelMessage,
    userMessage,
    realMessagesEnabled,
    context,
    userApiKey,
    retryConfig,
    maxLlmAttempts,
    llmDeadline,
    diagnosticCollector: diagnosticCollectorRef,
  } = opts;
  // Cast from opaque DiagnosticCollectorRef to concrete type (safe — callers always pass DiagnosticCollector)
  const diagnosticCollector = diagnosticCollectorRef as DiagnosticCollector | undefined;

  // See `buildInvocationMessages`'s doc-comment for the byte-parity
  // contract this assembly must hold across both flag states.
  const messages: BaseMessage[] = buildInvocationMessages(
    systemPrompt,
    crossChannelMessage,
    historyMessages,
    currentMessage
  );

  // Check reasoning capability (async, cached with 5-min TTL). Always looked
  // up: the answer decides the default max_tokens cap when no level is set
  // (an always-reasoning model the name regex misses must not get the
  // non-reasoning cap), and ModelFactory's supportsReasoning gate must also
  // suppress an explicit `off`. The reasoning-param gates downstream key on
  // `thinking !== undefined`, so an unset level still sends no reasoning params.
  const supportsReasoning = await checkModelReasoningSupport(personality.model);

  // Get model with all LLM sampling parameters (retry config overrides for duplicate detection).
  // This is the only caller that opts into OpenRouter prompt caching: conversation
  // turns are multi-call against a shared, growing prompt, so the 1h-tier cache
  // write pays for itself. One-shot paths (vision description, system-model calls)
  // build their configs elsewhere and never set the flag, so they pay no write
  // premium — ModelFactory injects `cache_control` only when
  // `promptCacheGateFires` holds (OpenRouter, the flag, an anthropic-family id). The spread
  // keeps this config a distinct object from anything a one-shot caller could build.
  const samplingConfig = buildModelSamplingConfig({
    personality,
    userApiKey,
    retryConfig,
    supportsReasoning,
  });
  const modelCallConfig = {
    ...samplingConfig,
    // The opt-out is decided per attempt from the BUILT provider (a fallback
    // hop can change it) and this attempt's key provenance.
    ...providerRoutingFields({
      providerRoutingOptOut: opts.providerRoutingOptOut,
      keyProvenance: opts.keyProvenance,
      provider: samplingConfig.provider,
    }),
    promptCaching: true,
    // Conversation-scoped stickiness id for OpenRouter prompt caching
    // (request-root `session_id` when the ModelFactory caching gate fires).
    // The channel id is the stable per-conversation id already in hand: in
    // Discord a thread's messages carry the thread id AS the channel id, so
    // this scopes per-thread where threads exist and per-channel otherwise.
    // Shipped HASHED (see wireSessionId): the digest avoids shipping the raw
    // Discord id; it is pseudonymization, not a secrecy boundary (the same
    // channel always hashes the same). Stable per channel, it keeps endpoint
    // grouping stable across deploys. The session id is per CHANNEL, so it
    // spans personalities and users in that channel on purpose: affinity only
    // picks the provider endpoint, and prefixes stay separate per system
    // prompt. The digest never feeds sampling or prompts (see
    // ConversationContext.requestId's doc for the sibling rule).
    sessionId: wireSessionId(context.channelId),
  } satisfies ModelConfig;
  const { model, modelName, expectsRawResponse } = deps.llmInvoker.getModel(modelCallConfig);

  // Calculate attachment counts for timeout
  const { imageCount, audioCount } = countMediaAttachments(context.attachments);

  // Record assembled prompt (with section map) + LLM config for diagnostics
  if (diagnosticCollector) {
    recordPreInvocationDiagnostics({
      collector: diagnosticCollector,
      messages,
      systemPromptSections,
      countTokens: text => deps.promptBuilder.countTokens(text),
      modelName,
      personality,
      effectiveTemperature: retryConfig?.temperatureOverride ?? personality.temperature,
      effectiveFrequencyPenalty:
        retryConfig?.frequencyPenaltyOverride ?? personality.frequencyPenalty,
    });
  }

  // cacheKeyId scopes doom caches by BILLING identity: guest/system-key
  // routes (including quota retargets, which pass the system key as a
  // string with keyProvenance='system') must scope as 'system', or the user's
  // own cached 402 vetoes the fallback that was chosen to dodge it.
  const cacheKeyId = authCacheKeyId(
    { keyProvenance: opts.keyProvenance },
    opts.userApiKey,
    payerIdOf(opts.context)
  );
  const resolvedProvider = resolveProvider(modelCallConfig.provider);
  const response = await invokeWithAffordableBudgetRetry({
    llmInvoker: deps.llmInvoker,
    modelCallConfig,
    model,
    modelName,
    expectsRawResponse,
    messages,
    cacheKeyId,
    // The routed provider — gates the OpenRouter-scoped invalid-key doom
    // mark in LLMInvoker (a non-OpenRouter 401 must not demote the user's
    // OpenRouter key) and the OpenRouter 402 affordable-budget retry.
    provider: resolvedProvider,
    keyProvenance: opts.keyProvenance,
    imageCount,
    audioCount,
    maxAttempts: maxLlmAttempts,
    llmDeadline,
  });

  // Non-text parts (thinking blocks, images) are intentionally excluded —
  // thinking content arrives via reasoning_details and is handled by
  // parseResponseMetadata/thinkingExtraction, not the content array.
  const rawContent = contentToText(response.content);

  // Extract token usage, finish reason, and reasoning details
  const metadata = parseResponseMetadata(response);
  const { usageMetadata, additionalKwargs, responseMetadata } = metadata;
  // Read once and reused below (the log line and the returned result) rather
  // than repeating the optional chain, which would otherwise count as two
  // separate branch points for the `complexity` lint rule.
  const completionTokens = usageMetadata?.output_tokens;
  // Same branch-point economy for the cache counters: ONE optional chain
  // serves both the read and write counts, where two inline chains would cost
  // four branch points and tip the function over the complexity ceiling.
  const inputTokenDetails: { cache_read?: number; cache_creation?: number } =
    usageMetadata?.input_token_details ?? {};

  // Read off the raw response rather than the parsed metadata: parseResponseMetadata
  // returns a narrowly-typed ParsedResponseMetadata that does not declare model_name.
  const routedModel = readRoutedModel(response.response_metadata);

  // Record LLM response for diagnostics
  if (diagnosticCollector) {
    recordLlmResponseDiagnostic({
      collector: diagnosticCollector,
      rawContent,
      modelName,
      metadata,
      routedModel,
    });
  }

  // Process response: deduplicate, extract reasoning, strip artifacts, replace placeholders
  const processed = deps.responsePostProcessor.processResponse(
    rawContent,
    additionalKwargs,
    responseMetadata,
    {
      personalityName: personality.name,
      userName: deps.inputProcessor.resolveUserName(context),
      discordUsername: context.discordUsername,
      // Gate: only check for leaked CoT when reasoning was configured.
      // Uses !== false (not === true) as a defensive guard — supportsReasoning
      // is always boolean in practice, but this prevents future undefined values
      // from accidentally suppressing glitch detection.
      //
      // Deliberately keys on the level being SET, not on it being enabled: a
      // config asking for `off` is exactly where an unrequested trace is most
      // likely to leak into content (providers that think regardless of the
      // request), so narrowing this to `!== 'off'` would disable leak
      // detection precisely where it earns its keep.
      reasoningEnabled: personality.thinking !== undefined && supportsReasoning !== false,
      // Included in the per-model reasoning-did-not-engage warn so log
      // searches can correlate extraction misses with specific upstream
      // model releases.
      modelName,
      // Threaded so the post-processor can strip leading verbatim echoes of
      // the user's message from the response (some LLMs learned this pattern).
      userMessage,
      realMessagesEnabled,
      telemetry: { channelId: context.channelId, requestId: context.requestId },
    }
  );

  const { cleanedContent, thinkingContent, wasDeduplicated, onlyThinkingProduced } = processed;

  // Record post-processing for diagnostics
  if (diagnosticCollector) {
    recordPostProcessingDiagnostics({
      collector: diagnosticCollector,
      rawContent,
      thinkingContent,
      cleanedContent,
    });
  }

  logger.debug(
    {
      rawContentPreview: contentPreview(rawContent, TEXT_LIMITS.LOG_PERSONA_PREVIEW),
      rawContentLength: rawContent.length,
      cleanedContentPreview: contentPreview(cleanedContent, TEXT_LIMITS.LOG_PERSONA_PREVIEW),
      cleanedContentLength: cleanedContent.length,
      wasDeduplicated,
      hadThinkingBlocks: thinkingContent !== null,
      thinkingContentLength: thinkingContent?.length ?? 0,
    },
    `Content cleanup check for ${personality.name}`
  );

  // Carries the token counts plus the prefix-cache diagnostics: the turn gap
  // the provider TTL races against, and three hashes that localize a prefix
  // change (stable core vs. inside history vs. the whole prompt).
  logGeneratedResponse(logger, {
    charCount: cleanedContent.length,
    personalityName: personality.name,
    modelName,
    exclamationsPer1kChars: exclamationsPer1kChars(cleanedContent),
    completionTokens,
    // Same inputs the factory gates on (the personality's requested model and
    // provider, not getModel's wire id). buildModelSamplingConfig always sets
    // `provider` (validateAIProvider never returns undefined), so resolveProvider's
    // env fallback is for the optional type only. That holds as of validateAIProvider's
    // current fallback to OpenRouter (utils/providerValidation.ts); no test here pins it.
    promptCacheGate: promptCacheGateFires({
      provider: resolveProvider(modelCallConfig.provider),
      promptCaching: modelCallConfig.promptCaching,
      modelName: resolveModelName(modelCallConfig.modelName),
    }),
    systemPromptText: contentToText(systemPrompt.content),
    systemPromptSections,
    serializedHistory,
    currentMessageText: contentToText(currentMessage.content),
    ...interveningShippedText(messages),
    shippedHistoryCount: historyMessages?.length ?? 0,
    history: context.rawConversationHistory,
    triggerMessageId: context.triggerMessageId,
    cacheReadTokens: inputTokenDetails.cache_read,
    cacheWriteTokens: inputTokenDetails.cache_creation,
    inputTokens: usageMetadata?.input_tokens,
  });

  return {
    cleanedContent,
    modelName,
    routedModel,
    tokensIn: usageMetadata?.input_tokens,
    tokensOut: completionTokens,
    cacheReadTokens: inputTokenDetails.cache_read,
    cacheWriteTokens: inputTokenDetails.cache_creation,
    thinkingContent: thinkingContent ?? undefined,
    onlyThinkingProduced,
  };
}
