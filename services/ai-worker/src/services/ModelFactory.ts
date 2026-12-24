/**
 * Model Factory - Creates appropriate LangChain chat models based on environment configuration
 *
 * Supports:
 * - OpenRouter - via AI_PROVIDER=openrouter or OPENROUTER_API_KEY
 *
 * All chat/generation goes through OpenRouter which can route to any provider including OpenAI models.
 * Embeddings are local (Xenova/bge-small-en-v1.5). STT uses ElevenLabs (BYOK) or voice-engine.
 */

import { ChatOpenAI } from '@langchain/openai';
import { getConfig } from '@tzurot/common-types/config/config';
import {
  AIProvider,
  AI_DEFAULTS,
  AI_ENDPOINTS,
  isFreeModel,
  toZaiWireModelId,
} from '@tzurot/common-types/constants/ai';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { isReasoningModel } from '../utils/reasoningModelUtils.js';
import type { AdvancedParams, ThinkingLevel } from '@tzurot/common-types/schemas/llmAdvancedParams';
import {
  createOpenRouterFetch,
  OPENROUTER_PROMPT_CACHE_CONTROL,
  type OpenRouterExtraParams,
} from './modelFactory/OpenRouterFetch.js';
import { buildThinkingKwargs } from './modelFactory/thinkingTranslation.js';
import { resolveModelName, resolveProvider } from './modelFactory/modelResolution.js';
import { promptCacheGateFires } from './modelFactory/promptCacheGate.js';
import { createBodyTimingFetch } from './modelFactory/bodyTimingFetch.js';
import { resolveOpenRouterProviderRouting } from '@tzurot/common-types/utils/openrouterRoutingResolver';
import { summarizeExtraParamsForLog } from './modelFactory/providerRoutingSummary.js';

// Re-export extracted modules for backward compatibility
export { getModelCacheKey } from './modelFactory/CacheKeyBuilder.js';
export type { ModelConfig, ChatModelResult } from './modelFactory/types.js';

const logger = createLogger('ModelFactory');
const config = getConfig();

/**
 * Provider-tier ALLOWLIST of params z.ai-direct routing may send.
 *
 * Z.AI docs (docs.z.ai/api-reference/llm/chat-completion) list these as the
 * supported set; per the same docs `stop` accepts at most ONE entry (nothing
 * sends it today, but the cap belongs with the list that admits the param).
 * Verification is not uniform across entries: `thinking`/`reasoning_effort`
 * are live-probed, while the tail entries we never send (`tool_stream`,
 * `request_id`, `user_id`, `stop`, `do_sample`, `tools`, `tool_choice`) are
 * doc-read only — inert until something writes them, at which point the
 * disposition parity test forces a fresh look.
 * It is an allowlist rather than a denylist so a param added to
 * our schema later defaults to NOT being sent: z.ai does not reliably reject
 * what it does not understand. `frequency_penalty`/`presence_penalty` are
 * observed to 400 "Invalid API parameter" (code 1210), but an unknown
 * `reasoning` object was accepted and silently ignored — a param that is
 * dropped on the floor while the config claims it is active is the worse
 * failure, and only an allowlist prevents it by default.
 *
 * Routes through OpenRouter are NOT subject to this filter — OpenRouter's
 * normalization layer translates or drops params per the upstream provider's
 * actual support, so we don't pre-strip them at the SDK boundary.
 */
const ZAI_DIRECT_SUPPORTED_PARAMS: ReadonlySet<string> = new Set([
  'temperature',
  'top_p',
  'max_tokens',
  'stop',
  'response_format',
  'do_sample',
  'stream',
  'thinking',
  'reasoning_effort',
  'tools',
  'tool_choice',
  'tool_stream',
  'request_id',
  'user_id',
]);

/** Whether z.ai-direct routing may send `key` on the wire. */
export function isZaiSupportedParam(key: string): boolean {
  return ZAI_DIRECT_SUPPORTED_PARAMS.has(key);
}

/**
 * Every `AdvancedParamsSchema` key and what happens to it on the z.ai-direct
 * route. Keyed by SCHEMA key (the stored snake_case wire name), which is NOT
 * always the z.ai field name — the schema's `thinking` level is translated
 * into z.ai's own `thinking` object plus `reasoning_effort`, so the two
 * `thinking` spellings are different things.
 *
 * - `translated`: re-expressed in z.ai's protocol by `buildThinkingKwargs`.
 * - `sent`: forwarded as-is (must therefore be in the allowlist).
 * - `dropped`: never reaches z.ai (must therefore NOT be in the allowlist),
 *   whether stripped by the filter or, for the OpenRouter-only routing params,
 *   never built for this route at all.
 *
 * Totality is enforced twice: at compile time by the `keyof AdvancedParams`
 * key type (a new schema key fails `tsc` until declared here), and at runtime
 * by the `ModelFactory.test.ts` parity test, which also cross-checks each
 * disposition against the allowlist.
 */
export const ZAI_PARAM_DISPOSITIONS: Readonly<
  Record<keyof AdvancedParams, 'translated' | 'sent' | 'dropped'>
> = {
  // Sampling
  temperature: 'sent',
  top_p: 'sent',
  top_k: 'dropped',
  frequency_penalty: 'dropped',
  presence_penalty: 'dropped',
  repetition_penalty: 'dropped',
  min_p: 'dropped',
  top_a: 'dropped',
  seed: 'dropped',
  // Thinking
  thinking: 'translated',
  // Output control
  max_tokens: 'sent',
  logit_bias: 'dropped',
  response_format: 'sent',
  // OpenRouter-only routing/transform params: built into the custom fetch on
  // the OpenRouter route, never onto a z.ai request.
  transforms: 'dropped',
  route: 'dropped',
  verbosity: 'dropped',
};

/**
 * Apply the z.ai-direct param allowlist to first-class params and
 * modelKwargs, mutating modelKwargs in place. z.ai-direct gets the allowlist
 * because its chat-completion endpoint enforces one supported-params contract
 * for every GLM variant it serves, regardless of model name. Every other route
 * is a no-op here, since OpenRouter routes get no SDK-boundary param filter
 * (see the `ZAI_DIRECT_SUPPORTED_PARAMS` comment above for why).
 *
 * @returns The first-class params with any disallowed one set to undefined (frequencyPenalty, presencePenalty)
 */
function applyZaiDirectAllowlist(
  modelName: string,
  effectiveProvider: AIProvider,
  firstClassParams: { frequencyPenalty?: number; presencePenalty?: number },
  modelKwargs: Record<string, unknown>
): { frequencyPenalty?: number; presencePenalty?: number } {
  const allowed = effectiveProvider === AIProvider.ZaiCoding ? ZAI_DIRECT_SUPPORTED_PARAMS : null;
  if (allowed === null) {
    return firstClassParams;
  }

  const filtered: string[] = [];
  let { frequencyPenalty, presencePenalty } = firstClassParams;

  if (frequencyPenalty !== undefined && !allowed.has('frequency_penalty')) {
    frequencyPenalty = undefined;
    filtered.push('frequency_penalty');
  }
  if (presencePenalty !== undefined && !allowed.has('presence_penalty')) {
    presencePenalty = undefined;
    filtered.push('presence_penalty');
  }
  // Filter from modelKwargs (keys are already snake_case)
  for (const key of Object.keys(modelKwargs)) {
    if (!allowed.has(key)) {
      delete modelKwargs[key];
      filtered.push(key);
    }
  }
  if (filtered.length > 0) {
    logger.warn(
      { modelName, filteredParams: filtered },
      'Dropped params outside the z.ai direct allowlist'
    );
  }

  return { frequencyPenalty, presencePenalty };
}

import type { ModelConfig, ChatModelResult } from './modelFactory/types.js';

/** Add a value to kwargs if defined */
function addIfDefined<T>(kwargs: Record<string, unknown>, key: string, value: T | undefined): void {
  if (value !== undefined) {
    kwargs[key] = value;
  }
}

/** Add an object to kwargs if it has keys */
function addIfHasKeys(
  kwargs: Record<string, unknown>,
  key: string,
  value: Record<string, unknown> | undefined
): void {
  if (value !== undefined && Object.keys(value).length > 0) {
    kwargs[key] = value;
  }
}

/**
 * Build model kwargs for provider-specific parameters.
 * These are params that LangChain doesn't have first-class support for,
 * but OpenRouter/OpenAI accept via the API.
 *
 * `provider` selects the thinking-level translation — the same canonical level
 * goes on the wire differently per provider (see `buildThinkingKwargs`).
 */
function buildModelKwargs(modelConfig: ModelConfig, provider: AIProvider): Record<string, unknown> {
  const kwargs: Record<string, unknown> = {};

  // Sampling (advanced) - OpenRouter-specific
  addIfDefined(kwargs, 'top_k', modelConfig.topK);
  addIfDefined(kwargs, 'repetition_penalty', modelConfig.repetitionPenalty);
  addIfDefined(kwargs, 'min_p', modelConfig.minP);
  addIfDefined(kwargs, 'top_a', modelConfig.topA);
  addIfDefined(kwargs, 'seed', modelConfig.seed);

  // Output control
  addIfHasKeys(kwargs, 'logit_bias', modelConfig.logitBias);
  addIfDefined(kwargs, 'response_format', modelConfig.responseFormat);

  // Reasoning (CRITICAL for thinking models: o1/o3, Claude, Gemini, DeepSeek R1)
  // Gate: skip reasoning params if the model explicitly doesn't support them.
  // The gate covers EVERY provider — a model that can't reason must not receive
  // OpenRouter's `reasoning` or z.ai's `thinking` shape.
  if (modelConfig.thinking !== undefined && modelConfig.supportsReasoning === false) {
    logger.warn(
      { modelName: modelConfig.modelName, thinking: modelConfig.thinking },
      'Model does not support reasoning — skipping reasoning params'
    );
  } else {
    Object.assign(kwargs, buildThinkingKwargs(modelConfig.thinking, provider) ?? {});
  }

  return kwargs;
}

/**
 * Build OpenRouter-specific parameters that are injected via custom fetch.
 *
 * `modelName` is the RESOLVED id (the one `createChatModel` dispatches on and
 * sends on the wire), not the raw config value — an absent config id falls
 * back to the `fallbackTextModel` setting, and the routing must pin the id
 * that actually ships. Provider routing is set for every config EXCEPT one
 * carrying `skipProviderRouting` (the user's per-key opt-out): those omit the
 * `provider` block, and `extraParams` may then be empty (the fetch's
 * tuning-only path covers it).
 */
function buildOpenRouterExtraParams(
  modelConfig: ModelConfig,
  modelName: string
): OpenRouterExtraParams {
  const params: OpenRouterExtraParams = {};

  if (modelConfig.skipProviderRouting !== true) {
    params.provider = resolveOpenRouterProviderRouting(modelName);
  }

  if (modelConfig.transforms !== undefined && modelConfig.transforms.length > 0) {
    params.transforms = modelConfig.transforms;
  }
  if (modelConfig.route !== undefined) {
    params.route = modelConfig.route;
  }
  if (modelConfig.verbosity !== undefined) {
    params.verbosity = modelConfig.verbosity;
  }

  return params;
}

/**
 * Whether a model is treated as reasoning-capable: the name matches the
 * reasoning-model regex or the capability lookup said so, unless the lookup
 * said it explicitly cannot reason. The catalog's explicit `false` wins over the
 * name regex, matching the reasoning-param strip at the `supportsReasoning === false`
 * branch of `buildModelKwargs`. Shared by `getEffectiveMaxTokens` and the
 * 402 affordable-budget retry clamp so both read one predicate.
 */
export function resolvesAsReasoningModel(modelName: string, supportsReasoning?: boolean): boolean {
  return supportsReasoning !== false && (isReasoningModel(modelName) || supportsReasoning === true);
}

/**
 * Calculate effective maxTokens for a model based on explicit config, reasoning
 * capability, and thinking level.
 *
 * Precedence:
 * 1. Explicit `configMaxTokens` wins.
 * 2. Reasoning models (`isReasoningModel(modelName) || supportsReasoning === true`,
 *    unless `supportsReasoning === false`) with `thinking` set scale via
 *    `AI_DEFAULTS.REASONING_MODEL_MAX_TOKENS[thinking]`.
 * 3. Reasoning models with `thinking` unset default to
 *    `AI_DEFAULTS.REASONING_MODEL_MAX_TOKENS.medium` (`16384`) so always-reasoning
 *    models do not starve visible output while staying well below unbounded
 *    65k–131k provider defaults.
 * 4. Non-reasoning models default to `AI_DEFAULTS.MAX_TOKENS` (`4096`) instead
 *    of omitting `max_tokens` (which causes OpenRouter to reserve the model's
 *    full output capacity).
 */
export function getEffectiveMaxTokens(
  modelName: string,
  configMaxTokens: number | undefined,
  thinking: ThinkingLevel | undefined,
  supportsReasoning?: boolean
): number {
  if (configMaxTokens !== undefined) {
    return configMaxTokens;
  }

  if (!resolvesAsReasoningModel(modelName, supportsReasoning)) {
    return AI_DEFAULTS.MAX_TOKENS;
  }

  if (thinking === undefined) {
    const defaultReasoningCap = AI_DEFAULTS.REASONING_MODEL_MAX_TOKENS.medium;
    logger.debug(
      {
        modelName,
        defaultReasoningCap,
        defaultMaxTokens: AI_DEFAULTS.MAX_TOKENS,
      },
      'Applying default reasoning maxTokens cap because thinking level is unset'
    );
    return defaultReasoningCap;
  }

  const scaledMaxTokens = AI_DEFAULTS.REASONING_MODEL_MAX_TOKENS[thinking];

  logger.debug(
    {
      modelName,
      thinking,
      scaledMaxTokens,
      defaultMaxTokens: AI_DEFAULTS.MAX_TOKENS,
    },
    'Scaling maxTokens for reasoning model based on thinking level'
  );

  return scaledMaxTokens;
}

/**
 * Build the OpenRouter client configuration (baseURL, headers, custom fetch).
 *
 * `appTitleSuffix` appends to the X-Title attribution header so background
 * workloads (e.g. fact extraction) show as a distinct app in the OpenRouter
 * dashboard instead of blending into chat-completion traffic.
 *
 * The custom fetch is attached for EVERY OpenRouter client, not just configs
 * carrying request-side extras: its response-side recovery (400-content
 * recovery, 200-with-error-body surfacing) applies to every OpenRouter call,
 * including vision calls that never carry transforms/route/verbosity or a
 * reasoning config. Every OpenRouter call carries `provider` routing
 * (`buildOpenRouterExtraParams`) unless its config set `skipProviderRouting`;
 * such a call with no other tuning params has empty `extraParams`, and the
 * fetch's empty-`extraParams` no-op leaves its request body untouched. The
 * transport rewrite is independent of `extraParams`: a free-model chat
 * completion without tools is streamed internally and reassembled to JSON
 * (`openRouterStreamReassembly.ts`) even when `extraParams` is empty.
 */
function buildOpenRouterClientConfig(
  extraParams: OpenRouterExtraParams,
  appTitleSuffix?: string
): { baseURL: string; defaultHeaders?: Record<string, string>; fetch: typeof fetch } {
  const clientConfig: {
    baseURL: string;
    defaultHeaders?: Record<string, string>;
    fetch: typeof fetch;
  } = {
    baseURL: AI_ENDPOINTS.OPENROUTER_BASE_URL,
    fetch: createOpenRouterFetch(extraParams),
  };

  // OpenRouter app attribution requires both HTTP-Referer and X-Title headers.
  // Without HTTP-Referer, the app shows as "unknown" in OpenRouter analytics.
  // See: https://openrouter.ai/docs/app-attribution
  const headers: Record<string, string> = {};

  if (config.OPENROUTER_APP_URL !== undefined) {
    headers['HTTP-Referer'] = config.OPENROUTER_APP_URL;
  }

  if (config.OPENROUTER_APP_TITLE !== undefined) {
    const rawTitle =
      appTitleSuffix === undefined
        ? config.OPENROUTER_APP_TITLE
        : `${config.OPENROUTER_APP_TITLE} ${appTitleSuffix}`;
    // HTTP headers only accept printable ASCII (chars 0x20-0x7E). Strip non-ASCII
    // and control characters to prevent "Cannot convert argument to a ByteString" errors.
    const safeTitle = rawTitle.replace(/[^\x20-\x7E]/g, '').trim();
    if (safeTitle.length > 0) {
      headers['X-Title'] = safeTitle;
    }
  }

  if (Object.keys(headers).length > 0) {
    clientConfig.defaultHeaders = headers;
  }

  return clientConfig;
}

/**
 * Common pre-computed params shared across provider-specific model builders.
 * Computed once in createChatModel and forwarded to whichever build*Model runs.
 */
interface SharedChatModelParams {
  temperature: number | undefined;
  topP: number | undefined;
  maxTokens: number;
  frequencyPenalty: number | undefined;
  presencePenalty: number | undefined;
  modelKwargs: Record<string, unknown>;
  hasModelKwargs: boolean;
}

/**
 * OpenRouter model ids carry the vendor prefix verbatim on the wire, so the
 * anthropic-family gate (`isAnthropicFamilyModelId`, common-types) is a plain
 * prefix test on the id — not our internal AIProvider enum. Which blocks get
 * an explicit `cache_control` breakpoint is described once, in
 * `attachCacheBreakpoints` (modelFactory/OpenRouterFetch.ts). OpenRouter
 * applies `cache_control` caching only for the providers that support it,
 * per OpenRouter's prompt-caching docs (https://openrouter.ai/docs/features/prompt-caching):
 * Anthropic, plus the Vertex, Azure and Bedrock routes of Anthropic models.
 * That is why the gate is family-scoped.
 */
function buildOpenRouterModel(
  modelName: string,
  modelConfig: ModelConfig,
  shared: SharedChatModelParams
): ChatModelResult {
  const ownKey =
    modelConfig.apiKey !== undefined && modelConfig.apiKey.length > 0
      ? modelConfig.apiKey
      : undefined;
  // The system key pays only for free models and for calls that state the bot
  // pays (`botPays`). A paid model with no key of its own is refused, never
  // billed to the operator's key by default.
  if (ownKey === undefined && !isFreeModel(modelName) && modelConfig.botPays !== true) {
    throw new Error(
      'An API key is required for a paid OpenRouter model (the system key serves free models and bot-paid calls only)'
    );
  }
  const apiKey = ownKey ?? config.OPENROUTER_API_KEY;
  if (apiKey === undefined || apiKey.length === 0) {
    throw new Error('OPENROUTER_API_KEY is required for AI generation');
  }

  const extraParams = buildOpenRouterExtraParams(modelConfig, modelName);
  // Conversation-only opt-in: one-shot callers (vision description, system
  // calls) leave `promptCaching` unset, so their mostly-unique prompts pay no
  // 1h-tier cache-write premium. The family gate stays as belt and suspenders
  // even though the flag is only set on conversation configs.
  if (
    promptCacheGateFires({
      provider: AIProvider.OpenRouter,
      promptCaching: modelConfig.promptCaching,
      modelName,
    })
  ) {
    extraParams.cacheControl = OPENROUTER_PROMPT_CACHE_CONTROL;
    // Same gate carries the stickiness id: OpenRouter otherwise hashes the
    // first system + first non-system message to pick a provider endpoint,
    // and that hash churns per turn on this pipeline, landing on different
    // endpoints where the cached prefix never reads. The id is conversation-
    // scoped (modelInvocation threads contentDigest(context.channelId), not
    // the raw snowflake), so it pins one conversation to one endpoint
    // without cross-conversation coupling.
    if (modelConfig.sessionId !== undefined) {
      extraParams.sessionId = modelConfig.sessionId;
    }
  }
  const hasReasoning =
    modelConfig.thinking !== undefined && modelConfig.supportsReasoning !== false;

  logger.debug(
    {
      provider: AIProvider.OpenRouter,
      modelName,
      temperature: shared.temperature,
      topP: shared.topP,
      frequencyPenalty: shared.frequencyPenalty,
      presencePenalty: shared.presencePenalty,
      maxTokens: shared.maxTokens,
      modelKwargs: shared.hasModelKwargs ? shared.modelKwargs : undefined,
      // Summarized (see `summarizeExtraParamsForLog`) so the debug log carries
      // the routing shape and host counts, never the full only-list; the
      // client below still receives the full object via `extraParams`.
      extraParams: summarizeExtraParamsForLog(extraParams),
      reasoningEnabled: hasReasoning,
    },
    'Creating model'
  );

  return {
    model: new ChatOpenAI({
      modelName,
      apiKey,
      temperature: shared.temperature,
      topP: shared.topP,
      frequencyPenalty: shared.frequencyPenalty,
      presencePenalty: shared.presencePenalty,
      maxTokens: shared.maxTokens,
      // No SDK-internal retries: during a free-pool 429 storm the SDK's own
      // retry loop honors Retry-After and silently absorbs 429s inside the
      // per-attempt timeout budget until OUR abort kills the attempt — the
      // failure then classifies TIMEOUT, masking the true rate_limit category
      // and bypassing the quota retarget (runtime-confirmed: a 534s burn of
      // back-to-back 429s that died as "Request was aborted"). LLMInvoker's
      // ladder owns retries; a 429 must surface to it immediately.
      maxRetries: 0,
      modelKwargs: shared.hasModelKwargs ? shared.modelKwargs : undefined,
      configuration: buildOpenRouterClientConfig(extraParams, modelConfig.appTitleSuffix),
      // Surfaces the raw OpenRouter response under additional_kwargs.__raw_response,
      // which extractAndPopulateOpenRouterReasoning() in LLMInvoker reads to populate
      // additional_kwargs.reasoning + response_metadata.reasoning_details. This
      // bridges the OpenRouter `message.reasoning` ↔ LangChain `message.reasoning_content`
      // field-name gap (see langchain-ai/langchain#32981).
      // Field is typed but marked experimental beta in @langchain/openai dist/types.d.ts:121.
      __includeRawResponse: true,
    }),
    modelName,
    // __includeRawResponse is set above — the extractor should expect one.
    expectsRawResponse: true,
  };
}

function buildZaiCodingModel(
  modelName: string,
  modelConfig: ModelConfig,
  shared: SharedChatModelParams
): ChatModelResult {
  // z.ai coding plan has no system fallback — only user-provided keys are
  // valid here (the system OPENROUTER_API_KEY belongs to OpenRouter, not z.ai).
  // Callers wanting OpenRouter fallthrough on missing key must resolve that
  // BEFORE calling createChatModel (planned: ProviderRouter in a follow-up PR).
  const { apiKey } = modelConfig;
  if (apiKey === undefined || apiKey.length === 0) {
    throw new Error('z.ai coding plan API key is required for this preset (no system fallback)');
  }

  // z.ai's chat-completion API accepts only BARE model ids, while the
  // OpenRouter-form `z-ai/`-prefixed slug is what stamped configs and
  // OpenRouter-shaped ids carry — sending one prefixed 400s with
  // `{"code":"1214","message":"modelCode: does not exist"}`. Normalizing here,
  // at the client boundary, covers every ZaiCoding caller rather than one
  // route at a time. Pinned by ModelFactory.test.ts "strips the OpenRouter
  // z-ai/ prefix before constructing the z.ai client".
  const bareModelName = toZaiWireModelId(modelName);

  logger.debug(
    {
      provider: AIProvider.ZaiCoding,
      modelName: bareModelName,
      temperature: shared.temperature,
      topP: shared.topP,
      maxTokens: shared.maxTokens,
      // frequencyPenalty/presencePenalty omitted: applyZaiDirectAllowlist strips
      // them to undefined for z.ai-direct, so they would always log as
      // undefined and add noise without signal.
      modelKwargs: shared.hasModelKwargs ? shared.modelKwargs : undefined,
    },
    'Creating z.ai coding model'
  );

  return {
    model: new ChatOpenAI({
      modelName: bareModelName,
      apiKey,
      temperature: shared.temperature,
      topP: shared.topP,
      // Same rationale as the OpenRouter build: retries belong to LLMInvoker's
      // ladder, not the SDK (429 masking + budget burn).
      maxRetries: 0,
      // frequencyPenalty / presencePenalty intentionally excluded:
      // z.ai's chat-completion API returns 400 "Invalid API parameter" (code
      // 1210) for both. applyZaiDirectAllowlist strips them in `shared`
      // before we get here, but we also exclude them at the constructor call
      // so the contract is self-evident — a future caller that calls
      // buildZaiCodingModel without the filter doesn't get a silent 400 from
      // z.ai.
      maxTokens: shared.maxTokens,
      modelKwargs: shared.hasModelKwargs ? shared.modelKwargs : undefined,
      configuration: {
        baseURL: AI_ENDPOINTS.ZAI_CODING_BASE_URL,
        fetch: createBodyTimingFetch(bareModelName),
      },
      // __includeRawResponse intentionally NOT set: that flag bridges the
      // OpenRouter `message.reasoning` ↔ LangChain `message.reasoning_content`
      // field-name gap. z.ai uses its own thinking-field protocol, not
      // OpenRouter's reasoning bridge — including the flag would surface raw
      // z.ai responses without the corresponding extractor wired up.
    }),
    modelName,
    // Suppresses the OpenRouter raw-response regression warning for this
    // branch — __includeRawResponse is deliberately not set above.
    expectsRawResponse: false,
  };
}

/**
 * Create a chat model based on configured AI provider.
 *
 * Provider is taken from `modelConfig.provider` (per-request override) when set,
 * else falls back to env-level `config.AI_PROVIDER`. Each provider has its own
 * client builder (build*Model) — this function pre-computes shared params and
 * dispatches.
 */
export function createChatModel(modelConfig: ModelConfig = {}): ChatModelResult {
  const provider = resolveProvider(modelConfig.provider);
  const modelName = resolveModelName(modelConfig.modelName);

  const maxTokens = getEffectiveMaxTokens(
    modelName,
    modelConfig.maxTokens,
    modelConfig.thinking,
    modelConfig.supportsReasoning
  );
  const modelKwargs = buildModelKwargs(modelConfig, provider);
  const { frequencyPenalty, presencePenalty } = applyZaiDirectAllowlist(
    modelName,
    provider,
    {
      frequencyPenalty: modelConfig.frequencyPenalty,
      presencePenalty: modelConfig.presencePenalty,
    },
    modelKwargs
  );

  const shared: SharedChatModelParams = {
    temperature: modelConfig.temperature,
    topP: modelConfig.topP,
    maxTokens,
    frequencyPenalty,
    presencePenalty,
    modelKwargs,
    hasModelKwargs: Object.keys(modelKwargs).length > 0,
  };

  switch (provider) {
    case AIProvider.OpenRouter:
      return buildOpenRouterModel(modelName, modelConfig, shared);
    case AIProvider.ZaiCoding:
      return buildZaiCodingModel(modelName, modelConfig, shared);
    case AIProvider.ElevenLabs:
      throw new Error(
        'ElevenLabs is a voice provider, not an LLM provider. Use VoiceEngineClient or ElevenLabsClient for voice operations.'
      );
    case AIProvider.Mistral:
      throw new Error(
        'Mistral is a voice provider (Voxtral TTS/STT), not an LLM provider. Use the TTS provider stack for voice operations.'
      );
    default: {
      const _exhaustive: never = provider;
      throw new Error(`Unsupported AI provider: ${String(_exhaustive)}`);
    }
  }
}
