import { describe, it, expect } from 'vitest';
import { accumulateUsageLog, type UsageTotalsTarget } from './usageAggregation.js';

function createEmptyTotals(): UsageTotalsTarget {
  return {
    totalTokensIn: 0,
    totalTokensOut: 0,
    totalTokens: 0,
    byProvider: {},
    byModel: {},
    byRequestType: {},
  };
}

describe('accumulateUsageLog', () => {
  it('accumulates totals and provider/model/requestType breakdowns', () => {
    const stats = createEmptyTotals();

    accumulateUsageLog(stats, {
      provider: 'openrouter',
      model: 'z-ai/glm-5.3-flash',
      tokensIn: 100,
      tokensOut: 50,
      requestType: 'chat',
    });
    accumulateUsageLog(stats, {
      provider: 'openrouter',
      model: 'z-ai/glm-5.3-flash',
      tokensIn: 200,
      tokensOut: 75,
      requestType: 'chat',
    });

    expect(stats.totalTokensIn).toBe(300);
    expect(stats.totalTokensOut).toBe(125);
    expect(stats.totalTokens).toBe(425);
    expect(stats.byProvider.openrouter).toEqual({
      requests: 2,
      tokensIn: 300,
      tokensOut: 125,
    });
    expect(stats.byModel['z-ai/glm-5.3-flash']).toEqual({
      requests: 2,
      tokensIn: 300,
      tokensOut: 125,
    });
    expect(stats.byRequestType.chat).toEqual({
      requests: 2,
      tokensIn: 300,
      tokensOut: 125,
    });
  });

  it('keeps exact provider slugs distinct across OpenRouter, :free, and direct routes', () => {
    const stats = createEmptyTotals();

    accumulateUsageLog(stats, {
      provider: 'openrouter',
      model: 'z-ai/glm-5.3-flash',
      tokensIn: 10,
      tokensOut: 5,
      requestType: 'chat',
    });
    accumulateUsageLog(stats, {
      provider: 'zai',
      model: 'glm-5.3-flash',
      tokensIn: 20,
      tokensOut: 10,
      requestType: 'chat',
    });
    accumulateUsageLog(stats, {
      provider: 'openrouter',
      model: 'google/gemma-3-27b:free',
      tokensIn: 30,
      tokensOut: 15,
      requestType: 'chat',
    });

    expect(Object.keys(stats.byModel)).toEqual([
      'z-ai/glm-5.3-flash',
      'glm-5.3-flash',
      'google/gemma-3-27b:free',
    ]);
  });
});
