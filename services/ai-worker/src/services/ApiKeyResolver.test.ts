/**
 * Tests for ApiKeyResolver service
 */

import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import {
  ApiKeyLookupError,
  ApiKeyResolver,
  NoApiKeyAvailableError,
  UndecryptableApiKeyError,
} from './ApiKeyResolver.js';
import { snapshotEncryptionEnv } from './test-utils.js';
import { AIProvider } from '@tzurot/common-types/constants/ai';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { decryptApiKey } from '@tzurot/common-types/utils/encryption';

const mockLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

// Mock the common-types module
vi.mock('@tzurot/common-types/config/config', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/config/config')>(
    '@tzurot/common-types/config/config'
  );
  return {
    ...actual,
    getConfig: () => ({
      OPENROUTER_API_KEY: 'system-openrouter-key',
      ELEVENLABS_API_KEY: 'system-elevenlabs-key',
    }),
  };
});

vi.mock('@tzurot/common-types/constants/ai', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/constants/ai')>(
    '@tzurot/common-types/constants/ai'
  );
  return {
    ...actual,
    AIProvider: {
      OpenRouter: 'openrouter',
      ElevenLabs: 'elevenlabs',
      ZaiCoding: 'zai-coding',
    },
  };
});

vi.mock('@tzurot/common-types/utils/encryption', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/encryption')>(
    '@tzurot/common-types/utils/encryption'
  );
  return {
    ...actual,
    decryptApiKey: vi.fn(),
  };
});

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => mockLogger,
  };
});

describe('ApiKeyResolver', () => {
  const restoreEncryptionEnv = snapshotEncryptionEnv();
  const VALID_KEY_HEX = 'ab'.repeat(32);

  beforeEach(() => {
    process.env.API_KEY_ENCRYPTION_KEY = VALID_KEY_HEX;
    delete process.env.API_KEY_ENCRYPTION_KEY_PREVIOUS;
    delete process.env.API_KEY_ENCRYPTION_KEY_NEXT;
  });

  afterEach(restoreEncryptionEnv);

  let mockPrisma: {
    userApiKey: {
      findFirst: Mock;
    };
  };
  let resolver: ApiKeyResolver;
  const mockDecryptApiKey = decryptApiKey as Mock;

  beforeEach(() => {
    vi.clearAllMocks();

    mockPrisma = {
      userApiKey: {
        findFirst: vi.fn(),
      },
    };

    resolver = new ApiKeyResolver(
      mockPrisma as unknown as PrismaClient,
      // `now: () => Date.now()` makes TTLCache's TTL respect vi.useFakeTimers
      // (lru-cache's default `performance.now()` is NOT mocked by fake timers).
      { cacheTtlMs: 1000, now: () => Date.now() } // Short TTL for testing
    );
  });

  describe('resolveApiKey', () => {
    it('should return user API key when available', async () => {
      const encryptedData = {
        iv: 'test-iv',
        content: 'encrypted-data',
        tag: 'test-auth-tag',
      };

      mockPrisma.userApiKey.findFirst.mockResolvedValue(encryptedData);
      mockDecryptApiKey.mockReturnValue('decrypted-user-key');

      const result = await resolver.resolveApiKey('user-123', AIProvider.OpenRouter);

      expect(result).toEqual({
        apiKey: 'decrypted-user-key',
        source: 'user',
        provider: AIProvider.OpenRouter,
        userId: 'user-123',
        isGuestMode: false,
      });

      expect(mockPrisma.userApiKey.findFirst).toHaveBeenCalledWith({
        where: {
          user: { discordId: 'user-123' },
          provider: AIProvider.OpenRouter,
          isActive: true,
        },
        select: {
          iv: true,
          content: true,
          tag: true,
          providerRoutingOptOut: true,
        },
      });

      // decryptApiKey gets encryption key from environment, not passed as parameter
      expect(mockDecryptApiKey).toHaveBeenCalledWith(encryptedData);
    });

    it('should fall back to system key with guest mode when user has no key', async () => {
      mockPrisma.userApiKey.findFirst.mockResolvedValue(null);

      const result = await resolver.resolveApiKey('user-123', AIProvider.OpenRouter);

      expect(result).toEqual({
        apiKey: 'system-openrouter-key',
        source: 'system',
        provider: AIProvider.OpenRouter,
        userId: 'user-123',
        isGuestMode: true, // Guest mode - restricted to free models
      });
    });

    it('should fall back to system key with guest mode when userId is undefined', async () => {
      const result = await resolver.resolveApiKey(undefined, AIProvider.OpenRouter);

      expect(result).toEqual({
        apiKey: 'system-openrouter-key',
        source: 'system',
        provider: AIProvider.OpenRouter,
        userId: undefined,
        isGuestMode: true, // Guest mode - restricted to free models
      });

      // Should not query database when no userId
      expect(mockPrisma.userApiKey.findFirst).not.toHaveBeenCalled();
    });

    it('should throw UndecryptableApiKeyError (not fall back to guest) on decryption error', async () => {
      // isEncryptionConfigured() reads the real env; a healthy config makes a
      // decrypt failure a bad ROW. The real-cipher specimen lives in
      // ApiKeyResolver.undecryptable.test.ts.
      const original = process.env.API_KEY_ENCRYPTION_KEY;
      process.env.API_KEY_ENCRYPTION_KEY = 'ab'.repeat(32);
      try {
        mockPrisma.userApiKey.findFirst.mockResolvedValue({
          iv: 'test-iv',
          content: 'corrupted',
          tag: 'test-auth-tag',
        });
        mockDecryptApiKey.mockImplementation(() => {
          throw new Error('Decryption failed');
        });

        await expect(resolver.resolveApiKey('user-123', AIProvider.OpenRouter)).rejects.toThrow(
          UndecryptableApiKeyError
        );
      } finally {
        if (original === undefined) {
          delete process.env.API_KEY_ENCRYPTION_KEY;
        } else {
          process.env.API_KEY_ENCRYPTION_KEY = original;
        }
      }
    });

    it('should reject with ApiKeyLookupError (never a guest result) on database error', async () => {
      mockPrisma.userApiKey.findFirst.mockRejectedValue(new Error('DB error'));

      await expect(
        resolver.resolveApiKey('user-123', AIProvider.OpenRouter)
      ).rejects.toBeInstanceOf(ApiKeyLookupError);
    });
  });

  describe('caching', () => {
    it('should cache results and not query database again', async () => {
      mockPrisma.userApiKey.findFirst.mockResolvedValue({
        iv: 'iv',
        content: 'encrypted',
        tag: 'tag',
      });
      mockDecryptApiKey.mockReturnValue('user-key');

      // First call
      const result1 = await resolver.resolveApiKey('user-123', AIProvider.OpenRouter);
      // Second call
      const result2 = await resolver.resolveApiKey('user-123', AIProvider.OpenRouter);

      expect(result1).toEqual(result2);
      expect(mockPrisma.userApiKey.findFirst).toHaveBeenCalledTimes(1);
    });

    it('should cache different users separately', async () => {
      mockPrisma.userApiKey.findFirst
        .mockResolvedValueOnce({
          iv: 'iv1',
          content: 'encrypted1',
          tag: 'tag1',
        })
        .mockResolvedValueOnce({
          iv: 'iv2',
          content: 'encrypted2',
          tag: 'tag2',
        });
      mockDecryptApiKey.mockReturnValueOnce('user1-key').mockReturnValueOnce('user2-key');

      const result1 = await resolver.resolveApiKey('user-1', AIProvider.OpenRouter);
      const result2 = await resolver.resolveApiKey('user-2', AIProvider.OpenRouter);

      expect(result1.apiKey).toBe('user1-key');
      expect(result2.apiKey).toBe('user2-key');
      expect(mockPrisma.userApiKey.findFirst).toHaveBeenCalledTimes(2);
    });

    it('should refresh cache after TTL expires', async () => {
      vi.useFakeTimers();

      mockPrisma.userApiKey.findFirst.mockResolvedValue({
        iv: 'iv',
        content: 'encrypted',
        tag: 'tag',
      });
      mockDecryptApiKey.mockReturnValue('user-key');

      // First call - populates cache
      await resolver.resolveApiKey('user-123', AIProvider.OpenRouter);
      expect(mockPrisma.userApiKey.findFirst).toHaveBeenCalledTimes(1);

      // Advance time past TTL (1000ms in test config)
      vi.advanceTimersByTime(1100);

      // Second call - cache expired, should query again
      await resolver.resolveApiKey('user-123', AIProvider.OpenRouter);
      expect(mockPrisma.userApiKey.findFirst).toHaveBeenCalledTimes(2);

      vi.useRealTimers();
    });
  });

  describe('invalidateUserCache', () => {
    it('should invalidate cache for specific user', async () => {
      mockPrisma.userApiKey.findFirst.mockResolvedValue({
        iv: 'iv',
        content: 'encrypted',
        tag: 'tag',
      });
      mockDecryptApiKey.mockReturnValue('user-key');

      // Populate cache
      await resolver.resolveApiKey('user-123', AIProvider.OpenRouter);
      expect(mockPrisma.userApiKey.findFirst).toHaveBeenCalledTimes(1);

      // Invalidate
      resolver.invalidateUserCache('user-123');

      // Next call should query database again
      await resolver.resolveApiKey('user-123', AIProvider.OpenRouter);
      expect(mockPrisma.userApiKey.findFirst).toHaveBeenCalledTimes(2);
    });

    it('should not affect other users cache', async () => {
      mockPrisma.userApiKey.findFirst.mockResolvedValue({
        iv: 'iv',
        content: 'encrypted',
        tag: 'tag',
      });
      mockDecryptApiKey.mockReturnValue('user-key');

      // Populate cache for two users
      await resolver.resolveApiKey('user-1', AIProvider.OpenRouter);
      await resolver.resolveApiKey('user-2', AIProvider.OpenRouter);
      expect(mockPrisma.userApiKey.findFirst).toHaveBeenCalledTimes(2);

      // Invalidate only user-1
      resolver.invalidateUserCache('user-1');

      // Query user-1 again - should hit database
      await resolver.resolveApiKey('user-1', AIProvider.OpenRouter);
      // Query user-2 - should still use cache
      await resolver.resolveApiKey('user-2', AIProvider.OpenRouter);

      expect(mockPrisma.userApiKey.findFirst).toHaveBeenCalledTimes(3);
    });
  });

  describe('clearCache', () => {
    it('should clear all cached entries', async () => {
      mockPrisma.userApiKey.findFirst.mockResolvedValue({
        iv: 'iv',
        content: 'encrypted',
        tag: 'tag',
      });
      mockDecryptApiKey.mockReturnValue('user-key');

      // Populate cache for multiple users
      await resolver.resolveApiKey('user-1', AIProvider.OpenRouter);
      await resolver.resolveApiKey('user-2', AIProvider.OpenRouter);
      expect(mockPrisma.userApiKey.findFirst).toHaveBeenCalledTimes(2);

      // Clear all cache
      resolver.clearCache();

      // Both users should query database again
      await resolver.resolveApiKey('user-1', AIProvider.OpenRouter);
      await resolver.resolveApiKey('user-2', AIProvider.OpenRouter);
      expect(mockPrisma.userApiKey.findFirst).toHaveBeenCalledTimes(4);
    });
  });

  describe('ElevenLabs system key', () => {
    it('should fall back to ElevenLabs system key when user has no key', async () => {
      mockPrisma.userApiKey.findFirst.mockResolvedValue(null);

      const result = await resolver.resolveApiKey('user-123', AIProvider.ElevenLabs);

      expect(result).toEqual({
        apiKey: 'system-elevenlabs-key',
        source: 'system',
        provider: AIProvider.ElevenLabs,
        userId: 'user-123',
        isGuestMode: true,
      });
    });

    it('should cache ElevenLabs and OpenRouter keys separately', async () => {
      mockPrisma.userApiKey.findFirst.mockResolvedValue(null);

      const openRouterResult = await resolver.resolveApiKey('user-123', AIProvider.OpenRouter);
      const elevenLabsResult = await resolver.resolveApiKey('user-123', AIProvider.ElevenLabs);

      expect(openRouterResult.apiKey).toBe('system-openrouter-key');
      expect(elevenLabsResult.apiKey).toBe('system-elevenlabs-key');
      expect(openRouterResult.provider).toBe(AIProvider.OpenRouter);
      expect(elevenLabsResult.provider).toBe(AIProvider.ElevenLabs);
    });
  });

  describe('ZaiCoding (no system fallback)', () => {
    it('should throw when user has no ZaiCoding key (no operator-provided fallback)', async () => {
      mockPrisma.userApiKey.findFirst.mockResolvedValue(null);

      // z.ai coding plan has no system fallback by design — every user must
      // bring their own coding-plan subscription key. The intentional null
      // from getSystemApiKey causes resolveApiKey to throw rather than silently
      // route requests to a wrong/missing key.
      await expect(resolver.resolveApiKey('user-123', AIProvider.ZaiCoding)).rejects.toThrow(
        /No API key available for provider zai-coding/
      );
    });

    it('should throw NoApiKeyAvailableError so callers can treat it as control flow', async () => {
      mockPrisma.userApiKey.findFirst.mockResolvedValue(null);

      // The typed subclass is what lets AuthStep distinguish "user simply has
      // no BYOK key for this provider" (expected, debug-level) from a genuine
      // resolution failure such as a DB outage (warn-level, with stack).
      await expect(resolver.resolveApiKey('user-123', AIProvider.ZaiCoding)).rejects.toBeInstanceOf(
        NoApiKeyAvailableError
      );
      await expect(resolver.resolveApiKey('user-123', AIProvider.ZaiCoding)).rejects.toBeInstanceOf(
        Error
      );
    });

    it('should return user ZaiCoding key when present (BYOK only)', async () => {
      const encryptedData = { iv: 'iv', content: 'content', tag: 'tag' };
      mockPrisma.userApiKey.findFirst.mockResolvedValue(encryptedData);
      mockDecryptApiKey.mockReturnValue('zai-user-key');

      const result = await resolver.resolveApiKey('user-123', AIProvider.ZaiCoding);

      expect(result).toEqual({
        apiKey: 'zai-user-key',
        source: 'user',
        provider: AIProvider.ZaiCoding,
        userId: 'user-123',
        isGuestMode: false,
      });
    });
  });

  describe('tryResolveUserKey', () => {
    it('should return null when userId is undefined', async () => {
      const result = await resolver.tryResolveUserKey(undefined, AIProvider.ZaiCoding);

      expect(result).toBeNull();
      expect(mockPrisma.userApiKey.findFirst).not.toHaveBeenCalled();
    });

    it('should still look up the user row (and return null when none) with the env key unset', async () => {
      delete process.env.API_KEY_ENCRYPTION_KEY;
      const noEncryptionResolver = new ApiKeyResolver(mockPrisma as unknown as PrismaClient);
      mockPrisma.userApiKey.findFirst.mockResolvedValue(null);

      const result = await noEncryptionResolver.tryResolveUserKey('user-123', AIProvider.ZaiCoding);

      expect(result).toBeNull();
      // No short-circuit: an empty key must not hide a stored BYOK row.
      expect(mockPrisma.userApiKey.findFirst).toHaveBeenCalledTimes(1);
    });

    it('should return user key from cache when source is "user"', async () => {
      // Pre-warm the cache via resolveApiKey
      const encryptedData = { iv: 'iv', content: 'content', tag: 'tag' };
      mockPrisma.userApiKey.findFirst.mockResolvedValue(encryptedData);
      mockDecryptApiKey.mockReturnValue('cached-zai-key');

      await resolver.resolveApiKey('user-123', AIProvider.ZaiCoding);
      mockPrisma.userApiKey.findFirst.mockClear();

      // Now tryResolveUserKey should hit the cache, NOT the DB.
      const result = await resolver.tryResolveUserKey('user-123', AIProvider.ZaiCoding);

      expect(result).toBe('cached-zai-key');
      expect(mockPrisma.userApiKey.findFirst).not.toHaveBeenCalled();
    });

    it('should return null on cache hit when source is "system" (user has no key)', async () => {
      // Pre-warm cache with system-source result (this is the path for
      // OpenRouter when user has no key — system key + isGuestMode=true).
      mockPrisma.userApiKey.findFirst.mockResolvedValue(null);

      await resolver.resolveApiKey('user-123', AIProvider.OpenRouter); // system fallback
      mockPrisma.userApiKey.findFirst.mockClear();

      // tryResolveUserKey should NOT honor the system-source cache hit —
      // returning null triggers fallthrough correctly.
      const result = await resolver.tryResolveUserKey('user-123', AIProvider.OpenRouter);

      expect(result).toBeNull();
      // Should also NOT hit the DB — we've decided based on cached source.
      expect(mockPrisma.userApiKey.findFirst).not.toHaveBeenCalled();
    });

    it('should write user-source cache entry on cache miss + DB hit', async () => {
      // First call: cache miss, DB hit, writes cache.
      const encryptedData = { iv: 'iv', content: 'content', tag: 'tag' };
      mockPrisma.userApiKey.findFirst.mockResolvedValue(encryptedData);
      mockDecryptApiKey.mockReturnValue('zai-user-key');

      const firstCall = await resolver.tryResolveUserKey('user-123', AIProvider.ZaiCoding);
      expect(firstCall).toBe('zai-user-key');
      expect(mockPrisma.userApiKey.findFirst).toHaveBeenCalledTimes(1);

      // Second call: cache hit, no DB call.
      mockPrisma.userApiKey.findFirst.mockClear();
      const secondCall = await resolver.tryResolveUserKey('user-123', AIProvider.ZaiCoding);
      expect(secondCall).toBe('zai-user-key');
      expect(mockPrisma.userApiKey.findFirst).not.toHaveBeenCalled();
    });

    it('should NOT cache the null path — re-reads DB on every call (accepted overhead)', async () => {
      // The auto-fallthrough majority path: user has no key for the requested
      // provider. ApiKeyResolver intentionally does NOT write a "no key"
      // sentinel here (would muddy resolveApiKey's source: 'system' semantics
      // for providers like zai-coding that have no system fallback). This test
      // locks in that invariant — if a future refactor adds caching here, the
      // second-call DB-call assertion catches it.
      mockPrisma.userApiKey.findFirst.mockResolvedValue(null);

      const result = await resolver.tryResolveUserKey('user-123', AIProvider.ZaiCoding);
      expect(result).toBeNull();
      expect(mockPrisma.userApiKey.findFirst).toHaveBeenCalledTimes(1);

      const secondResult = await resolver.tryResolveUserKey('user-123', AIProvider.ZaiCoding);
      expect(secondResult).toBeNull();
      expect(mockPrisma.userApiKey.findFirst).toHaveBeenCalledTimes(2);
    });
  });

  describe('resolveProviderRoutingOptOut', () => {
    const row = (providerRoutingOptOut: boolean) => ({
      iv: 'iv',
      content: 'content',
      tag: 'tag',
      providerRoutingOptOut,
    });

    it('returns true for an active OpenRouter row with the flag set', async () => {
      mockPrisma.userApiKey.findFirst.mockResolvedValue(row(true));
      mockDecryptApiKey.mockReturnValue('user-or-key');

      expect(await resolver.resolveProviderRoutingOptOut('user-123')).toBe(true);
    });

    it('returns false for a row with the flag unset', async () => {
      mockPrisma.userApiKey.findFirst.mockResolvedValue(row(false));
      mockDecryptApiKey.mockReturnValue('user-or-key');

      expect(await resolver.resolveProviderRoutingOptOut('user-123')).toBe(false);
    });

    it('returns false when the user has no row', async () => {
      mockPrisma.userApiKey.findFirst.mockResolvedValue(null);

      expect(await resolver.resolveProviderRoutingOptOut('user-123')).toBe(false);
    });

    it('asks for active OpenRouter rows only, so an inactive row reads as no row', async () => {
      mockPrisma.userApiKey.findFirst.mockResolvedValue(null);

      await resolver.resolveProviderRoutingOptOut('user-123');

      expect(mockPrisma.userApiKey.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            user: { discordId: 'user-123' },
            provider: AIProvider.OpenRouter,
            isActive: true,
          },
        })
      );
    });

    it('costs one DB read when resolveApiKey ran first', async () => {
      mockPrisma.userApiKey.findFirst.mockResolvedValue(row(true));
      mockDecryptApiKey.mockReturnValue('user-or-key');

      await resolver.resolveApiKey('user-123', AIProvider.OpenRouter);
      const optOut = await resolver.resolveProviderRoutingOptOut('user-123');

      expect(optOut).toBe(true);
      expect(mockPrisma.userApiKey.findFirst).toHaveBeenCalledTimes(1);
    });

    it('costs one DB read when tryResolveUserKey ran first', async () => {
      mockPrisma.userApiKey.findFirst.mockResolvedValue(row(true));
      mockDecryptApiKey.mockReturnValue('user-or-key');

      await resolver.tryResolveUserKey('user-123', AIProvider.OpenRouter);
      const optOut = await resolver.resolveProviderRoutingOptOut('user-123');

      expect(optOut).toBe(true);
      expect(mockPrisma.userApiKey.findFirst).toHaveBeenCalledTimes(1);
    });

    it('populates the shared entry so a later resolveApiKey costs no extra read', async () => {
      mockPrisma.userApiKey.findFirst.mockResolvedValue(row(true));
      mockDecryptApiKey.mockReturnValue('user-or-key');

      await resolver.resolveProviderRoutingOptOut('user-123');
      await resolver.resolveApiKey('user-123', AIProvider.OpenRouter);

      expect(mockPrisma.userApiKey.findFirst).toHaveBeenCalledTimes(1);
    });

    it('returns false with zero DB reads when a system-source entry is cached', async () => {
      mockPrisma.userApiKey.findFirst.mockResolvedValue(null);
      await resolver.resolveApiKey('user-123', AIProvider.OpenRouter);
      mockPrisma.userApiKey.findFirst.mockClear();

      expect(await resolver.resolveProviderRoutingOptOut('user-123')).toBe(false);
      expect(mockPrisma.userApiKey.findFirst).not.toHaveBeenCalled();
    });

    it('returns false (does not throw) when the DB read fails', async () => {
      mockPrisma.userApiKey.findFirst.mockRejectedValue(new Error('db blip'));

      await expect(resolver.resolveProviderRoutingOptOut('user-123')).resolves.toBe(false);
      expect(mockLogger.warn).toHaveBeenCalled();
    });

    it('returns false (does not throw) when the stored key will not decrypt', async () => {
      mockPrisma.userApiKey.findFirst.mockResolvedValue(row(true));
      mockDecryptApiKey.mockImplementation(() => {
        throw new Error('bad tag');
      });

      await expect(resolver.resolveProviderRoutingOptOut('user-123')).resolves.toBe(false);
    });

    it('does not warn a second time for an undecryptable key (the read already warned)', async () => {
      mockPrisma.userApiKey.findFirst.mockResolvedValue(row(true));
      mockDecryptApiKey.mockImplementation(() => {
        throw new Error('bad tag');
      });

      await expect(resolver.resolveProviderRoutingOptOut('user-123')).resolves.toBe(false);

      const optOutWarns = mockLogger.warn.mock.calls.filter(
        call => call[1] === 'Provider routing opt-out lookup failed; treating as off'
      );
      expect(optOutWarns).toHaveLength(0);
      expect(mockLogger.debug).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'user-123' }),
        'Provider routing opt-out lookup failed; treating as off'
      );
    });

    it('re-reads after invalidateUserCache', async () => {
      mockPrisma.userApiKey.findFirst.mockResolvedValue(row(false));
      mockDecryptApiKey.mockReturnValue('user-or-key');
      expect(await resolver.resolveProviderRoutingOptOut('user-123')).toBe(false);

      mockPrisma.userApiKey.findFirst.mockResolvedValue(row(true));
      resolver.invalidateUserCache('user-123');

      expect(await resolver.resolveProviderRoutingOptOut('user-123')).toBe(true);
      expect(mockPrisma.userApiKey.findFirst).toHaveBeenCalledTimes(2);
    });
  });

  describe('encryption key not configured', () => {
    it('should use system key with guest mode when encryption key not provided and the user has no row', async () => {
      delete process.env.API_KEY_ENCRYPTION_KEY;
      const resolverNoEncryption = new ApiKeyResolver(mockPrisma as unknown as PrismaClient);
      mockPrisma.userApiKey.findFirst.mockResolvedValue(null);

      const result = await resolverNoEncryption.resolveApiKey('user-123', AIProvider.OpenRouter);

      // The lookup always runs now; no row means guest, as before
      expect(mockPrisma.userApiKey.findFirst).toHaveBeenCalledTimes(1);
      expect(result).toEqual({
        apiKey: 'system-openrouter-key',
        source: 'system',
        provider: AIProvider.OpenRouter,
        userId: 'user-123',
        isGuestMode: true, // Guest mode - restricted to free models
      });
    });

    it('should not warn at construction when the env encryption key is set', () => {
      mockLogger.warn.mockClear();
      new ApiKeyResolver(mockPrisma as unknown as PrismaClient);

      expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    it('should warn at construction when the env encryption key is unset', () => {
      delete process.env.API_KEY_ENCRYPTION_KEY;

      mockLogger.warn.mockClear();
      new ApiKeyResolver(mockPrisma as unknown as PrismaClient);

      expect(mockLogger.warn).toHaveBeenCalledTimes(1);
      expect(mockLogger.warn).toHaveBeenCalledWith(
        { component: 'ApiKeyResolver' },
        expect.stringContaining(
          'API_KEY_ENCRYPTION_KEY (or API_KEY_ENCRYPTION_KEY_PREVIOUS) missing or malformed'
        )
      );
    });

    it('should warn at construction when the key is valid but API_KEY_ENCRYPTION_KEY_NEXT is malformed', () => {
      process.env.API_KEY_ENCRYPTION_KEY_NEXT = 'not-hex';

      mockLogger.warn.mockClear();
      new ApiKeyResolver(mockPrisma as unknown as PrismaClient);

      expect(mockLogger.warn).toHaveBeenCalledTimes(1);
      expect(mockLogger.warn).toHaveBeenCalledWith(
        { component: 'ApiKeyResolver' },
        expect.stringContaining('API_KEY_ENCRYPTION_KEY_NEXT malformed')
      );
    });
  });
});

describe('safe OpenRouter key helpers', () => {
  // Both helpers are never-throwing by contract: the quota-fallback paths
  // call them INSIDE error handling, where a fresh throw would replace the
  // original quota error being propagated.
  it('resolveSystemOpenRouterKey returns the system key and undefined on user-source or throw', async () => {
    const resolver = new ApiKeyResolver({} as never);
    const spy = vi.spyOn(resolver, 'resolveApiKey');

    spy.mockResolvedValueOnce({
      apiKey: 'sk-system',
      source: 'system',
      provider: AIProvider.OpenRouter,
      isGuestMode: true,
    });
    expect(await resolver.resolveSystemOpenRouterKey()).toBe('sk-system');

    spy.mockRejectedValueOnce(new Error('no key configured'));
    expect(await resolver.resolveSystemOpenRouterKey()).toBeUndefined();
  });

  it('resolveUserOpenRouterKey returns the BYOK key only, undefined on system-source or throw', async () => {
    const resolver = new ApiKeyResolver({} as never);
    const spy = vi.spyOn(resolver, 'resolveApiKey');

    spy.mockResolvedValueOnce({
      apiKey: 'sk-user',
      source: 'user',
      provider: AIProvider.OpenRouter,
      userId: '123',
      isGuestMode: false,
    });
    expect(await resolver.resolveUserOpenRouterKey('123')).toBe('sk-user');

    // System-source = the user has no key of their own — deliberately rejected.
    spy.mockResolvedValueOnce({
      apiKey: 'sk-system',
      source: 'system',
      provider: AIProvider.OpenRouter,
      userId: '123',
      isGuestMode: true,
    });
    expect(await resolver.resolveUserOpenRouterKey('123')).toBeUndefined();

    spy.mockRejectedValueOnce(new Error('db blip'));
    expect(await resolver.resolveUserOpenRouterKey('123')).toBeUndefined();
  });
});
