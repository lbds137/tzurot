/**
 * AI-related Constants
 *
 * AI model configuration, providers, defaults, and endpoints.
 */

import type { ModelCapabilities, ModelModality, ZaiThinkingOffSupport } from '../types/ai.js';
import { INTERVALS } from './timing.js';

/**
 * AI model default configuration
 */
export const AI_DEFAULTS = {
  /** Default temperature for LLM generation (0.0-2.0, higher = more creative) */
  TEMPERATURE: 0.7,
  /** Default maximum tokens for LLM responses */
  MAX_TOKENS: 4096,
  /**
   * Minimum useful reply token budget for OpenRouter 402 affordable-token
   * retries — sized comfortably above the measured production `llm_generation`
   * p50 (619 tokens). When an OpenRouter 402 reports an affordable budget
   * below this floor, the BYOK key's remaining balance cannot fund a normal
   * reply and demotes to `CREDIT_EXHAUSTION` (`low-credit` → free tier)
   * instead of retrying into truncated output.
   */
  MINIMAL_REPLY_MAX_TOKENS: 1024,
  /**
   * Max tokens scaling for reasoning models by canonical thinking level.
   *
   * Reasoning models (o1, Claude 3.7+, DeepSeek R1, Kimi K2, GLM, etc.) generate
   * extended thinking content that can easily exceed the standard 4096 token limit.
   * These scaled limits ensure thinking isn't truncated.
   *
   * Keyed by `ThinkingLevel` (`schemas/llmAdvancedParams.ts`):
   * - max: Maximum reasoning depth, allocate generous token budget
   * - xhigh: Very deep reasoning, near-maximum token budget
   * - high: Deep reasoning, substantial token budget
   * - medium: Balanced reasoning, moderate token budget
   * - low: Light reasoning, still needs more than standard
   * - minimal: Minimal reasoning, slight increase over standard
   * - off: Reasoning disabled, use standard limit
   *
   * These are only applied when:
   * 1. Model is detected as a reasoning model (isReasoningModel)
   * 2. User hasn't explicitly set maxTokens (user override wins)
   *
   * @see https://openrouter.ai/docs/parameters#reasoning-effort
   */
  REASONING_MODEL_MAX_TOKENS: {
    // Scaling: base (4096) * multiplier
    // Based on observed thinking token usage from DeepSeek R1/o1 models:
    // - Extended thinking can use 10k-30k tokens before response
    // - Higher level = more thinking = more output capacity needed
    max: 65536, // 16x - Maximum reasoning depth
    xhigh: 49152, // 12x - Very deep reasoning
    high: 32768, // 8x - Deep reasoning
    medium: 16384, // 4x - Balanced (MCP council recommended)
    low: 8192, // 2x - Light reasoning
    minimal: 6144, // 1.5x - Minimal reasoning
    off: 4096, // 1x - Reasoning disabled, standard limit
  } as const,
  /** Temperature for vision models (lower = more deterministic) */
  VISION_TEMPERATURE: 0.3,
  /**
   * Output cap for a vision captioning call.
   *
   * It exists because leaving `max_tokens` unset means we cannot say what
   * budget the request asks for, and OpenRouter refuses a request whose
   * asked-for budget exceeds the key's available balance ("requested up to N
   * tokens, but can only afford M" — `apiErrorParser` classifies that shape
   * as request-level, not account-level). Bounding the ask makes captioning
   * trivially affordable regardless of which model `openrouter/auto` picks.
   *
   * WHERE N COMES FROM IS UNRESOLVED, and neither candidate survives its own
   * evidence — recorded because a future reader will otherwise re-derive both:
   *   - "the provider reserves the routed model's full output capacity."
   *     Fits two DIFFERENT sizes (65536, 64000) inside one event, which no
   *     single value of ours does. But it rested on the failing calls being
   *     vision calls, and `fallbackTextModel` and `fallbackVisionModel` BOTH
   *     resolve to `openrouter/auto` in prod, so the routed name alone
   *     cannot tell a caption apart from a chat turn.
   *   - "it was our own reasoning-scaled ask." 65536 is exactly
   *     `REASONING_MODEL_MAX_TOKENS.max`. But that value is reachable only at
   *     `thinking: 'max'`, and no prod `llm_config` is set above `high`
   *     (32768); none carries an explicit `max_tokens` at all, and 64000
   *     matches no constant here. Checked at the config level only — a
   *     user-level override could still set it.
   * Treat both as open. The cap is worth having either way: it is the one
   * change that makes the ask small no matter which story is true.
   *
   * The value is sized off the real distribution rather than an estimate.
   * Measured over 161 image descriptions written before any cap existed —
   * so an uncensored sample of what the models actually produce: median
   * ~1998 chars, p90 ~3540, p99 ~10302, longest 15803. Taking ~4 chars per
   * token, 4000 truncates none of them, where 2000 would have cut the top
   * ~1%. Sizing to the tail is the point: a truncated description is stored
   * and reused silently (nothing downstream inspects the finish reason), so
   * the failure is invisible rather than loud.
   *
   * 4000 is ~16x under the smallest refused ask seen in that event (64000)
   * and below the smallest affordable figure the provider reported alongside
   * it (5677), so sizing to the measured tail does not reopen the refusal
   * this constant exists to prevent.
   */
  VISION_MAX_TOKENS: 4000,
  /** Default memory score threshold for retrieval (0.0-1.0, higher = stricter matching) */
  MEMORY_SCORE_THRESHOLD: 0.5,
  /** Default number of memories to retrieve */
  MEMORY_LIMIT: 20,
  /**
   * Maximum fraction of context window to allocate for memories
   *
   * When memories would exceed this budget, lowest-relevance memories are dropped.
   * This prevents huge memories (e.g., pasted conversation logs) from consuming
   * the entire context window and leaving no room for conversation history.
   *
   * 0.25 = 25% of context window (~32k tokens of 128k)
   *
   * Why 25%?
   * - Leaves ~75% for: system prompt (~5-10k), current message (~1-5k), history (~50-60k)
   * - 32k tokens is enormous (~150 pages of text) - if AI needs more background, query is too broad
   * - Chosen based on production incident where 77% memory usage left no room for history
   * - Conversation history (recency) is often more valuable than LTM (semantic)
   */
  MEMORY_TOKEN_BUDGET_RATIO: 0.25,
  /**
   * Memory floor under history contention, as a ratio of the shared
   * memory+history space. When fetched history alone would consume that
   * space, memories keep this floor and history absorbs the squeeze —
   * recency yields to identity at the margin (persona identity lives in
   * long-term memories; history is truncated downstream anyway).
   */
  MEMORY_CONTENTION_FLOOR_RATIO: 0.1,
  /**
   * Safety margin fraction reserved for response generation
   *
   * When calculating available context budget, this fraction is reserved to ensure
   * there's room for the model's response tokens.
   *
   * 0.05 = 5% of context window (~6.4k tokens of 128k)
   */
  RESPONSE_SAFETY_MARGIN_RATIO: 0.05,
  /**
   * Default context window token budget (128k tokens)
   *
   * The effective budget is automatically capped against the model's real
   * context length at both config-save time (gateway validation) and
   * generation time (worker runtime clamp) — see utils/contextWindowCap.ts
   * for the formula and the rationale (output headroom + tokenizer mismatch).
   * Operators don't need to derate this value manually.
   */
  CONTEXT_WINDOW_TOKENS: 131072,
  /**
   * Time buffer (in milliseconds) to prevent STM/LTM overlap
   * Excludes LTM memories within this time window of the oldest STM message
   * 10 seconds = 10000ms
   */
  STM_LTM_BUFFER_MS: 10000,
  /**
   * Channel-scoped memory budget ratio for waterfall LTM retrieval
   * When user references channels, this fraction of the memory limit is allocated
   * to channel-scoped memories, with the remainder going to global semantic search.
   * 0.5 = 50% channel-scoped, 50% global backfill
   */
  CHANNEL_MEMORY_BUDGET_RATIO: 0.5,
  /**
   * Number of prior conversation turns to include in LTM search query
   * This solves the "pronoun problem" where users say "what about that?" -
   * without recent context, LTM can't find relevant memories.
   * 3 turns = 6 messages (3 user + 3 assistant)
   */
  LTM_SEARCH_HISTORY_TURNS: 3,
  /**
   * Max characters per message in LTM search history window
   * Larger than LOG_PREVIEW (150) to preserve semantic context for search.
   * 500 chars ≈ 125 tokens, so 6 messages ≈ 750 tokens (well under embedding limit)
   */
  LTM_SEARCH_MESSAGE_PREVIEW: 500,
  /**
   * In-memory cache TTL for model capability lookups (5 minutes)
   * Model capabilities rarely change, so longer TTL reduces Redis calls.
   * Short enough to pick up OpenRouter model updates within a session.
   */
  MODEL_CAPABILITY_CACHE_TTL_MS: 5 * 60 * 1000,
  /**
   * How long a successfully-resolved model context length stays memoized.
   * Derived from the OpenRouter catalog's own Redis TTL rather than restated, so
   * the memo cannot outlive the data it mirrors even if that TTL is retuned.
   * A model's context length is effectively static, so keeping the last known
   * value means a transient catalog outage (Redis blip, evicted key, corrupt
   * payload) cannot unclamp a model whose real limit we have already seen.
   */
  MODEL_CONTEXT_LENGTH_MEMO_TTL_MS: INTERVALS.OPENROUTER_MODELS_TTL * 1000,
  /**
   * Maximum tokens for embedding input (text-embedding-3-small limit is 8191)
   * This is a hard limit from OpenAI's embedding API.
   */
  EMBEDDING_MAX_TOKENS: 8191,
  /**
   * Safe token limit for memory chunking (leaves headroom below EMBEDDING_MAX_TOKENS)
   * We use 7500 to leave ~700 token buffer for edge cases in token counting.
   * Memories exceeding this limit will be split into chunks.
   */
  EMBEDDING_CHUNK_LIMIT: 7500,
} as const;

/**
 * AI Provider API endpoints
 */
export const AI_ENDPOINTS = {
  /** OpenRouter API base URL */
  OPENROUTER_BASE_URL: 'https://openrouter.ai/api/v1',
  /** OpenRouter model card base URL (for model info links) */
  OPENROUTER_MODEL_CARD_URL: 'https://openrouter.ai',
  /** ElevenLabs API base URL (voice synthesis/cloning) */
  ELEVENLABS_BASE_URL: 'https://api.elevenlabs.io/v1',
  /**
   * z.ai Coding Plan API base URL — distinct from pay-as-you-go (`/api/paas/v4`).
   * Subscription-tier endpoint that draws from the user's monthly quota instead
   * of per-token billing. See https://z.ai/subscribe for plan details.
   */
  ZAI_CODING_BASE_URL: 'https://api.z.ai/api/coding/paas/v4',
  /**
   * Mistral API base URL — Voxtral TTS + STT live under `/v1/audio/*`.
   * Same key authorizes voice cloning, speech synthesis, and transcription;
   * see `audioProviderKeys` map shape in `ResolvedAuth`.
   */
  MISTRAL_BASE_URL: 'https://api.mistral.ai/v1',
} as const;

/**
 * OpenRouter's free-model router — a meta-model that routes to an available free
 * model. It is free to use, but its ID does NOT carry the `:free` suffix, so
 * `isFreeModel` must recognize it explicitly (otherwise it's wrongly excluded
 * from free-tier defaults, guest-mode eligibility, and free-model badges).
 */
export const FREE_ROUTER_MODEL = 'openrouter/free';

/**
 * OpenRouter's paid auto-router — a meta-model that routes each request to an
 * available model chosen by OpenRouter. Maximally resilient against
 * single-model deprecation/outage, which is why it seeds the paid fallback
 * floors (`fallbackTextModel`/`fallbackVisionModel`); the accepted trade is
 * per-request model variance and routed-cost unpredictability.
 */
export const AUTO_ROUTER_MODEL = 'openrouter/auto';

/**
 * The full set of router-alias model ids this codebase requests:
 * {@link AUTO_ROUTER_MODEL} and {@link FREE_ROUTER_MODEL}.
 */
export const ROUTER_ALIAS_MODELS = [AUTO_ROUTER_MODEL, FREE_ROUTER_MODEL] as const;

/**
 * Is the given (requested) model id one of the router aliases this codebase
 * knows how to request?
 *
 * A consumer that wants to know whether a response was genuinely routed
 * cannot rely on "requested id !== served id" alone: the provider-reported
 * served id is populated on essentially every response, not only routed
 * ones, so a directly-requested concrete model that comes back under a
 * cosmetically different spelling (a dropped vendor prefix, a version
 * suffix) would satisfy an inequality check with no routing having
 * happened. The requested model being one of these aliases is what actually
 * means routing occurred.
 *
 * Intentionally an exact-id membership test over the ids this codebase
 * requests, not a heuristic over arbitrary model-id shapes. The match is
 * case-sensitive, and deliberately so even though callers may pass a
 * free-text configured id: a case variant is not a spelling of these
 * aliases that any provider would route, so treating it as one would
 * announce routing for a request that could not have been routed.
 */
export function isRouterAliasModel(model: string): boolean {
  return (ROUTER_ALIAS_MODELS as readonly string[]).includes(model);
}

/**
 * Centralized Model Configuration
 *
 * Single source of truth for all AI model defaults.
 * This prevents inconsistencies across services and makes it easy to change defaults.
 */
export const MODEL_DEFAULTS = {
  // Main generation model (used when no model specified)
  DEFAULT_MODEL: 'anthropic/claude-haiku-4.5',

  // Specialized models
  /** Vision fallback for BYOK users (paid) — natively multimodal */
  VISION_FALLBACK: 'qwen/qwen3.5-397b-a17b',
  /**
   * Fixed cheap system model for async fact extraction (memory Phase 2).
   * NEVER the personality's model — extraction cost must stay decoupled from
   * user-facing model choice. Runs on the system OpenRouter key with
   * response_format json_object, like the vision fallback.
   */
  FACT_EXTRACTION: 'anthropic/claude-haiku-4.5',

  /**
   * Local embedding model (not configurable via env)
   * Uses @tzurot/embeddings package with 384-dimensional vectors.
   * Replaces OpenAI's text-embedding-3-small (1536 dims) for cost savings.
   */
  EMBEDDING: 'Xenova/bge-small-en-v1.5',
} as const;

/**
 * Model-slot selector: which of a target's two model assignments an operation
 * addresses. Personalities, user defaults, and the admin global/free defaults each
 * carry a text-model slot and a vision-model slot (separate FK columns / pointer
 * columns); the slot is always the CALLER's choice on the request, never a property
 * of the config row — any preset can occupy either slot, gated only by model
 * capability at assignment time (`ensureVisionCapableModel`).
 *
 * Single source of truth for the wire `?slot=` query param, the slash-command
 * `slot` choices, and every switch on a `ModelSlot`.
 */
export const MODEL_SLOTS = ['text', 'vision'] as const;
export type ModelSlot = (typeof MODEL_SLOTS)[number];

/**
 * Prompt-cache TTL our anthropic-family requests send on every cache
 * breakpoint. Read by ai-worker's cache directive (what we ask OpenRouter for)
 * and by api-gateway's cost estimate (which cache-write price applies). The
 * TTL is not recorded on a diagnostic row, so a historic row is priced at
 * whatever this constant is NOW.
 */
export const PROMPT_CACHE_TTL = '1h' as const;

/**
 * Whether a model id is anthropic-family: the gate for sending the cache TTL
 * (`PROMPT_CACHE_TTL`) on cache breakpoints. ai-worker's ModelFactory and
 * api-gateway's cost estimate both read it, so the TTL the request asked for
 * and the write price the estimate applies share one definition. The prefix
 * test is case-insensitive on a lowercased copy; the id is never rewritten.
 */
export function isAnthropicFamilyModelId(modelName: string): boolean {
  return modelName.toLowerCase().startsWith('anthropic/');
}

/**
 * The `ModelModality` values as a runtime list (not verified exhaustive against
 * OpenRouter's catalog). Single source of truth for the `/models` route's
 * `inputModality`/`outputModality` query enum, replacing a locally-duplicated
 * validity list.
 */
export const MODEL_MODALITIES = [
  'text',
  'image',
  'audio',
  'video',
  'file',
] as const satisfies readonly ModelModality[];

/**
 * Max length for an LlmConfig/TtsConfig `name`. Single source for the `.max()` in
 * both config schemas AND the promote-normalization util, so they can't drift.
 * Lives here with the other config-domain constants (`MODEL_SLOTS` etc.).
 */
export const CONFIG_NAME_MAX_LENGTH = 100;

/** Default slot when an operation doesn't specify one — the text (chat) slot. */
export const DEFAULT_MODEL_SLOT: ModelSlot = 'text';

/**
 * Narrow a string (e.g. a slash-command option value) to a {@link ModelSlot}.
 * Option choices are compile-time constrained to the slot values, so this normally
 * just narrows the type; an unrecognized value floors to the default (text) slot.
 */
export function toModelSlot(value: string): ModelSlot {
  return (MODEL_SLOTS as readonly string[]).includes(value)
    ? (value as ModelSlot)
    : DEFAULT_MODEL_SLOT;
}

/**
 * Narrow a slot option value that may also carry the `'both'` REQUEST ALIAS.
 * `'both'` is not a slot (it is not in {@link MODEL_SLOTS}) — it asks the
 * gateway to write text AND vision in one request, so this helper preserves
 * it instead of letting {@link toModelSlot} floor it to text. Any other
 * unrecognized value still floors to the text default.
 */
export function toModelSlotOrBoth(value: string | null | undefined): ModelSlot | 'both' {
  if (value === 'both') {
    return 'both';
  }
  return toModelSlot(value ?? DEFAULT_MODEL_SLOT);
}

/**
 * Single user-facing display vocabulary for a model slot, shared across every
 * Discord surface that names a slot in a confirmation or status message. Call
 * sites apply their own markdown emphasis (`**${MODEL_SLOT_LABELS[slot]}**`,
 * etc.) — the label TEXT is single-sourced here, the emphasis stays local.
 *
 * `satisfies Record<ModelSlot, string>` keeps the literal value types AND
 * makes the compiler reject a slot added to {@link MODEL_SLOTS} without a
 * corresponding label here.
 */
export const MODEL_SLOT_LABELS = {
  text: 'Chat',
  vision: 'Vision',
} as const satisfies Record<ModelSlot, string>;

/**
 * Shared description for the `slot` slash-command option across the
 * preset/settings setter commands. The "(image)" gloss lives here rather than in
 * {@link MODEL_SLOT_LABELS} deliberately: the description is read at the moment
 * of choosing, which is where the clarification is worth its characters, while
 * the label itself stays one word on every surface that echoes it back.
 *
 * The option NAME + required flag stay inline at each call site because the
 * command-types codegen reads them as string literals — it regexes `.setName()`
 * only, and parses neither the description nor `addChoices`, which is what lets
 * {@link CONFIG_SLOT_OPTION_CHOICES} be a constant.
 */
export const CONFIG_SLOT_OPTION_DESCRIPTION =
  'Which slot to target: Chat (default), Vision (image), or Both';

/**
 * The `slot` option's choice list, built from {@link MODEL_SLOT_LABELS} so the
 * label a user PICKS is the same string the confirmation embed echoes back.
 * This is the base Chat/Vision pair that {@link CONFIG_SLOT_OPTION_CHOICES_WITH_BOTH}
 * extends; every slot option today spreads the WITH_BOTH list rather than this one.
 *
 * The encoded values stay `text`/`vision` — the gateway's `?slot=` wire
 * contract — and only the names are user-facing.
 */
export const CONFIG_SLOT_OPTION_CHOICES = [
  { name: MODEL_SLOT_LABELS.text, value: 'text' },
  { name: MODEL_SLOT_LABELS.vision, value: 'vision' },
] as const satisfies readonly { name: string; value: ModelSlot }[];

/**
 * {@link CONFIG_SLOT_OPTION_CHOICES} plus a `Both` choice — for the commands
 * where one invocation may target text AND vision: the default SETTERS (user
 * default set/clear, global default, global free-default) and the per-character
 * override set/clear. A character carries separate Chat and Vision overrides,
 * so `Both` pins/clears the pair in one call. `both` is a request alias
 * ({@link toModelSlotOrBoth}), never a {@link ModelSlot} — on a set the gateway
 * writes both slots with the vision gate running FIRST (a text-only preset
 * refuses the whole request); on a clear it maps to `all`.
 */
export const CONFIG_SLOT_OPTION_CHOICES_WITH_BOTH = [
  ...CONFIG_SLOT_OPTION_CHOICES,
  { name: 'Both', value: 'both' },
] as const satisfies readonly { name: string; value: ModelSlot | 'both' }[];

/**
 * Voice naming prefix for Tzurot-managed clones across all TTS providers.
 *
 * Cross-service contract: both ai-worker (clone creation) and api-gateway
 * (voice management routes) must agree on the prefix used to identify
 * Tzurot-cloned voices in a user's provider account. Both providers store
 * cloned voices as `tzurot-{personality_slug}_{version}`, the version being derived
 * from the voice sample (see `utils/ttsVoiceKey`). Names without the version
 * suffix can also be present in an account.
 */
export const TTS_VOICE_NAME_PREFIX = 'tzurot-';

/**
 * Smallest model in z.ai's coding-plan model catalog — used as the probe
 * model when validating z.ai-coding API keys (minimal latency, single-token
 * response budget). Kept in one place so api-gateway and ai-worker validators
 * stay synchronized when z.ai's catalog changes.
 *
 * The available-model list lives in `ZAI_MODEL_CATALOG` below — a second
 * enumeration here would go stale silently. GLM-4.7 is the cheapest model
 * z.ai still documents (Input 4.6 / Output 16, against GLM-5-Turbo's 5.7 / 21
 * — z.ai's published multipliers as read, which nothing here re-checks and a
 * reprice would silently outdate). A validation probe spends a single token
 * regardless, so the comparison motivates the choice without depending on it.
 *
 * This named GLM-4.5-Air until a probe showed z.ai rerouting that id to
 * GLM-4.7 anyway — the request was already going to the same model, only under
 * a name z.ai no longer publishes.
 */
export const ZAI_VALIDATION_MODEL = 'glm-4.7';

/**
 * Catalog of models served by z.ai's GLM Coding Plan endpoint
 * (`api.z.ai/api/coding/paas/v4`). Single source of truth for three things:
 *
 * 1. **Membership** — `isZaiCodingPlanModel()` checks if a model exists on
 *    the plan. Used by `ProviderRouter` as a guardrail before auto-promoting
 *    an OpenRouter `z-ai/<model>` request to z.ai-direct: if the bare model
 *    isn't here, promotion would 404, so the request stays on OpenRouter.
 *
 * 2. **Model docs URL** — `buildModelInfoUrl()` (z.ai branch) reads the
 *    `docsUrl` for the response footer link. Every catalog member EXCEPT
 *    glm-5.4 has a dedicated docs page under `docs.z.ai/guides/` — `llm/<model>`
 *    for the text models, `vlm/<model>` for the vision ones that dock there
 *    (glm-5.3-flash). glm-5.4's docsUrl is an unverified pattern guess
 *    (TASK-1516 sets the live one). The field is explicit for that reason:
 *    z.ai has docked a variant on its parent family's page before, and the
 *    section a model lands in is not derivable from its name.
 *
 * 3. **Context length** — `getZaiCodingPlanContextLength()` reads the
 *    `contextLength` for the context-window cap. This is load-bearing: when a
 *    request routes to z.ai-direct (the user has a z.ai key + the model is
 *    promoted), the model runs on z.ai, so its real limit is z.ai's documented
 *    one — NOT OpenRouter's, which differs (e.g. OpenRouter lists glm-5.1 at
 *    202752, but z.ai documents 200K). The catalog is authoritative even for
 *    models OpenRouter also lists (`glm-5.2` ships there as `z-ai/glm-5.2` —
 *    it appeared after this catalog was written). Keyless requests
 *    fall through to OpenRouter and are capped from the OpenRouter cache
 *    instead (gateway validation gates on the z.ai key; the runtime resolver
 *    gates on the effective provider).
 *
 *    Values are z.ai's own documented `Context Length` capability-card numbers
 *    (docs.z.ai/guides/llm/<model>), read as decimal for consistency: "200K" →
 *    200_000, "128K" → 128_000, "1M" → 1_000_000. Decimal (not binary 131_072
 *    etc.) is the right convention here — z.ai's displayed figure is itself a
 *    rounded-down label (OpenRouter's card for glm-5.1 is 202752, z.ai shows
 *    "200K"), so the decimal reading sits at or below the real served limit,
 *    which is the safe direction for a cap. glm-5/5.1/5-turbo/4.7 = 200K,
 *    glm-5.2/5.3/5.3-flash/5.4 = 1M. (z.ai documents 128K max output for the
 *    GLM-5 family and 5-turbo — output headroom the cap formula reserves
 *    automatically; recorded here so the next audit has it.)
 *
 * Source of truth for membership: docs.z.ai/devpack/overview, except glm-5.4,
 * whose membership comes from the plan's /models listing. Source of truth for
 * context lengths + docs URLs: the per-model pages under docs.z.ai/guides/llm
 * (indexed in docs.z.ai/llms.txt). glm-5.4's context length and capabilities
 * come from live measurement against the plan, not a docs page (TASK-1516).
 * Keys must stay lowercase to match the case-normalized lookups; user-typed
 * preset configs may use any case so callers normalize before lookup.
 */
// `released` (ISO date) is only consumed for z.ai-EXCLUSIVE models: it becomes
// the synthetic catalog entry's `created` so `/models` can sort them by recency.
// Models that also live on OpenRouter take OpenRouter's `created` via the merge,
// so `released` is optional and only worth setting for z.ai-only entries.
// Modality flags are OPTIONAL and omitted = false (text-only). glm-5.3-flash
// and glm-5.4 set one (`supportsVision`); every other member is text-only and
// omits them all. `zaiCodingPlanModelCapabilities` reads them
// with `?? false`.
//
// `thinkingOff` records how far a `thinking: 'off'` request is actually honored
// by each model, so save-time validation can warn instead of silently promising
// a knob the provider ignores. Each entry's comment states its calibration —
// live-probed against the model, or read from z.ai's documentation only.
/**
 * Shared by every GLM-5.x entry below: z.ai documents the 5.x family as
 * auto-determining whether to think, and glm-5.2 was measured still returning
 * reasoning tokens on a `disabled` request.
 */
const GLM_5X_THINKING_OFF: ZaiThinkingOffSupport = 'best-effort';

const ZAI_MODEL_CATALOG: Readonly<
  Record<
    string,
    {
      docsUrl: string;
      contextLength: number;
      released?: string;
      supportsVision?: boolean;
      supportsImageGeneration?: boolean;
      supportsAudioInput?: boolean;
      supportsAudioOutput?: boolean;
      thinkingOff?: ZaiThinkingOffSupport;
    }
  >
> = {
  // GLM-5.x siblings: doc-read only (z.ai documents the 5.x family as
  // auto-determining whether to think), calibrated by the glm-5.2 measurement
  // below. Not individually probed.
  'glm-5': {
    docsUrl: 'https://docs.z.ai/guides/llm/glm-5',
    contextLength: 200_000,
    thinkingOff: GLM_5X_THINKING_OFF,
  },
  'glm-5.1': {
    docsUrl: 'https://docs.z.ai/guides/llm/glm-5.1',
    contextLength: 200_000,
    thinkingOff: GLM_5X_THINKING_OFF,
  },
  // glm-5.2 is z.ai's flagship; OpenRouter also lists it (as `z-ai/glm-5.2`),
  // so the merge takes OpenRouter's `created`, leaving `released` here inert
  // for recency-sorting — kept as the documented z.ai date should the
  // OpenRouter listing ever disappear. This catalog remains the z.ai-direct
  // source for context length. The docs URL follows z.ai's established
  // per-model pattern.
  // `thinkingOff: 'best-effort'` here is MEASURED: a live request with thinking
  // disabled still came back carrying reasoning tokens.
  'glm-5.2': {
    docsUrl: 'https://docs.z.ai/guides/llm/glm-5.2',
    contextLength: 1_000_000,
    released: '2026-06-13',
    thinkingOff: GLM_5X_THINKING_OFF,
  },
  // OpenRouter lists glm-5.3, so the merge takes its `created` and `released`
  // stays inert-but-kept, as with glm-5.2. `thinkingOff` is MEASURED directly
  // (unlike the doc-read 5/5.1/5-turbo siblings): a live request with thinking
  // disabled still returned reasoning tokens.
  'glm-5.3': {
    docsUrl: 'https://docs.z.ai/guides/llm/glm-5.3',
    contextLength: 1_000_000,
    released: '2026-08-14',
    thinkingOff: GLM_5X_THINKING_OFF,
  },
  // The catalog's first VISION-capable member: z.ai documents native
  // multimodal input (image_url content blocks, plus video/file input) and
  // docks the model's page under guides/vlm/ rather than guides/llm/ — the
  // variant-docking drift the explicit docsUrl field exists to absorb.
  // Context is "1M-token context window"; the non-vision generation
  // parameters match glm-5.3's per z.ai's card. OpenRouter listed it at
  // launch (no 5.3-style stagger), so the merge takes OpenRouter's `created`
  // and `released` stays inert-but-kept, as with glm-5.2. `thinkingOff` is
  // doc-read family calibration, not probed against this model.
  // A NEW vision member also adds its entry to ai-worker's
  // VISION_MODEL_PATTERNS — the degraded-mode (Redis-outage) mirror of this
  // flag; the parity block in modelCapabilityPatterns.test.ts fails on a miss.
  'glm-5.3-flash': {
    docsUrl: 'https://docs.z.ai/guides/vlm/glm-5.3-flash',
    contextLength: 1_000_000,
    released: '2026-08-26',
    supportsVision: true,
    thinkingOff: GLM_5X_THINKING_OFF,
  },
  // glm-5.4 has no OpenRouter listing, so `released` is live here and feeds
  // the /models recency sort. The docsUrl is an unverified guess at z.ai's
  // per-model pattern, and it may move to guides/vlm/ like glm-5.3-flash;
  // TASK-1516 sets the live one.
  // Context, vision and thinkingOff were each probed live against the model:
  // a 999,996-token prompt (max_tokens 5) was accepted and one near 1.05M was
  // refused, so the 1_000_000 cap is measured, not documented. An image_url
  // block was accepted, where text-only glm-5.3 rejects the same request.
  // thinkingOff is MEASURED: a request with thinking disabled still returned
  // reasoning tokens. As a vision member it pairs with ai-worker's
  // VISION_MODEL_PATTERNS.
  'glm-5.4': {
    docsUrl: 'https://docs.z.ai/guides/llm/glm-5.4',
    contextLength: 1_000_000,
    released: '2026-11-23',
    supportsVision: true,
    thinkingOff: GLM_5X_THINKING_OFF,
  },
  'glm-5-turbo': {
    docsUrl: 'https://docs.z.ai/guides/llm/glm-5-turbo',
    contextLength: 200_000,
    thinkingOff: GLM_5X_THINKING_OFF,
  },
  // `thinkingOff: 'unsupported'` is doc-read only — z.ai's documentation
  // describes this model's thinking as compulsory. Not probed against the live
  // model, so treat it as z.ai's claim rather than a measurement.
  'glm-4.7': {
    docsUrl: 'https://docs.z.ai/guides/llm/glm-4.7',
    contextLength: 200_000,
    thinkingOff: 'unsupported',
  },
};

/**
 * Prefix that marks an OpenRouter model as belonging to the z.ai namespace
 * (e.g. `z-ai/glm-5`). Both runtime routing (`ProviderRouter`) and config
 * validation key off this prefix to decide whether a model is a z.ai
 * coding-plan candidate — the `provider` field is not present in the
 * llm-config request schemas, so the prefix is the only signal available at
 * validation time.
 */
export const ZAI_MODEL_PREFIX = 'z-ai/';

/**
 * Fallback URL for z.ai-coding requests where the model name isn't in the
 * catalog (defensive — should never fire for promoted routes since promotion
 * itself requires catalog membership, but covers ConversationalRAGService
 * receiving a stale/manual `provider: 'zai-coding'` config). Points to the
 * coding-plan overview page so the user at least lands somewhere meaningful.
 */
const ZAI_CODING_OVERVIEW_URL = 'https://docs.z.ai/devpack/overview';

/**
 * Case-normalize a model id and strip an optional `z-ai/` prefix, yielding the
 * bare catalog form. Every z.ai catalog accessor here needs the same tolerance
 * — preset configs are user-typed strings that may arrive in any case and in
 * either the routable slug form (`z-ai/glm-5`) or the bare form (`glm-5`) —
 * and the footer builder needs it to tell a route change from a model change.
 *
 * The prefix is stripped only from the FRONT, so a model whose bare name
 * merely contains `z-ai/` is untouched.
 */
export function stripZaiPrefix(model: string): string {
  const lower = model.toLowerCase();
  return lower.startsWith(ZAI_MODEL_PREFIX) ? lower.slice(ZAI_MODEL_PREFIX.length) : lower;
}

/**
 * Strip an optional `z-ai/` prefix for the id sent ON THE WIRE to z.ai's
 * chat-completion API. Detection is case-insensitive, but unlike
 * `stripZaiPrefix` the output is CASE-PRESERVING — the slice comes off the
 * ORIGINAL string, not a lowercased copy. `stripZaiPrefix` normalizes to
 * lowercase for catalog-key lookup (`ZAI_MODEL_CATALOG` keys are all
 * lowercase); reusing it here would change the case of the id actually sent
 * to z.ai.
 *
 * Whether z.ai's model codes are case-sensitive is UNVERIFIED — no probe has
 * been run against the live API. Preserving case is the conservative choice:
 * a wrong wire-sent id is exactly the 400
 * `{"code":"1214","message":"modelCode: does not exist"}` this exists to
 * avoid, and lowercasing an id z.ai actually expects mixed-case for would
 * reproduce that failure. This function does not assert z.ai's
 * case-sensitivity either way.
 */
export function toZaiWireModelId(model: string): string {
  return model.toLowerCase().startsWith(ZAI_MODEL_PREFIX)
    ? model.slice(ZAI_MODEL_PREFIX.length)
    : model;
}

/**
 * Return the OpenRouter model id a `zai-coding` config falls through to when
 * the user has no z.ai key (`glm-5` → `z-ai/glm-5`).
 *
 * Double-prefix guard: when a preset configures `provider: 'zai-coding'` with
 * an already-namespaced model like `z-ai/glm-4.7`, concatenating would produce
 * `z-ai/z-ai/glm-4.7` and fail at the API, so an already-prefixed id is
 * returned unchanged. The prefix check is case-sensitive (`startsWith`, not
 * lowercased), matching current routing.
 */
export function toZaiOpenRouterFallthroughId(model: string): string {
  return model.startsWith(ZAI_MODEL_PREFIX) ? model : `${ZAI_MODEL_PREFIX}${model}`;
}

/**
 * Membership check for the z.ai coding-plan catalog. Case-normalizes the
 * input and strips an optional `z-ai/` prefix — preset configs are user-typed
 * strings that may use any case and either the routable slug (`z-ai/glm-5`)
 * or the bare catalog form (`glm-5`), same tolerance as every other catalog
 * accessor in this file.
 */
export function isZaiCodingPlanModel(model: string): boolean {
  const bare = stripZaiPrefix(model);
  return bare in ZAI_MODEL_CATALOG;
}

/**
 * Look up a z.ai coding-plan model's context length from the catalog, in
 * tokens. Strips an optional `z-ai/` prefix (validation and runtime both pass
 * the prefixed form `z-ai/glm-5`, while ProviderRouter promotes to the bare
 * `glm-5`) and case-normalizes before lookup. Returns `null` for any model not
 * in the catalog — callers treat that as "not a z.ai coding-plan model" and
 * fall back to their OpenRouter-based context source.
 *
 * This is the cap source for z.ai-only models (e.g. `glm-5.2`) that never
 * appear in the OpenRouter model cache: without it they'd be saved and run
 * with no context-window clamp.
 */
export function getZaiCodingPlanContextLength(model: string): number | null {
  const bare = stripZaiPrefix(model);
  return ZAI_MODEL_CATALOG[bare]?.contextLength ?? null;
}

/** One z.ai coding-plan model with its catalog metadata. */
export interface ZaiCodingPlanModelInfo {
  /** Bare catalog key, e.g. `glm-5.2` (no `z-ai/` prefix). */
  model: string;
  docsUrl: string;
  contextLength: number;
  /** ISO release date; only set for z.ai-exclusive models (see catalog comment). */
  released?: string;
  // Modality capabilities. Each is OPTIONAL: omitted = false (text-only). Set a
  // field per-model only when a z.ai model gains that capability. Read these via
  // `zaiCodingPlanModelCapabilities()`, which normalizes undefined → false;
  // direct field access sees `undefined`, not `false`.
  /** Accepts image input (vision). Omitted = false. */
  supportsVision?: boolean;
  /** Produces image output. Omitted = false. */
  supportsImageGeneration?: boolean;
  /** Accepts audio input. Omitted = false. */
  supportsAudioInput?: boolean;
  /** Produces audio output. Omitted = false. */
  supportsAudioOutput?: boolean;
  /** How far a "disable thinking" request is honored. Omitted = no data. */
  thinkingOff?: ZaiThinkingOffSupport;
}

/**
 * Look up how far a z.ai coding-plan model honors a request to disable extended
 * thinking. Same lookup contract as {@link getZaiCodingPlanContextLength}
 * (optional `z-ai/` prefix, case-normalized). Returns `undefined` for a model
 * outside the catalog, and for a catalog member carrying no `thinkingOff` data.
 *
 * Read this directly — rather than through {@link zaiCodingPlanModelCapabilities}
 * — when the answer must hold regardless of which provider ends up serving the
 * model. A GLM listed on OpenRouter resolves its capabilities from OpenRouter,
 * which knows nothing about z.ai's thinking semantics, yet the same model still
 * routes z.ai-direct for any user holding a z.ai coding key.
 */
export function zaiThinkingOffSupport(model: string): ZaiThinkingOffSupport | undefined {
  const bare = stripZaiPrefix(model);
  return ZAI_MODEL_CATALOG[bare]?.thinkingOff;
}

/**
 * Resolve a z.ai coding-plan model's modality capabilities into the unified,
 * provider-agnostic {@link ModelCapabilities} shape. Strips an optional `z-ai/`
 * prefix and case-normalizes (same lookup contract as
 * {@link getZaiCodingPlanContextLength}). Returns `null` for any model not in
 * the catalog — callers treat that as "not a z.ai coding-plan model."
 *
 * The catalog's modality flags are optional and read as `false` when omitted,
 * so a member that declares nothing fails closed — a `kind='vision'` config on
 * it resolves to no confirmed vision support. A member that DOES declare the
 * flag resolves to it: glm-5.3-flash and glm-5.4 set `supportsVision`, so a
 * `kind='vision'` config on either passes.
 */
export function zaiCodingPlanModelCapabilities(model: string): ModelCapabilities | null {
  const bare = stripZaiPrefix(model);
  const entry = ZAI_MODEL_CATALOG[bare];
  if (entry === undefined) {
    return null;
  }
  return {
    supportsVision: entry.supportsVision ?? false,
    supportsImageGeneration: entry.supportsImageGeneration ?? false,
    supportsAudioInput: entry.supportsAudioInput ?? false,
    supportsAudioOutput: entry.supportsAudioOutput ?? false,
    contextLength: entry.contextLength,
    // Every model in this catalog is a GLM reasoning model, so reasoning
    // parameters are always accepted — what varies between them is only how far
    // a request to turn thinking OFF is honored, which `thinkingOff` carries.
    supportsReasoning: true,
    thinkingOff: entry.thinkingOff,
    source: 'zai',
  };
}

/**
 * The full z.ai coding-plan lineup, for surfaces that enumerate the catalog
 * rather than look up a single model — notably the `/models` browser, which
 * merges these into the OpenRouter list so z.ai-only models (e.g. `glm-5.2`,
 * never present in the OpenRouter cache) are still discoverable. Returns bare
 * catalog keys; prefix with `ZAI_MODEL_PREFIX` for the routable slug form.
 */
export function listZaiCodingPlanModels(): ZaiCodingPlanModelInfo[] {
  return Object.entries(ZAI_MODEL_CATALOG).map(([model, meta]) => ({ model, ...meta }));
}

/**
 * Build a model-info URL for the response footer based on which provider
 * was actually used. For z.ai-coding direct routes, link to z.ai's docs
 * page for the model; for OpenRouter (including z.ai fallthrough
 * where ProviderRouter rewrote the model to `z-ai/<model>`), link to
 * OpenRouter's model card page.
 *
 * `provider` is the *effective* provider — i.e., the one that actually
 * served the request, post-ProviderRouter — which is the value plumbed
 * through `LLMGenerationResponse.metadata.providerUsed`.
 */
export function buildModelInfoUrl(model: string, provider: string | undefined): string {
  // Compare against the enum constant rather than the bare string so future
  // renames break at compile time. AIProvider is declared further down in this
  // module; the forward reference is safe because regular TypeScript enums
  // compile to a hoisted `var` plus an IIFE initializer that runs during
  // module evaluation — by the time any consumer calls this function, the
  // enum is fully populated.
  if (provider === AIProvider.ZaiCoding) {
    // Strip the `z-ai/` namespace prefix before the catalog lookup: the catalog
    // keys are bare (`glm-5.2`), but a prefixed `z-ai/glm-5.2` can reach here
    // (e.g. an auto-promotion fallback whose model retains the prefix). Mirrors
    // `getZaiCodingPlanContextLength`'s prefix tolerance so the docs link
    // resolves instead of falling back to the generic overview page.
    const bare = stripZaiPrefix(model);
    return ZAI_MODEL_CATALOG[bare]?.docsUrl ?? ZAI_CODING_OVERVIEW_URL;
  }
  // OpenRouter (and any unknown provider — falls through to OpenRouter as
  // the historical default; ElevenLabs is voice-only and never hits this
  // path because the model footer is built from LLM responses).
  //
  // Encode each path segment individually so that `/` between namespace and
  // model name (e.g. `z-ai/glm-5.1`, `anthropic/claude-sonnet-4`) stays a
  // literal `/` — OpenRouter's path-based routing rejects %2F. Segment-internal
  // unsafe characters (spaces, brackets, etc.) still get escaped via
  // `encodeOpenRouterPathSegment`, which also handles `.`/`..` traversal
  // segments that `encodeURIComponent` would otherwise leave intact (per
  // `00-critical.md` SSRF defense-in-depth rule).
  const safePath = model.split('/').map(encodeOpenRouterPathSegment).join('/');
  return `${AI_ENDPOINTS.OPENROUTER_MODEL_CARD_URL}/${safePath}`;
}

/**
 * Encode a single segment of an OpenRouter model URL path. Wraps
 * `encodeURIComponent` with explicit handling for `.` and `..` segments —
 * `encodeURIComponent('..')` returns `..` unchanged because dot is a URL-safe
 * character, but a literal `..` segment in a path is a traversal vector. We
 * escape the dots to `%2E%2E` so the URL can't be interpreted as climbing
 * the path hierarchy.
 */
function encodeOpenRouterPathSegment(segment: string): string {
  if (segment === '.' || segment === '..') {
    return segment.replace(/\./g, '%2E');
  }
  return encodeURIComponent(segment);
}

/**
 * AI provider identifiers
 *
 * OpenRouter: LLM chat/generation (BYOK for model access)
 * ElevenLabs: Voice synthesis, cloning, and STT (BYOK for premium features)
 * ZaiCoding: z.ai Coding Plan subscription endpoint for GLM models (BYOK)
 */
export enum AIProvider {
  OpenRouter = 'openrouter',
  ElevenLabs = 'elevenlabs',
  ZaiCoding = 'zai-coding',
  /**
   * Mistral direct API. Authorizes both `/v1/audio/speech` (Voxtral TTS)
   * and `/v1/audio/transcriptions` (Voxtral STT). Same key for both endpoints — see
   * `audioProviderKeys` map shape in `ResolvedAuth`.
   */
  Mistral = 'mistral',
}

/**
 * Free Model Guest Mode Configuration
 *
 * Used when a user has no BYOK API key and the system fallback is unavailable.
 * Guest users are restricted to free-tier models only.
 */
export const GUEST_MODE = {
  /**
   * Free model suffix used by OpenRouter
   * Models ending with this suffix are free to use
   */
  FREE_MODEL_SUFFIX: ':free',
} as const;

/**
 * Check if a model ID is a free model.
 *
 * Two shapes count as free: OpenRouter models whose ID ends with ':free', and
 * the OpenRouter free-model router ('openrouter/free'), which has no suffix but
 * routes to a free model.
 *
 * @param modelId - The model ID to check (e.g., 'x-ai/grok-4.1-fast:free')
 * @returns true if the model is free
 */
export function isFreeModel(modelId: string): boolean {
  return modelId === FREE_ROUTER_MODEL || modelId.endsWith(GUEST_MODE.FREE_MODEL_SUFFIX);
}

/**
 * The ONE coding-plan model shareable with free users (the z.ai free-tier
 * piggyback). Scope is deliberately a single model — widening it is an owner
 * decision, not a config knob.
 *
 * This constant carries only the model id. Everything the piggyback's
 * capabilities depend on — context length, vision support, thinking-off
 * handling — resolves from that id through {@link ZAI_MODEL_CATALOG}, so
 * moving the piggyback is a one-line change here plus a catalog entry.
 *
 * Previously-held ids (`glm-4.5-air`, `glm-4.7`) are NOT kept as aliases. Each
 * still resolves as a distinct, PAID model on OpenRouter with no `:free`
 * variant, so recognizing one as free-tier-eligible would hand guests a
 * billable model.
 */
export const ZAI_FREE_TIER_MODEL = 'glm-5.3-flash';

/** True for the piggyback model in bare or `z-ai/`-prefixed form. */
export function isZaiFreeTierModel(modelId: string): boolean {
  return stripZaiPrefix(modelId) === ZAI_FREE_TIER_MODEL;
}

/**
 * May this model serve FREE-tier users? True OpenRouter-free models always;
 * the z.ai piggyback model too, because the guest path upgrades it to the
 * system coding-plan key when admitted and degrades to the FREE_ROUTER_MODEL
 * dynamic router otherwise — it is never billed as a paid OpenRouter model.
 * Gates the free-default preset pickers (gateway validation + autocomplete).
 */
export function isFreeTierEligibleModel(modelId: string): boolean {
  return isFreeModel(modelId) || isZaiFreeTierModel(modelId);
}

/**
 * Providers whose BYOK key authorizes LLM chat/generation. The rest of
 * `AIProvider` is voice-only — ElevenLabs (synthesis/cloning/STT) and Mistral
 * (whose key authorizes only `/v1/audio/*`) — so holding one of those keys
 * grants no chat capability whatsoever.
 *
 * This is the classification behind "does the user have a key that buys them
 * models?": guest-mode predicates key off THIS set, never off "has any active
 * key at all", or a voice-only key-holder is silently treated as a paid chat
 * user and shown models they cannot run. Add a new LLM provider here when one
 * is added to `AIProvider`.
 */
// eslint-disable-next-line @tzurot/no-singleton-export -- Intentional: immutable lookup set used as a constant (mirrors VisionProcessor's terminate-set). Exported so the classification is greppable and the exhaustiveness test in ai.test.ts can assert its membership.
export const CHAT_CAPABLE_PROVIDERS: ReadonlySet<AIProvider> = new Set([
  AIProvider.OpenRouter,
  AIProvider.ZaiCoding,
]);

/** True when `provider` serves LLM chat/generation (see {@link CHAT_CAPABLE_PROVIDERS}). */
export function isChatCapableProvider(provider: AIProvider | string): boolean {
  return CHAT_CAPABLE_PROVIDERS.has(provider as AIProvider);
}

/**
 * True when the wallet holds at least one ACTIVE chat-capable key — the
 * canonical "not a guest" predicate for chat/preset UI. An ElevenLabs- or
 * Mistral-only wallet is a guest here, because neither key can serve a
 * generation.
 *
 * The parameter is structural (not `WalletKey`) so `constants/` stays free of
 * a `schemas/` dependency while wallet responses still satisfy it.
 */
export function hasActiveChatCapableKey(
  keys: readonly { provider: AIProvider | string; isActive: boolean }[]
): boolean {
  return keys.some(key => key.isActive === true && isChatCapableProvider(key.provider));
}

/**
 * May this model serve THIS user for free? Guests (no active key) get the
 * conditionally-free piggyback model — admission decides at runtime and a
 * denial degrades to the free router — so it presents as free to them.
 * Key-holders are billed on their own key (OpenRouter or z.ai coding plan),
 * so only literally-free models qualify. Use this for audience-facing
 * presentation (badges, counts, filters); use isFreeTierEligibleModel for
 * pure eligibility gates and isFreeModel for system-key runtime checks.
 */
export function isFreeModelForUser(modelId: string, isGuestMode: boolean): boolean {
  return isGuestMode ? isFreeTierEligibleModel(modelId) : isFreeModel(modelId);
}
