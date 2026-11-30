/**
 * Per-attempt decision for the OpenRouter provider-routing opt-out.
 *
 * The user's opt-out is a user-level fact (one flag on their own OpenRouter
 * key), but a request only honors it when that exact key carries the call:
 * the attempt's key provenance is the user's own, and the provider the built
 * config routes to is OpenRouter. System-key, guest, z.ai-direct and every
 * other attempt keep today's pinned routing, whatever the flag says. A leaf
 * module (no service imports) so both the conversation path and the vision
 * path share one decision.
 */

import { AIProvider } from '@tzurot/common-types/constants/ai';
import type { KeyProvenance } from '../effectiveTier.js';

/** Inputs for one attempt's opt-out decision. */
export interface ProviderRoutingOptOutInput {
  /** The user-level opt-out flag (`false` when unknown). */
  providerRoutingOptOut: boolean;
  /** Origin of the key carrying THIS attempt. */
  keyProvenance: KeyProvenance;
  /** Provider the BUILT config routes this attempt to. */
  provider: AIProvider | undefined;
}

/**
 * Whether this attempt's request should omit the pinned `provider` routing
 * block: the flag is set, the user's own key carries the call, and the call
 * goes to OpenRouter.
 */
export function shouldSkipProviderRouting(input: ProviderRoutingOptOutInput): boolean {
  return (
    input.providerRoutingOptOut &&
    input.keyProvenance === 'user' &&
    input.provider === AIProvider.OpenRouter
  );
}

/**
 * The `ModelConfig` fields for this attempt. Returns `{}` when routing stays
 * pinned, so spreading it leaves the config (and its cache key) untouched.
 */
export function providerRoutingFields(input: ProviderRoutingOptOutInput): {
  skipProviderRouting?: true;
} {
  return shouldSkipProviderRouting(input) ? { skipProviderRouting: true } : {};
}
