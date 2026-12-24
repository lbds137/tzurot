/**
 * Model Factory Types
 *
 * Shared type definitions for the model factory module.
 * Extracted to break the circular dependency between ModelFactory and CacheKeyBuilder.
 */

import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { AIProvider } from '@tzurot/common-types/constants/ai';
import type { ConvertedLlmParams } from '@tzurot/common-types/schemas/llmAdvancedParams';

/**
 * Model configuration for creating chat models.
 * Extends ConvertedLlmParams to include ALL parameters from advancedParameters JSONB.
 */
export interface ModelConfig extends ConvertedLlmParams {
  modelName?: string;
  /**
   * Key for the endpoint: a user-provided key (BYOK) or an operator system key
   * a caller resolved. Absent or empty, OpenRouter models fall back to the
   * env-level system key only when the model is free (`isFreeModel`) or the
   * caller set `botPays`; a paid OpenRouter model with no key throws. Which
   * key this is, when present, is the caller's `keyProvenance`, not something
   * this field says.
   */
  apiKey?: string;
  /**
   * The caller states that the bot's own OpenRouter key may pay for this paid
   * model. Only read when `apiKey` is missing or empty. Never set it for a call
   * made on a user's behalf. Out of scope: an explicit system key passed WITH a
   * paid model is not caught here, because the factory cannot tell whose key it
   * is; the caller that resolves that key owns that decision.
   */
  botPays?: true;
  /**
   * When `true`, the OpenRouter request carries no `provider` routing block
   * (the user's per-key opt-out). Set only through `providerRoutingFields`
   * (user key + OpenRouter attempts); absent keeps the pinned routing. Part of
   * the model cache key only when `true`.
   */
  skipProviderRouting?: boolean;
  /**
   * Per-request provider override. When set, ModelFactory uses this provider
   * instead of the env-level `config.AI_PROVIDER` default. Required to route
   * a single request to a non-default provider (e.g. z.ai-coding) based on
   * the resolved LlmConfig's provider field.
   */
  provider?: AIProvider;
  /**
   * Appended to the X-Title OpenRouter attribution header so background
   * workloads (e.g. fact extraction) show as a distinct app in the dashboard
   * instead of blending into chat-completion traffic. OpenRouter-only; other
   * providers ignore it.
   */
  appTitleSuffix?: string;
  /**
   * Whether the model supports reasoning parameters.
   * Resolved async by caller via checkModelReasoningSupport().
   * When false, reasoning params are silently skipped with a log warning.
   * When undefined, reasoning params are passed through (backward compatible).
   */
  supportsReasoning?: boolean;
  /**
   * Conversation-only opt-in for OpenRouter prompt caching via explicit breakpoints (the
   * 1h tier bills cache writes at 2x input). Set by the conversation-turn
   * path (modelInvocation.ts) where turns are multi-call and a cache pays
   * for itself; one-shot callers (vision description, system-model calls)
   * leave it unset so unique prompts pay no write premium. ModelFactory
   * additionally gates the injection on the anthropic-family model id.
   */
  promptCaching?: boolean;
  /**
   * Conversation-scoped stickiness id forwarded as OpenRouter's `session_id`
   * request-root field when the prompt-caching gate fires. OpenRouter pins a
   * conversation to one provider endpoint by hashing the first system and
   * first non-system message; on this pipeline the cross-channel message and
   * serialized history churn between turns, so the hash lands on a different
   * endpoint and the cache never reads. Supplying an explicit stable id
   * replaces the hash. Consumed only on the OpenRouter path (other providers
   * never build extraParams from it). Set by modelInvocation.ts to the
   * contentDigest of the context's channel id. The digest avoids shipping the
   * raw Discord snowflake; it is pseudonymization, not a secrecy boundary (the
   * same channel always hashes the same). In Discord a thread's messages
   * carry the thread id as the channel id, so this is conversation-scoped in
   * both shapes.
   */
  sessionId?: string;
}

/**
 * Result of creating a chat model
 */
export interface ChatModelResult {
  model: BaseChatModel;
  /**
   * On the ZaiCoding branch this is the ORIGINAL (possibly `z-ai/`-prefixed)
   * id passed into `createChatModel`, NOT necessarily the id sent on the
   * wire — `buildZaiCodingModel` strips the prefix for the client but
   * returns the original here.
   */
  modelName: string;
  /**
   * Mirrors whether the builder set ChatOpenAI's `__includeRawResponse` for
   * this model. Lets the reasoning extractor tell whether a missing
   * `__raw_response` on the completed response is a real regression (the
   * builder expected one) or an expected shape (the builder never asked for
   * one, e.g. z.ai-direct).
   */
  expectsRawResponse: boolean;
}
