import { describe, expect, it } from 'vitest';
import { PROXY_REPOST } from './timing.js';

describe('PROXY_REPOST', () => {
  it('budgets exactly the lookups one pass may make', () => {
    expect(PROXY_REPOST.LOOKUP_BUDGET_MS).toBe(
      PROXY_REPOST.LOOKUP_TIMEOUT_MS * PROXY_REPOST.MAX_LOOKUPS_PER_PASS
    );
  });

  it('budgets exactly the lookups one deferred settlement sweep may make', () => {
    expect(PROXY_REPOST.DEFERRED_SWEEP_LOOKUP_BUDGET_MS).toBe(
      PROXY_REPOST.LOOKUP_TIMEOUT_MS * PROXY_REPOST.DEFERRED_SWEEP_MAX_LOOKUPS
    );
  });
});
