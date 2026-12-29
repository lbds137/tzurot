import { describe, expect, it } from 'vitest';
import { PROXY_REPOST, TIMEOUTS } from './timing.js';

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

describe('VOICE_TRANSCRIPT_ORDERING_MAX_WAIT invariants', () => {
  it('exceeds a voice-engine cold-start warmup plus audio fetch', () => {
    expect(TIMEOUTS.VOICE_TRANSCRIPT_ORDERING_MAX_WAIT).toBeGreaterThan(
      TIMEOUTS.VOICE_ENGINE_WARMUP + TIMEOUTS.AUDIO_FETCH
    );
  });

  it('stays under the bot-client STT gateway timeout', () => {
    expect(TIMEOUTS.VOICE_TRANSCRIPT_ORDERING_MAX_WAIT).toBeLessThan(TIMEOUTS.STT_GATEWAY);
  });
});
