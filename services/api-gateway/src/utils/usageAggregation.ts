/**
 * Shared usage log aggregation helper for /admin/usage and /user/usage routes.
 */

import type { UsageStats } from '@tzurot/common-types/schemas/api/usage';

type UsageBreakdown = UsageStats['byModel'][string];

export type UsageTotalsTarget = Pick<
  UsageStats,
  'totalTokensIn' | 'totalTokensOut' | 'totalTokens' | 'byProvider' | 'byModel' | 'byRequestType'
>;

export interface UsageLogEntry {
  provider: string;
  model: string;
  tokensIn: number;
  tokensOut: number;
  requestType: string;
}

function addToBucket(
  buckets: Record<string, UsageBreakdown>,
  key: string,
  tokensIn: number,
  tokensOut: number
): void {
  const bucket = (buckets[key] ??= { requests: 0, tokensIn: 0, tokensOut: 0 });
  bucket.requests++;
  bucket.tokensIn += tokensIn;
  bucket.tokensOut += tokensOut;
}

/**
 * Accumulate one usage log entry into aggregate totals and breakdowns.
 *
 * `byModel` is keyed by the exact provider slug so OpenRouter (with vendor
 * prefix, e.g. `z-ai/glm-5.3-flash`) and z.ai-direct (bare slug, e.g.
 * `glm-5.3-flash`) stay distinct.
 */
export function accumulateUsageLog(stats: UsageTotalsTarget, log: UsageLogEntry): void {
  stats.totalTokensIn += log.tokensIn;
  stats.totalTokensOut += log.tokensOut;
  stats.totalTokens += log.tokensIn + log.tokensOut;

  addToBucket(stats.byProvider, log.provider, log.tokensIn, log.tokensOut);
  addToBucket(stats.byModel, log.model, log.tokensIn, log.tokensOut);
  addToBucket(stats.byRequestType, log.requestType, log.tokensIn, log.tokensOut);
}
