import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AIProvider } from '@tzurot/common-types/constants/ai';
import { NoApiKeyAvailableError } from '../../services/ApiKeyResolver.js';
import { resolveAudioProviderKeys } from './audioProviderKeys.js';

const mocks = vi.hoisted(() => ({
  debug: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('@tzurot/common-types/utils/logger', () => ({
  createLogger: () => ({ debug: mocks.debug, warn: mocks.warn, info: vi.fn(), error: vi.fn() }),
}));

/** Stub resolver whose per-provider verdicts are set per test. */
function makeResolver(
  verdicts: Partial<
    Record<'elevenlabs' | 'mistral', { apiKey?: string; isGuestMode: boolean; source: string }>
  >,
  failures: Partial<Record<'elevenlabs' | 'mistral', Error>> = {}
) {
  return {
    resolveApiKey: vi.fn(async (_userId: string, provider: AIProvider) => {
      const id = provider === AIProvider.ElevenLabs ? 'elevenlabs' : 'mistral';
      const failure = failures[id];
      if (failure !== undefined) {
        throw failure;
      }
      return verdicts[id] ?? { apiKey: undefined, isGuestMode: false, source: 'none' };
    }),
  };
}

describe('resolveAudioProviderKeys', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns an empty map when no resolver is wired', async () => {
    const keys = await resolveAudioProviderKeys(undefined, 'user-1');
    expect(keys.size).toBe(0);
  });

  it('resolves both providers and inserts them in the declared provider order', async () => {
    const resolver = makeResolver({
      elevenlabs: { apiKey: 'el-key', isGuestMode: false, source: 'byok' },
      mistral: { apiKey: 'ms-key', isGuestMode: false, source: 'byok' },
    });

    const keys = await resolveAudioProviderKeys(resolver, 'user-1');

    expect([...keys.entries()]).toEqual([
      ['elevenlabs', 'el-key'],
      ['mistral', 'ms-key'],
    ]);
    expect(resolver.resolveApiKey).toHaveBeenCalledWith('user-1', AIProvider.ElevenLabs);
    expect(resolver.resolveApiKey).toHaveBeenCalledWith('user-1', AIProvider.Mistral);
  });

  it('excludes a provider whose verdict is guest mode or keyless', async () => {
    const resolver = makeResolver({
      elevenlabs: { apiKey: 'el-key', isGuestMode: true, source: 'guest' },
      mistral: { apiKey: undefined, isGuestMode: false, source: 'none' },
    });

    const keys = await resolveAudioProviderKeys(resolver, 'user-1');

    expect(keys.size).toBe(0);
  });

  it('tolerates NoApiKeyAvailableError as a debug-level skip (expected for keyless users)', async () => {
    const resolver = makeResolver(
      { elevenlabs: { apiKey: 'el-key', isGuestMode: false, source: 'byok' } },
      { mistral: new NoApiKeyAvailableError('no mistral key') }
    );

    const keys = await resolveAudioProviderKeys(resolver, 'user-1');

    expect([...keys.keys()]).toEqual(['elevenlabs']);
    expect(mocks.debug).toHaveBeenCalled();
    expect(mocks.warn).not.toHaveBeenCalled();
  });

  it('logs an unexpected resolution failure at warn with the error', async () => {
    const resolver = makeResolver({}, { mistral: new Error('db down') });

    const keys = await resolveAudioProviderKeys(resolver, 'user-1');

    expect(keys.size).toBe(0);
    expect(mocks.warn).toHaveBeenCalled();
    expect(mocks.debug).not.toHaveBeenCalled();
  });

  it("keeps one provider's failure out of the other's result (independent lookups)", async () => {
    const resolver = makeResolver(
      { mistral: { apiKey: 'ms-key', isGuestMode: false, source: 'byok' } },
      { elevenlabs: new NoApiKeyAvailableError('no elevenlabs key') }
    );

    const keys = await resolveAudioProviderKeys(resolver, 'user-1');

    expect([...keys.entries()]).toEqual([['mistral', 'ms-key']]);
  });
});
