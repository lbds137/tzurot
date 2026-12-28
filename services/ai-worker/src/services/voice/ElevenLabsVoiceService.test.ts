/**
 * Tests for ElevenLabsVoiceService
 *
 * Covers: cache hit, cache miss + clone, negative cache, in-flight dedup,
 * existing voice found in account, different API keys = different cache.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ElevenLabsVoiceService } from './ElevenLabsVoiceService.js';
import { VoiceReferenceChangedError } from './voiceReferenceHelper.js';
import { ElevenLabsApiError, ElevenLabsVoiceListUnavailableError } from './ElevenLabsClient.js';
import type { EnvConfig } from '@tzurot/common-types/config/config';
import { computeVoiceVersion } from '@tzurot/common-types/utils/ttsVoiceKey';

/** Version of the 100-byte sample the gateway fake serves. */
const V = computeVoiceVersion(new Uint8Array(100));

vi.mock('@tzurot/common-types/config/config', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/config/config')>(
    '@tzurot/common-types/config/config'
  );
  return {
    ...actual,
    getConfig: () =>
      ({
        GATEWAY_URL: 'http://localhost:3000',
        INTERNAL_SERVICE_SECRET: 'test-secret',
      }) as unknown as EnvConfig,
  };
});

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    }),
  };
});

const mockListVoices = vi.fn();
const mockCloneVoice = vi.fn();
const mockDeleteVoice = vi.fn();

vi.mock('./ElevenLabsClient.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./ElevenLabsClient.js')>();
  return {
    ...actual,
    elevenLabsListVoices: (...args: unknown[]) => mockListVoices(...args),
    elevenLabsCloneVoice: (...args: unknown[]) => mockCloneVoice(...args),
    elevenLabsDeleteVoice: (...args: unknown[]) => mockDeleteVoice(...args),
  };
});

// Mock global fetch for gateway reference audio
const mockFetch = vi.fn();
global.fetch = mockFetch;

describe('ElevenLabsVoiceService', () => {
  let service: ElevenLabsVoiceService;
  const testApiKey = 'sk_test_key_123';

  beforeEach(() => {
    vi.clearAllMocks();
    service = new ElevenLabsVoiceService();

    // Default: gateway returns reference audio successfully
    mockFetch.mockResolvedValue({
      ok: true,
      arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(100)),
      headers: { get: vi.fn().mockReturnValue('audio/wav') },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('should find existing voice in account and cache it', async () => {
    mockListVoices.mockResolvedValue([
      { voiceId: 'existing-v1', name: `tzurot-testbot_${V}` },
      { voiceId: 'other-v1', name: 'My Voice' },
    ]);

    const voiceId = await service.ensureVoiceCloned('testbot', V, testApiKey);

    expect(voiceId).toBe('existing-v1');
    expect(mockCloneVoice).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('should clone voice when not found in account', async () => {
    mockListVoices.mockResolvedValue([]);
    mockCloneVoice.mockResolvedValue({ voiceId: 'new-clone-v1' });

    const voiceId = await service.ensureVoiceCloned('newbot', V, testApiKey);

    expect(voiceId).toBe('new-clone-v1');
    expect(mockCloneVoice).toHaveBeenCalledWith(
      expect.objectContaining({
        name: `tzurot-newbot_${V}`,
        apiKey: testApiKey,
      })
    );
    // Should have fetched reference audio from gateway
    expect(mockFetch).toHaveBeenCalledWith(
      'http://localhost:3000/voice-references/newbot',
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
  });

  it('should return cached voice on second call', async () => {
    mockListVoices.mockResolvedValue([{ voiceId: 'cached-v1', name: `tzurot-cachedbot_${V}` }]);

    await service.ensureVoiceCloned('cachedbot', V, testApiKey);
    const voiceId = await service.ensureVoiceCloned('cachedbot', V, testApiKey);

    expect(voiceId).toBe('cached-v1');
    expect(mockListVoices).toHaveBeenCalledTimes(1);
  });

  it('should use different cache entries for different API keys', async () => {
    // User A's account has the voice
    mockListVoices
      .mockResolvedValueOnce([{ voiceId: 'userA-v1', name: `tzurot-sharedbot_${V}` }])
      .mockResolvedValueOnce([{ voiceId: 'userB-v1', name: `tzurot-sharedbot_${V}` }]);

    const voiceA = await service.ensureVoiceCloned('sharedbot', V, 'sk_user_a');
    const voiceB = await service.ensureVoiceCloned('sharedbot', V, 'sk_user_b');

    expect(voiceA).toBe('userA-v1');
    expect(voiceB).toBe('userB-v1');
    expect(mockListVoices).toHaveBeenCalledTimes(2);
  });

  it('should use different cache entries for API keys sharing first 4 and last 8 chars', async () => {
    mockListVoices
      .mockResolvedValueOnce([{ voiceId: 'userA-v1', name: `tzurot-sharedbot_${V}` }])
      .mockResolvedValueOnce([{ voiceId: 'userB-v1', name: `tzurot-sharedbot_${V}` }]);

    const voiceA = await service.ensureVoiceCloned('sharedbot', V, 'test-AAAAAA-key-12345678');
    const voiceB = await service.ensureVoiceCloned('sharedbot', V, 'test-BBBBBB-key-12345678');

    expect(voiceA).toBe('userA-v1');
    expect(voiceB).toBe('userB-v1');
    expect(mockListVoices).toHaveBeenCalledTimes(2);
  });

  it('should negatively cache clone failures', async () => {
    mockListVoices.mockResolvedValue([]);
    mockFetch.mockResolvedValue({
      ok: false,
      status: 404,
      statusText: 'Not Found',
    });

    // First call: fails
    await expect(service.ensureVoiceCloned('badbot', V, testApiKey)).rejects.toThrow(
      'Failed to fetch voice reference'
    );

    // Second call: fails from negative cache without calling gateway
    mockFetch.mockClear();
    mockListVoices.mockClear();

    await expect(service.ensureVoiceCloned('badbot', V, testApiKey)).rejects.toThrow(
      'recently failed'
    );

    expect(mockListVoices).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('should NOT negatively cache rate limit errors (429)', async () => {
    mockListVoices.mockResolvedValue([]);
    mockCloneVoice.mockRejectedValueOnce(new ElevenLabsApiError(429, 'Rate limited'));

    // First call: fails with 429
    await expect(service.ensureVoiceCloned('ratebot', V, testApiKey)).rejects.toThrow(
      ElevenLabsApiError
    );

    // Second call: should retry (not negatively cached)
    mockListVoices.mockResolvedValue([{ voiceId: 'retry-v1', name: `tzurot-ratebot_${V}` }]);

    const voiceId = await service.ensureVoiceCloned('ratebot', V, testApiKey);
    expect(voiceId).toBe('retry-v1');
  });

  it('should retry after clearCache', async () => {
    mockListVoices.mockResolvedValue([]);
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 404,
      statusText: 'Not Found',
    });

    // First call: fails
    await expect(service.ensureVoiceCloned('retrybot', V, testApiKey)).rejects.toThrow();

    service.clearCache();

    // After cache clear, should retry
    mockFetch.mockResolvedValue({
      ok: true,
      arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(100)),
      headers: { get: vi.fn().mockReturnValue('audio/wav') },
    });
    mockCloneVoice.mockResolvedValue({ voiceId: 'retry-v2' });

    const voiceId = await service.ensureVoiceCloned('retrybot', V, testApiKey);
    expect(voiceId).toBe('retry-v2');
  });

  it('refuses to clone when listVoices fails, and fetches nothing', async () => {
    vi.useFakeTimers();
    mockListVoices.mockRejectedValue(new Error('List failed'));

    const pending = service.ensureVoiceCloned('fallbackbot', V, testApiKey);
    const assertion = expect(pending).rejects.toBeInstanceOf(ElevenLabsVoiceListUnavailableError);
    await vi.runAllTimersAsync();
    await assertion;

    expect(mockCloneVoice).not.toHaveBeenCalled();
    expect(mockDeleteVoice).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('should URL-encode slug in gateway request', async () => {
    mockListVoices.mockResolvedValue([]);
    mockCloneVoice.mockResolvedValue({ voiceId: 'encoded-v1' });

    await service.ensureVoiceCloned('bot with spaces', V, testApiKey);

    expect(mockFetch).toHaveBeenCalledWith(
      'http://localhost:3000/voice-references/bot%20with%20spaces',
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
  });

  it('should allow re-clone after invalidateVoice', async () => {
    // First call: voice found in account, cached
    mockListVoices.mockResolvedValueOnce([{ voiceId: 'old-v1', name: `tzurot-stalebot_${V}` }]);

    const oldVoice = await service.ensureVoiceCloned('stalebot', V, testApiKey);
    expect(oldVoice).toBe('old-v1');

    // Invalidate (simulates TTSStep detecting a 404 from ElevenLabs)
    service.invalidateVoice('stalebot', V, testApiKey);

    // Next call: voice no longer in account, triggers re-clone
    mockListVoices.mockResolvedValueOnce([]);
    mockCloneVoice.mockResolvedValueOnce({ voiceId: 'new-v1' });

    const newVoice = await service.ensureVoiceCloned('stalebot', V, testApiKey);
    expect(newVoice).toBe('new-v1');
    expect(mockCloneVoice).toHaveBeenCalledTimes(1);
  });

  it('should deduplicate concurrent calls for the same slug+key', async () => {
    mockListVoices.mockResolvedValue([]);
    mockCloneVoice.mockResolvedValue({ voiceId: 'dedup-v1' });

    // Fire two concurrent calls
    const [result1, result2] = await Promise.all([
      service.ensureVoiceCloned('dedupbot', V, testApiKey),
      service.ensureVoiceCloned('dedupbot', V, testApiKey),
    ]);

    expect(result1).toBe('dedup-v1');
    expect(result2).toBe('dedup-v1');
    // Should only clone once despite two concurrent calls
    expect(mockCloneVoice).toHaveBeenCalledTimes(1);
  });

  describe('findExistingVoice (lookup only)', () => {
    function expectNoAccountWrites(): void {
      expect(mockCloneVoice).not.toHaveBeenCalled();
      expect(mockDeleteVoice).not.toHaveBeenCalled();
      expect(mockFetch).not.toHaveBeenCalled();
    }

    it('returns a voice already in the account', async () => {
      mockListVoices.mockResolvedValue([{ voiceId: 'existing-v1', name: `tzurot-testbot_${V}` }]);

      await expect(service.findExistingVoice('testbot', V, testApiKey)).resolves.toBe(
        'existing-v1'
      );
      expectNoAccountWrites();
    });

    it('throws a plain (fallback-eligible) Error on a miss, writing nothing', async () => {
      mockListVoices.mockResolvedValue([{ voiceId: 'other-v1', name: 'My Voice' }]);

      const error = await service
        .findExistingVoice('testbot', V, testApiKey)
        .catch((e: unknown) => e);

      expect((error as Error).constructor).toBe(Error);
      expect((error as Error).message).toMatch(/No existing ElevenLabs voice/);
      expectNoAccountWrites();
    });

    it('propagates a list failure without cloning', async () => {
      mockListVoices.mockRejectedValue(new Error('list down'));

      await expect(service.findExistingVoice('testbot', V, testApiKey)).rejects.toThrow(
        'list down'
      );
      expectNoAccountWrites();
    });

    it('uses a positive-cache hit without listing', async () => {
      mockListVoices.mockResolvedValue([{ voiceId: 'cached-v1', name: `tzurot-testbot_${V}` }]);
      await service.ensureVoiceCloned('testbot', V, testApiKey);
      mockListVoices.mockClear();

      await expect(service.findExistingVoice('testbot', V, testApiKey)).resolves.toBe('cached-v1');
      expect(mockListVoices).not.toHaveBeenCalled();
    });

    it('leaves no negative entry: the next normal call with the same key clones', async () => {
      mockListVoices.mockResolvedValue([]);
      mockCloneVoice.mockResolvedValue({ voiceId: 'new-clone-v1' });
      await expect(service.findExistingVoice('testbot', V, testApiKey)).rejects.toThrow();

      await expect(service.ensureVoiceCloned('testbot', V, testApiKey)).resolves.toBe(
        'new-clone-v1'
      );
      expect(mockCloneVoice).toHaveBeenCalledTimes(1);
    });

    it('lookup hit, then a voice-limit clone may evict that voice', async () => {
      mockListVoices.mockResolvedValueOnce([
        { voiceId: 'lookup-v1', name: `tzurot-lookedbot_${V}` },
      ]);
      await expect(service.findExistingVoice('lookedbot', V, testApiKey)).resolves.toBe(
        'lookup-v1'
      );

      mockListVoices.mockResolvedValueOnce([
        { voiceId: 'lookup-v1', name: `tzurot-lookedbot_${V}` },
      ]);
      mockCloneVoice
        .mockRejectedValueOnce(
          new ElevenLabsApiError(400, 'You have reached the maximum number of voices')
        )
        .mockResolvedValueOnce({ voiceId: 'new-v1' });
      mockDeleteVoice.mockResolvedValue(undefined);

      await expect(service.ensureVoiceCloned('newbot', V, testApiKey)).resolves.toBe('new-v1');
      expect(mockDeleteVoice).toHaveBeenCalledWith('lookup-v1', testApiKey);
    });

    it('ignores a negative entry left by a failed clone', async () => {
      mockListVoices.mockResolvedValueOnce([]);
      mockCloneVoice.mockRejectedValue(new Error('clone down'));
      await expect(service.ensureVoiceCloned('testbot', V, testApiKey)).rejects.toThrow(
        'clone down'
      );
      await expect(service.ensureVoiceCloned('testbot', V, testApiKey)).rejects.toThrow(
        /recently failed/
      );

      mockListVoices.mockResolvedValue([{ voiceId: 'existing-v1', name: `tzurot-testbot_${V}` }]);
      await expect(service.findExistingVoice('testbot', V, testApiKey)).resolves.toBe(
        'existing-v1'
      );
    });
  });

  describe('superseded copies', () => {
    beforeEach(() => {
      mockDeleteVoice.mockReset().mockResolvedValue(undefined);
    });

    const stale = [
      { voiceId: 'v-old', name: 'tzurot-emily_00000000' },
      { voiceId: 'v-unversioned', name: 'tzurot-emily' },
      { voiceId: 'v-other', name: 'tzurot-emily-rose' },
    ];

    it('deletes older and unversioned copies before cloning', async () => {
      mockListVoices.mockResolvedValue(stale);
      mockCloneVoice.mockResolvedValue({ voiceId: 'v-new' });

      await service.ensureVoiceCloned('emily', V, testApiKey);

      expect(mockDeleteVoice.mock.calls).toEqual([
        ['v-old', testApiKey],
        ['v-unversioned', testApiKey],
      ]);
      const cloneOrder = mockCloneVoice.mock.invocationCallOrder[0];
      expect(cloneOrder).toBeDefined();
      mockDeleteVoice.mock.invocationCallOrder.forEach(order => {
        expect(order).toBeLessThan(cloneOrder ?? 0);
      });
      expect(mockListVoices).toHaveBeenCalledTimes(1);
    });

    it('clones even when a delete fails', async () => {
      mockListVoices.mockResolvedValue(stale);
      mockDeleteVoice.mockRejectedValue(new ElevenLabsApiError(500, 'nope'));
      mockCloneVoice.mockResolvedValue({ voiceId: 'v-new' });

      await expect(service.ensureVoiceCloned('emily', V, testApiKey)).resolves.toBe('v-new');
    });

    it('does not offer a voice it just deleted as an eviction candidate', async () => {
      mockListVoices.mockResolvedValue(stale);
      mockCloneVoice
        .mockRejectedValueOnce(new ElevenLabsApiError(400, 'voice_limit_reached'))
        .mockResolvedValue({ voiceId: 'v-new' });

      await service.ensureVoiceCloned('emily', V, testApiKey);

      expect(mockDeleteVoice.mock.calls.map(([id]) => id)).toEqual([
        'v-old',
        'v-unversioned',
        'v-other',
      ]);
    });

    it('deletes nothing on a lookup', async () => {
      mockListVoices.mockResolvedValue(stale);

      await expect(service.findExistingVoice('emily', V, testApiKey)).rejects.toThrow(
        'No existing ElevenLabs voice'
      );
      expect(mockDeleteVoice).not.toHaveBeenCalled();
    });

    it('clones and deletes nothing when the sample is not the expected version', async () => {
      mockListVoices.mockResolvedValue(stale);

      await expect(
        service.ensureVoiceCloned('emily', '00000001', testApiKey)
      ).rejects.toBeInstanceOf(VoiceReferenceChangedError);
      expect(mockCloneVoice).not.toHaveBeenCalled();
      expect(mockDeleteVoice).not.toHaveBeenCalled();
    });
  });

  describe('voice slot eviction', () => {
    const voiceLimitError = new ElevenLabsApiError(
      400,
      'You have reached the maximum number of voices'
    );

    it('should evict stale voice and re-clone on voice limit error', async () => {
      mockListVoices.mockResolvedValue([
        { voiceId: 'stale-v1', name: `tzurot-oldbot_${V}` },
        { voiceId: 'other-v1', name: `tzurot-otherbot_${V}` },
      ]);
      mockCloneVoice
        .mockRejectedValueOnce(voiceLimitError)
        .mockResolvedValueOnce({ voiceId: 'new-clone-v1' });
      mockDeleteVoice.mockResolvedValue(undefined);

      const voiceId = await service.ensureVoiceCloned('newbot', V, testApiKey);

      expect(voiceId).toBe('new-clone-v1');
      expect(mockDeleteVoice).toHaveBeenCalledWith('stale-v1', testApiKey);
      expect(mockCloneVoice).toHaveBeenCalledTimes(2);
    });

    it('should throw when all tzurot voices are warm (in cache)', async () => {
      // Pre-warm the cache by finding an existing voice
      mockListVoices.mockResolvedValueOnce([{ voiceId: 'warm-v1', name: `tzurot-warmbot_${V}` }]);
      await service.ensureVoiceCloned('warmbot', V, testApiKey);

      // Now try to clone a new voice — limit hit, but warmbot is cached
      mockListVoices.mockResolvedValueOnce([{ voiceId: 'warm-v1', name: `tzurot-warmbot_${V}` }]);
      mockCloneVoice.mockRejectedValueOnce(voiceLimitError);

      await expect(service.ensureVoiceCloned('newbot', V, testApiKey)).rejects.toThrow(
        'No evictable voices'
      );
      expect(mockDeleteVoice).not.toHaveBeenCalled();
    });

    it('should skip warm (cached) voices and evict cold ones', async () => {
      // Pre-warm one voice in cache
      mockListVoices.mockResolvedValueOnce([{ voiceId: 'warm-v1', name: `tzurot-warmbot_${V}` }]);
      await service.ensureVoiceCloned('warmbot', V, testApiKey);

      // Now try to clone — list has warm + cold voice
      mockListVoices.mockResolvedValueOnce([
        { voiceId: 'warm-v1', name: `tzurot-warmbot_${V}` },
        { voiceId: 'cold-v1', name: `tzurot-coldbot_${V}` },
      ]);
      mockCloneVoice
        .mockRejectedValueOnce(voiceLimitError)
        .mockResolvedValueOnce({ voiceId: 'new-v1' });
      mockDeleteVoice.mockResolvedValue(undefined);

      const voiceId = await service.ensureVoiceCloned('newbot', V, testApiKey);

      expect(voiceId).toBe('new-v1');
      // Should evict cold, not warm
      expect(mockDeleteVoice).toHaveBeenCalledWith('cold-v1', testApiKey);
    });

    // Note: inflight filtering is a defensive safety net that's structurally
    // untestable through the full service flow — a voice being cloned (inflight)
    // won't appear in the voice list (it doesn't exist yet), so it can't be an
    // eviction candidate regardless. The cache-based filtering is validated by
    // the "skip warm" test above, which covers the same filtering pattern.

    it('should proceed with clone when delete returns 404 (concurrent eviction)', async () => {
      mockListVoices.mockResolvedValue([{ voiceId: 'stale-v1', name: `tzurot-stalebot_${V}` }]);
      mockCloneVoice
        .mockRejectedValueOnce(voiceLimitError)
        .mockResolvedValueOnce({ voiceId: 'after-race-v1' });
      mockDeleteVoice.mockRejectedValue(new ElevenLabsApiError(404, 'Voice not found'));

      const voiceId = await service.ensureVoiceCloned('newbot', V, testApiKey);

      expect(voiceId).toBe('after-race-v1');
      expect(mockDeleteVoice).toHaveBeenCalledTimes(1);
    });

    it('should propagate non-404 delete errors during eviction', async () => {
      mockListVoices.mockResolvedValue([{ voiceId: 'stale-v1', name: `tzurot-stalebot_${V}` }]);
      mockCloneVoice.mockRejectedValueOnce(voiceLimitError);
      mockDeleteVoice.mockRejectedValue(new ElevenLabsApiError(500, 'Internal server error'));

      await expect(service.ensureVoiceCloned('newbot', V, testApiKey)).rejects.toThrow(
        'Internal server error'
      );
    });

    it('should propagate error when re-clone fails after eviction', async () => {
      mockListVoices.mockResolvedValue([{ voiceId: 'stale-v1', name: `tzurot-stalebot_${V}` }]);
      mockCloneVoice
        .mockRejectedValueOnce(voiceLimitError)
        .mockRejectedValueOnce(new ElevenLabsApiError(400, 'Audio too short'));
      mockDeleteVoice.mockResolvedValue(undefined);

      await expect(service.ensureVoiceCloned('newbot', V, testApiKey)).rejects.toThrow(
        'Audio too short'
      );
      expect(mockDeleteVoice).toHaveBeenCalledTimes(1);
    });

    it('should not trigger eviction for non-limit 400 error', async () => {
      mockListVoices.mockResolvedValue([{ voiceId: 'stale-v1', name: `tzurot-stalebot_${V}` }]);
      mockCloneVoice.mockRejectedValueOnce(new ElevenLabsApiError(400, 'Bad request'));

      await expect(service.ensureVoiceCloned('newbot', V, testApiKey)).rejects.toThrow(
        'Bad request'
      );
      expect(mockDeleteVoice).not.toHaveBeenCalled();
    });

    it('throws No evictable voices after a successful empty list, without deleting', async () => {
      mockListVoices.mockResolvedValue([]);
      mockCloneVoice.mockRejectedValueOnce(voiceLimitError);

      await expect(service.ensureVoiceCloned('newbot', V, testApiKey)).rejects.toThrow(
        'No evictable voices'
      );
      expect(mockDeleteVoice).not.toHaveBeenCalled();
    });

    it('should not evict non-tzurot voices', async () => {
      mockListVoices.mockResolvedValue([
        { voiceId: 'personal-v1', name: 'My Custom Voice' },
        { voiceId: 'personal-v2', name: 'Another Voice' },
      ]);
      mockCloneVoice.mockRejectedValueOnce(voiceLimitError);

      await expect(service.ensureVoiceCloned('newbot', V, testApiKey)).rejects.toThrow(
        'No evictable voices'
      );
      expect(mockDeleteVoice).not.toHaveBeenCalled();
    });
  });

  describe('voice list retries', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    it('returns the voice when the list succeeds on the third attempt, without cloning', async () => {
      mockListVoices
        .mockRejectedValueOnce(new Error('blip 1'))
        .mockRejectedValueOnce(new Error('blip 2'))
        .mockResolvedValueOnce([{ voiceId: 'retried-v1', name: `tzurot-retrybot_${V}` }]);

      const pending = service.ensureVoiceCloned('retrybot', V, testApiKey);
      await vi.runAllTimersAsync();

      await expect(pending).resolves.toBe('retried-v1');
      expect(mockListVoices).toHaveBeenCalledTimes(3);
      expect(mockCloneVoice).not.toHaveBeenCalled();
    });

    it('does not retry a deterministic 401 list failure', async () => {
      mockListVoices.mockRejectedValue(new ElevenLabsApiError(401, 'Unauthorized'));

      const pending = service.ensureVoiceCloned('authbot', V, testApiKey);
      const assertion = expect(pending).rejects.toBeInstanceOf(ElevenLabsVoiceListUnavailableError);
      await vi.runAllTimersAsync();
      await assertion;

      expect(mockListVoices).toHaveBeenCalledTimes(1);
      expect(mockCloneVoice).not.toHaveBeenCalled();
    });

    it.each([503, 429])('caches a %i list failure: the next call lists nothing', async status => {
      mockListVoices.mockRejectedValue(new ElevenLabsApiError(status, 'list down'));

      const first = service.ensureVoiceCloned('cachedbot', V, testApiKey);
      const firstAssertion = expect(first).rejects.toBeInstanceOf(
        ElevenLabsVoiceListUnavailableError
      );
      await vi.runAllTimersAsync();
      await firstAssertion;
      mockListVoices.mockClear();

      const second = service.ensureVoiceCloned('cachedbot', V, testApiKey);
      const secondAssertion = expect(second).rejects.toThrow(/recently failed/);
      await vi.runAllTimersAsync();
      await secondAssertion;

      expect(mockListVoices).not.toHaveBeenCalled();
      expect(mockCloneVoice).not.toHaveBeenCalled();
    });
  });
});
