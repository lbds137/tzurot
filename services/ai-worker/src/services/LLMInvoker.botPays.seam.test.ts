/**
 * Seam test: LLMInvoker.getModel with the REAL ModelFactory and the REAL cache key.
 *
 * getModel returns a memoized instance WITHOUT calling the factory when the cache
 * key already exists. A keyless marked call (botPays) must therefore never seed an
 * instance that a later unmarked paid call reuses on the bot's key. Only the
 * ChatOpenAI client constructor and the config are stubbed here.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockChatOpenAI } = vi.hoisted(() => ({ mockChatOpenAI: vi.fn() }));

vi.mock('@langchain/openai', () => ({
  ChatOpenAI: mockChatOpenAI,
}));

vi.mock('@tzurot/common-types/config/config', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/config/config')>(
    '@tzurot/common-types/config/config'
  );
  return {
    ...actual,
    getConfig: () => ({
      AI_PROVIDER: 'openrouter',
      OPENROUTER_API_KEY: 'system-key',
      OPENROUTER_APP_TITLE: undefined,
      OPENROUTER_APP_URL: undefined,
    }),
  };
});

// LLMInvoker imports the Redis-backed caches, which connect at module load. The
// getModel path under test never touches them, so they are stubbed explicitly.
vi.mock('../redis.js', () => ({
  rateLimitCache: { isRateLimited: vi.fn(), markRateLimited: vi.fn() },
  creditExhaustionCache: { isCreditExhausted: vi.fn(), markCreditExhausted: vi.fn() },
  keyInvalidCache: { isKeyInvalid: vi.fn(), markKeyInvalid: vi.fn() },
}));

import { LLMInvoker } from './LLMInvoker.js';

const PAID_MODEL = 'openai/gpt-4o';
const PAID_REFUSAL =
  'An API key is required for a paid OpenRouter model (the system key serves free models and bot-paid calls only)';

describe('LLMInvoker.getModel botPays isolation (real factory, real cache key)', () => {
  beforeEach(() => {
    mockChatOpenAI.mockClear();
  });

  it('a marked keyless paid call does not seed an instance an unmarked paid call reuses', () => {
    const invoker = new LLMInvoker();

    // The marked call builds on the bot's key and is cached.
    const marked = invoker.getModel({ modelName: PAID_MODEL, botPays: true });
    expect(marked.modelName).toBe(PAID_MODEL);
    expect(mockChatOpenAI).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'system-key' }));

    // The unmarked call has the same params and no key. It must NOT get the cached
    // instance; it must reach the factory and be refused.
    expect(() => invoker.getModel({ modelName: PAID_MODEL })).toThrow(PAID_REFUSAL);
  });

  it('an unmarked paid call with no key is refused even after an identical call with a key', () => {
    const invoker = new LLMInvoker();

    invoker.getModel({ modelName: PAID_MODEL, apiKey: 'user-key' });

    expect(() => invoker.getModel({ modelName: PAID_MODEL })).toThrow(PAID_REFUSAL);
  });
});
