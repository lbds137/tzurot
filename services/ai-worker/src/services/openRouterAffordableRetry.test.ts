/**
 * Tests for openRouterAffordableRetry
 *
 * Direct unit coverage of `clampThinkingForBudget`. The retry flow itself
 * (402 classification, the capped re-invoke, credit-exhaustion demotion) is
 * pinned through `invokeModelAndClean` in `modelInvocation.test.ts`, which is
 * the seam that wires these helpers.
 */

import { describe, it, expect } from 'vitest';
import { AI_DEFAULTS } from '@tzurot/common-types/constants/ai';
import type { ThinkingLevel } from '@tzurot/common-types/schemas/llmAdvancedParams';
import { clampThinkingForBudget } from './openRouterAffordableRetry.js';

const CAPS = AI_DEFAULTS.REASONING_MODEL_MAX_TOKENS;

describe('clampThinkingForBudget', () => {
  it("keeps 'off' as 'off' regardless of budget", () => {
    expect(clampThinkingForBudget('off', CAPS.max, true)).toBe('off');
    expect(clampThinkingForBudget('off', CAPS.minimal - 1, false)).toBe('off');
  });

  it('keeps an unset level unset on a non-reasoning model', () => {
    expect(clampThinkingForBudget(undefined, CAPS.max, false)).toBeUndefined();
    expect(clampThinkingForBudget(undefined, CAPS.minimal - 1, false)).toBeUndefined();
  });

  it("clamps an unset level on a reasoning model to 'medium' when the budget covers the medium cap", () => {
    expect(clampThinkingForBudget(undefined, CAPS.medium, true)).toBe('medium');
  });

  it("never raises an unset level on a reasoning model above 'medium'", () => {
    expect(clampThinkingForBudget(undefined, CAPS.max, true)).toBe('medium');
  });

  it("lowers 'high' to 'low' when the budget equals the low cap", () => {
    expect(clampThinkingForBudget('high', CAPS.low, true)).toBe('low');
  });

  it('keeps the configured level when the budget covers its cap exactly', () => {
    expect(clampThinkingForBudget('high', CAPS.high, true)).toBe('high');
  });

  it.each<ThinkingLevel>(['max', 'xhigh', 'high', 'medium', 'low', 'minimal'])(
    "turns '%s' off when the budget is below the minimal cap",
    level => {
      expect(clampThinkingForBudget(level, CAPS.minimal - 1, true)).toBe('off');
    }
  );

  it('turns an unset level on a reasoning model off when the budget is below the minimal cap', () => {
    expect(clampThinkingForBudget(undefined, CAPS.minimal - 1, true)).toBe('off');
  });
});
