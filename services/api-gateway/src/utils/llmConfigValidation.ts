/**
 * LLM Config Validation Helpers
 *
 * Shared logic for the model-id + context-window validation step used by both
 * admin and user LLM config create/update routes.
 *
 * Collapses four call sites across two files (admin/llm-config.ts,
 * user/llm-config.ts) that previously duplicated the validate-and-error-respond
 * pattern, including the subtle "fetch current model as fallback" logic used
 * only on update paths.
 *
 * Deliberately scoped: does NOT bundle the preceding Zod `safeParse + sendZodError`
 * step. The two routes use different schemas (`LlmConfigCreateSchema` vs
 * `LlmConfigUpdateSchema`), and the parse idiom is a clean 3-liner that's better
 * left at each call site.
 */

import type { Response } from 'express';
import { MODEL_SLOT_LABELS } from '@tzurot/common-types/constants/ai';
import {
  safeValidateAdvancedParams,
  type ThinkingLevel,
} from '@tzurot/common-types/schemas/llmAdvancedParams';
import { collectThinkingWarnings } from './thinkingValidation.js';
import { sendError } from './responseHelpers.js';
import { ErrorResponses } from './errorResponses.js';
import { validateModelAndContextWindow } from './modelValidation.js';
import { ModelCapabilityService } from '../services/ModelCapabilityService.js';
import type { OpenRouterModelCache } from '../services/OpenRouterModelCache.js';
import type { LlmConfigService } from '../services/LlmConfigService.js';

/**
 * Options for validating the model/contextWindow fields of an LLM config body.
 *
 * The `fallback` property distinguishes create from update semantics:
 *
 * - **Create path**: omit `fallback`. The helper forwards `body.model` directly
 *   to `validateModelAndContextWindow`, which handles an undefined model
 *   gracefully (skips model-specific checks and returns no error). So a create
 *   body without `model` is valid — validation simply has nothing to verify
 *   about the model in that case. Same goes for `modelCache: undefined`.
 * - **Update path**: pass `fallback: { service, configId }`. Validation skips
 *   entirely when neither `body.model` nor `body.contextWindowTokens` is present
 *   (no-op edit). If only `body.contextWindowTokens` is provided, the helper
 *   fetches the current config's model from `service` and validates the new
 *   context window against it.
 */
export interface ValidateLlmConfigModelFieldsOptions {
  res: Response;
  /**
   * OpenRouter model cache used to look up context-window caps.
   *
   * **Accepting `undefined` is intentional**: the underlying
   * `validateModelAndContextWindow` gracefully skips all validation when the
   * cache is absent (e.g., in local dev without an OpenRouter API key, or in
   * tests that construct routes without a cache). Callers should pass through
   * whatever cache reference they have without a pre-check.
   */
  modelCache: OpenRouterModelCache | undefined;
  body: {
    model?: string;
    contextWindowTokens?: number;
    /**
     * The advanced-params patch, read only for its `thinking` level. When the
     * patch carries this object at all, its contents REPLACE the stored params
     * (absent `thinking` inside it means the level is removed); only a patch
     * with no `advancedParameters` key leaves the stored level in place, and
     * only then does the update path fall back to the stored row's.
     */
    advancedParameters?: { thinking?: ThinkingLevel };
  };
  /**
   * Whether the saving user has an active z.ai-coding API key. Gates the z.ai
   * catalog validation path in `validateModelAndContextWindow`: a user with a
   * key gets `z-ai/<model>` requests promoted to z.ai-direct at runtime, so
   * the model must be validated against z.ai's catalog (not OpenRouter). Admin
   * /global configs pass `true` (any user with a key can use the preset; users
   * without one fall through to OpenRouter at runtime). Defaults to `false`.
   */
  hasZaiCodingKey?: boolean;
  /**
   * Only present on update-path calls. Lets the helper fetch the current
   * model if the update body omits `model` but changes `contextWindowTokens`.
   */
  fallback?: {
    service: LlmConfigService;
    configId: string;
  };
}

/** The post-save model and thinking level, whether patched or inherited. */
interface EffectiveConfigFields {
  model: string | undefined;
  thinking: ThinkingLevel | undefined;
}

/**
 * Resolve the effective post-save model and thinking level: each takes the
 * body's value when the body sets one, otherwise the stored row's — so a
 * context-only edit still validates against a known model, and a model-only
 * edit still warns about the thinking level the config will keep carrying.
 *
 * At most ONE row fetch, shared by both fields, and only when the update path
 * actually needs a fallback for one of them.
 */
async function resolveEffectiveFields(
  opts: ValidateLlmConfigModelFieldsOptions
): Promise<EffectiveConfigFields> {
  const { body, fallback } = opts;
  // LlmConfigService.update REPLACES the advancedParameters JSONB wholesale
  // whenever the patch carries it, so the stored row's thinking level survives
  // the save ONLY when the patch leaves the object untouched. A params patch
  // without a thinking key REMOVES the level — coalescing to the stored value
  // there would warn about a setting the save just deleted.
  const patchesParams = body.advancedParameters !== undefined;
  const bodyThinking = body.advancedParameters?.thinking;

  if (fallback === undefined || (body.model !== undefined && patchesParams)) {
    return { model: body.model, thinking: bodyThinking };
  }

  // If the row doesn't exist, both fields resolve undefined and validation is
  // skipped — which is harmless: the update route's own fetch returns a clean
  // 404 right after. We deliberately don't 404 here; existence is the route's
  // concern.
  const current = await fallback.service.getById(fallback.configId);
  return {
    model: body.model ?? current?.model,
    thinking: patchesParams
      ? bodyThinking
      : safeValidateAdvancedParams(current?.advancedParameters)?.thinking,
  };
}

const BOTH_SLOT_CHAT_HINT = ` To pin this preset for chat only, retry with slot ${MODEL_SLOT_LABELS.text}.`;

/**
 * Vision capability gate — fail closed. A vision-slot model MUST be confirmed
 * vision-capable; the prod failure the epic targeted was a vision slot silently
 * pointing at a text-only model (→ no image description → the LLM improvises).
 * On failure sends a 400 and returns false; returns true when the model is
 * confirmed vision-capable.
 *
 * THE gate for vision-ness: every slot-setting route (user/personality vision-slot
 * overrides, admin default pointers) runs this same capability check — a config's
 * model must be confirmed vision-capable before it can occupy a vision slot,
 * regardless of which endpoint does the slotting.
 *
 * Callers pass `retryWithChatHint` on both-slot saves (`slot === 'both'`), where a
 * vision-slot rejection may be a chat intent — the 400 then suggests retrying with
 * the chat slot; omit it where only the vision slot is in play.
 */
export async function ensureVisionCapableModel(
  res: Response,
  modelCache: OpenRouterModelCache | undefined,
  model: string,
  options?: { retryWithChatHint?: boolean }
): Promise<boolean> {
  // Built per call on purpose: ModelCapabilityService is a stateless wrapper over
  // the (shared-by-reference) modelCache, so construction is free. Each gate site
  // (create/update validation + the user/personality/admin slot setters) checks a
  // single model once per request — no loop — so there's nothing to amortise by
  // threading a shared instance through every caller. The LIST handler keeps one
  // instance only because it resolves N rows in a loop.
  const hint = options?.retryWithChatHint === true ? BOTH_SLOT_CHAT_HINT : '';
  const capabilities = await new ModelCapabilityService(modelCache).resolve(model);
  if (capabilities === null) {
    // `resolve()` returns the same null whether the catalog lists no such model
    // or the catalog could not be reached, so the message must not assert
    // either cause — claiming "it isn't in the catalog" during an outage sends
    // the user hunting a replacement for a model that is perfectly fine.
    sendError(
      res,
      ErrorResponses.validationError(
        `Couldn't confirm '${model}' supports image input (vision) — it is either absent from ` +
          `the model catalog or the catalog is temporarily unreachable. Choose a known ` +
          `vision-capable model, or try again shortly.${hint}`
      )
    );
    return false;
  }
  if (!capabilities.supportsVision) {
    sendError(
      res,
      ErrorResponses.validationError(
        `Model '${model}' doesn't support image input (vision). Choose a vision-capable model for a vision preset.${hint}`
      )
    );
    return false;
  }
  return true;
}

/** Outcome of the model/context-window/thinking validation pass. */
export interface LlmConfigFieldValidation {
  /**
   * `false` means an error response (400, or 503 on a catalog outage) has
   * already been sent and the route must return.
   */
  ok: boolean;
  /**
   * Advisory notes for a save that succeeded. Always empty when `ok` is
   * `false` — an error response carries no warnings.
   */
  warnings: string[];
}

/**
 * Validate `body.model` + `body.contextWindowTokens` against the OpenRouter
 * model cache, handling both create and update paths, and collect non-blocking
 * warnings about the effective `thinking` level.
 *
 * On failure, sends an error response and returns `ok: false` — a 503 when
 * the model catalog was unreachable, a 400 validation error otherwise.
 * On success (or skipped validation), returns `ok: true` plus any warnings.
 */
export async function validateLlmConfigModelFields(
  opts: ValidateLlmConfigModelFieldsOptions
): Promise<LlmConfigFieldValidation> {
  const { res, modelCache, body, fallback, hasZaiCodingKey = false } = opts;

  // Update path: skip entirely when the patch touches none of the fields this
  // helper reasons about. `advancedParameters` is in the list because a
  // thinking-only patch changes what the config asks the model for, even though
  // it moves neither the model nor the context window.
  if (
    fallback !== undefined &&
    body.model === undefined &&
    body.contextWindowTokens === undefined &&
    body.advancedParameters === undefined
  ) {
    return { ok: true, warnings: [] };
  }

  const effective = await resolveEffectiveFields(opts);

  // Hard validation runs only when the patch actually touches a model field.
  // A params-only update (thinking/temperature/...) previously skipped model
  // validation entirely, and must not acquire a NEW way to REJECT on catalog
  // state (400 or 503) it isn't editing — an unreachable catalog or a since-delisted stored
  // model would otherwise reject a save that changes neither. Warning
  // collection below still runs; it fail-quiets on an unresolvable model.
  const touchesModelFields =
    fallback === undefined || body.model !== undefined || body.contextWindowTokens !== undefined;
  if (touchesModelFields) {
    const result = await validateModelAndContextWindow(
      modelCache,
      effective.model,
      body.contextWindowTokens,
      hasZaiCodingKey
    );

    if (result.error !== undefined) {
      // A catalog outage is a server-side condition, not a bad value the user
      // typed — it maps to 503 so clients can tell "try again shortly" apart
      // from "fix your input". Every other rejection keeps its 400.
      sendError(
        res,
        result.catalogUnavailable === true
          ? ErrorResponses.serviceUnavailable(result.error)
          : ErrorResponses.validationError(result.error)
      );
      return { ok: false, warnings: [] };
    }
  }

  // Warning collection runs only past the error gate, so a rejected save never
  // carries advisory noise alongside its 400 or 503.
  const capabilities =
    effective.model === undefined
      ? null
      : await new ModelCapabilityService(modelCache).resolve(effective.model);

  return {
    ok: true,
    warnings: collectThinkingWarnings({
      thinking: effective.thinking,
      model: effective.model,
      capabilities,
    }),
  };
}
