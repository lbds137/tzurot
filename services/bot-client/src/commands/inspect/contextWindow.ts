/**
 * Context-window helper for /inspect views.
 */

import type { DiagnosticTokenBudget } from '@tzurot/common-types/types/diagnostic';

/**
 * Return the recorded context window size when it is a finite number above 0,
 * or `undefined` when unknown (0, negative, non-finite, or null/missing in
 * stored JSON payloads).
 */
export function knownContextWindow(tokenBudget: DiagnosticTokenBudget): number | undefined {
  const size: unknown = tokenBudget.contextWindowSize;
  return typeof size === 'number' && Number.isFinite(size) && size > 0 ? size : undefined;
}
