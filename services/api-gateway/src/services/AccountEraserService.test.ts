import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Queue } from 'bullmq';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { Redis } from 'ioredis';
import {
  SystemSettingsService,
  registerSystemSettings,
  resetSystemSettingsRegistration,
} from '@tzurot/common-types/services/SystemSettingsService';
import type { ConversationSyncEditHooks } from '@tzurot/conversation-history';
import { AccountEraserService } from './AccountEraserService.js';
import { RetentionIneligibleError, type AccountDeletionSummary } from './AccountDeletionService.js';
import type { AudioProviderId } from '@tzurot/common-types/types/audio-provider';

const {
  mockDeleteAccount,
  mockDeletionServiceCtor,
  mockProvisioningInvalidate,
  mockDisableAll,
  mockClearModeEndedMarkers,
  mockUserCacheInvalidate,
  mockDeleteAvatars,
  mockResolveKeys,
  mockPurge,
  mockSettleOffDb,
} = vi.hoisted(() => ({
  mockDeleteAccount: vi.fn(),
  mockDeletionServiceCtor: vi.fn(),
  mockProvisioningInvalidate: vi.fn(),
  mockDisableAll: vi.fn().mockResolvedValue(undefined),
  mockClearModeEndedMarkers: vi.fn().mockResolvedValue(0),
  mockUserCacheInvalidate: vi.fn().mockResolvedValue(undefined),
  mockDeleteAvatars: vi.fn().mockResolvedValue(undefined),
  mockResolveKeys: vi.fn(),
  mockPurge: vi.fn(),
  mockSettleOffDb: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../utils/audioProviderKeyResolver.js', () => ({
  resolveAudioProviderKeys: mockResolveKeys,
}));
vi.mock('../utils/tzurotVoices.js', () => ({
  purgeProviderVoices: mockPurge,
}));
vi.mock('./retention/purgeAudit.js', () => ({
  settleOffDb: mockSettleOffDb,
}));

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  };
});
// Plain functions (not arrow mockImplementations) so `new X()` works — arrows
// have no [[Construct]]. Mirrors delete.test.ts's class-mock pattern.
vi.mock('./AccountDeletionService.js', () => ({
  AccountDeletionService: function MockDeletionService(...args: unknown[]) {
    mockDeletionServiceCtor(...args);
    return { deleteAccount: mockDeleteAccount };
  },
  RetentionIneligibleError: class MockRetentionIneligibleError extends Error {},
}));
vi.mock('./AuthMiddleware.js', () => ({
  getOrCreateUserService: vi.fn(() => ({ invalidateUser: mockProvisioningInvalidate })),
}));
vi.mock('./MemoryModeSessionManager.js', () => ({
  MemoryModeSessionManager: function MockMemoryModeManager() {
    return { disableAll: mockDisableAll };
  },
}));
vi.mock('./modeEndedStore.js', () => ({
  clearAllModeEndedMarkers: mockClearModeEndedMarkers,
}));
vi.mock('../utils/avatarPaths.js', () => ({ deleteAllAvatarVersions: mockDeleteAvatars }));

function makeSummary(overrides: Partial<AccountDeletionSummary> = {}): AccountDeletionSummary {
  return {
    personas: 1,
    characters: 2,
    conversationMessages: 0,
    memories: 0,
    facts: 0,
    factsSweptByTag: 0,
    pendingMemories: 0,
    diagnosticLogs: 0,
    commandEvents: 0,
    charactersReHomed: 0,
    characterNames: ['XBot', 'YBot'],
    keptCharacterNames: [],
    characterSlugs: ['xbot', 'ybot'],
    characterIds: ['x1', 'x2'],
    reHomedCharacterIds: [],
    clearedChannelIds: [],
    feedbackMessageIds: [],
    auditLogId: null,
    ...overrides,
  };
}

function makeDeps({
  withRedis = true,
  withUserCacheInvalidation = true,
  withChannelActivationInvalidation = true,
  withAiQueue = true,
  withOwnerChannelDeleteQueue = true,
}: {
  withRedis?: boolean;
  withUserCacheInvalidation?: boolean;
  withChannelActivationInvalidation?: boolean;
  withAiQueue?: boolean;
  withOwnerChannelDeleteQueue?: boolean;
} = {}) {
  const invalidatePersonality = vi.fn().mockResolvedValue(undefined);
  const invalidateChannel = vi.fn().mockResolvedValue(undefined);
  const queueAdd = vi.fn().mockResolvedValue({ id: 'job-1' });
  const ownerChannelDeleteAdd = vi.fn().mockResolvedValue({ id: 'job-del-1' });
  const deps = {
    prisma: {} as PrismaClient,
    redis: withRedis ? ({} as Redis) : undefined,
    cacheInvalidationService: { invalidatePersonality } as never,
    userCacheInvalidation: withUserCacheInvalidation
      ? ({ invalidateUser: mockUserCacheInvalidate } as never)
      : undefined,
    channelActivationInvalidation: withChannelActivationInvalidation
      ? ({ invalidateChannel } as never)
      : undefined,
    aiQueue: withAiQueue ? ({ add: queueAdd } as never) : undefined,
    ownerChannelDeleteQueue: withOwnerChannelDeleteQueue
      ? ({ add: ownerChannelDeleteAdd } as never)
      : undefined,
  };
  return { deps, invalidatePersonality, invalidateChannel, queueAdd, ownerChannelDeleteAdd };
}

describe('AccountEraserService.erase', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDisableAll.mockResolvedValue(undefined);
    mockClearModeEndedMarkers.mockResolvedValue(0);
    mockUserCacheInvalidate.mockResolvedValue(undefined);
    mockDeleteAvatars.mockResolvedValue(undefined);
    mockResolveKeys.mockResolvedValue({ keys: new Map(), unreadable: [] });
    mockPurge.mockResolvedValue('done');
    mockSettleOffDb.mockResolvedValue(undefined);
  });

  afterEach(() => {
    resetSystemSettingsRegistration();
  });

  it('wires buildConversationSyncEditHooks(prisma, factExtractionQueue) into AccountDeletionService', async () => {
    mockDeleteAccount.mockResolvedValue(makeSummary({ characterIds: [], characterSlugs: [] }));
    const factQueueAdd = vi.fn().mockResolvedValue({ id: 'fact-job-1' });
    const { deps } = makeDeps();
    const factExtractionQueue = { add: factQueueAdd } as unknown as Queue;

    const settings = new SystemSettingsService({
      adminSettings: {
        findUnique: vi.fn().mockResolvedValue({ systemSettings: { extractionEnabled: true } }),
      },
    } as unknown as PrismaClient);
    await settings.prime();
    registerSystemSettings(settings);

    await new AccountEraserService({ ...deps, factExtractionQueue }).erase({
      userId: 'u1',
      discordUserId: 'd1',
      mode: 'self-serve',
    });

    expect(mockDeletionServiceCtor).toHaveBeenCalledTimes(1);
    const [passedPrisma, passedHooks] = mockDeletionServiceCtor.mock.calls[0] as [
      PrismaClient,
      ConversationSyncEditHooks,
    ];
    expect(passedPrisma).toBe(deps.prisma);
    expect(typeof passedHooks.writeMemoryContent).toBe('function');
    expect(typeof passedHooks.enqueueFactExtraction).toBe('function');

    await passedHooks.enqueueFactExtraction?.({
      channelId: '123456789012345678',
      personalityId: '550e8400-e29b-41d4-a716-446655440000',
      sourceMemoryIds: ['550e8400-e29b-41d4-a716-446655440099'],
    });
    expect(factQueueAdd).toHaveBeenCalledTimes(1);
  });

  it('runs the DB erase in the given mode, then off-DB cleanup over the deleted set', async () => {
    const summary = makeSummary();
    mockDeleteAccount.mockResolvedValue(summary);
    const { deps, invalidatePersonality } = makeDeps();

    const result = await new AccountEraserService(deps).erase({
      userId: 'u1',
      discordUserId: 'd1',
      mode: 'retention',
    });

    // The mode + ids cross the seam into the DB half.
    expect(mockDeleteAccount).toHaveBeenCalledWith('u1', 'd1', 'retention', null);
    // Provisioning-cache eviction (this process) + cross-process broadcast, both keyed on discordId.
    expect(mockProvisioningInvalidate).toHaveBeenCalledWith('d1');
    expect(mockUserCacheInvalidate).toHaveBeenCalledWith('d1');
    // Ended-marker sweep runs alongside the live memory-mode sweeps.
    expect(mockClearModeEndedMarkers).toHaveBeenCalledWith(deps.redis, 'd1');
    // Per-character cache invalidation + avatar unlink over the DELETED characters only.
    expect(invalidatePersonality).toHaveBeenCalledWith('x1');
    expect(invalidatePersonality).toHaveBeenCalledWith('x2');
    expect(mockDeleteAvatars).toHaveBeenCalledWith('xbot', expect.any(String));
    expect(mockDeleteAvatars).toHaveBeenCalledWith('ybot', expect.any(String));
    // The result is the summary plus the provider-voice purge outcome (no keys: nothing to purge).
    expect(result).toEqual({ ...summary, providerVoicesCleanup: 'done' });
  });

  it('passes self-serve mode straight through', async () => {
    mockDeleteAccount.mockResolvedValue(makeSummary({ characterIds: [], characterSlugs: [] }));
    const { deps } = makeDeps();

    await new AccountEraserService(deps).erase({
      userId: 'u1',
      discordUserId: 'd1',
      mode: 'self-serve',
    });

    expect(mockDeleteAccount).toHaveBeenCalledWith('u1', 'd1', 'self-serve', null);
  });

  it('invalidates personality cache for BOTH deleted and re-homed characters without unlinking re-homed avatars', async () => {
    const summary = makeSummary({
      characters: 1,
      charactersReHomed: 1,
      characterNames: ['Solo'],
      keptCharacterNames: ['Shared'],
      characterSlugs: ['solo'],
      characterIds: ['solo-id'],
      reHomedCharacterIds: ['shared-id'],
    });
    mockDeleteAccount.mockResolvedValue(summary);
    const { deps, invalidatePersonality } = makeDeps();

    await new AccountEraserService(deps).erase({
      userId: 'u1',
      discordUserId: 'd1',
      mode: 'self-serve',
    });

    expect(invalidatePersonality).toHaveBeenCalledWith('solo-id');
    expect(invalidatePersonality).toHaveBeenCalledWith('shared-id');
    expect(invalidatePersonality).toHaveBeenCalledTimes(2);
    // Avatars are unlinked ONLY for deleted characters, never re-homed survivors.
    expect(mockDeleteAvatars).toHaveBeenCalledTimes(1);
    expect(mockDeleteAvatars).toHaveBeenCalledWith('solo', expect.any(String));
  });

  it('still succeeds when the cross-process broadcast throws (best-effort swallow)', async () => {
    mockDeleteAccount.mockResolvedValue(makeSummary());
    mockUserCacheInvalidate.mockRejectedValue(new Error('redis down'));
    const { deps } = makeDeps();

    await expect(
      new AccountEraserService(deps).erase({
        userId: 'u1',
        discordUserId: 'd1',
        mode: 'self-serve',
      })
    ).resolves.toBeDefined();
    // Synchronous in-process eviction still happened despite the broadcast failing.
    expect(mockProvisioningInvalidate).toHaveBeenCalledWith('d1');
  });

  it('skips the redis-backed memory-mode sweep when no redis is configured', async () => {
    mockDeleteAccount.mockResolvedValue(makeSummary());
    const { deps, invalidatePersonality } = makeDeps({ withRedis: false });

    await new AccountEraserService(deps).erase({
      userId: 'u1',
      discordUserId: 'd1',
      mode: 'self-serve',
    });

    // No redis → no memory-mode sweep (the ONLY step gated on `redis` now that
    // the user-cache broadcast is gated on the injected `userCacheInvalidation`
    // singleton instead).
    expect(mockDisableAll).not.toHaveBeenCalled();
    expect(mockClearModeEndedMarkers).not.toHaveBeenCalled();
    // … but the non-redis cleanup (provisioning evict, broadcast, per-char
    // cache, avatars) still runs.
    expect(mockProvisioningInvalidate).toHaveBeenCalledWith('d1');
    expect(mockUserCacheInvalidate).toHaveBeenCalledWith('d1');
    expect(invalidatePersonality).toHaveBeenCalledWith('x1');
    expect(mockDeleteAvatars).toHaveBeenCalledWith('xbot', expect.any(String));
  });

  it('skips the broadcast when no userCacheInvalidation is injected', async () => {
    mockDeleteAccount.mockResolvedValue(makeSummary());
    const { deps } = makeDeps({ withUserCacheInvalidation: false });

    await expect(
      new AccountEraserService(deps).erase({
        userId: 'u1',
        discordUserId: 'd1',
        mode: 'self-serve',
      })
    ).resolves.toBeDefined();

    expect(mockUserCacheInvalidate).not.toHaveBeenCalled();
    // Synchronous in-process eviction is unaffected by the broadcast dep.
    expect(mockProvisioningInvalidate).toHaveBeenCalledWith('d1');
  });

  it('invalidates channelActivationInvalidation for each clearedChannelId', async () => {
    const { deps, invalidateChannel } = makeDeps();
    const ok = await new AccountEraserService(deps).cleanupOffDb('d1', {
      characterSlugs: [],
      characterIds: [],
      reHomedCharacterIds: ['shared-id'],
      clearedChannelIds: ['ch-1', 'ch-2'],
    });

    expect(ok).toBe(true);
    expect(invalidateChannel).toHaveBeenCalledWith('ch-1');
    expect(invalidateChannel).toHaveBeenCalledWith('ch-2');
    expect(invalidateChannel).toHaveBeenCalledTimes(2);
  });

  it('swallows channelActivationInvalidation errors and returns false from cleanupOffDb', async () => {
    const { deps, invalidateChannel } = makeDeps();
    invalidateChannel.mockRejectedValueOnce(new Error('redis down'));

    const ok = await new AccountEraserService(deps).cleanupOffDb('d1', {
      characterSlugs: [],
      characterIds: [],
      clearedChannelIds: ['ch-1'],
    });

    expect(ok).toBe(false);
    expect(invalidateChannel).toHaveBeenCalledWith('ch-1');
  });

  it('swallows personality cacheInvalidationService errors and returns false from cleanupOffDb', async () => {
    const { deps, invalidatePersonality } = makeDeps();
    invalidatePersonality.mockRejectedValueOnce(new Error('redis down'));

    const ok = await new AccountEraserService(deps).cleanupOffDb('d1', {
      characterSlugs: [],
      characterIds: ['char-1'],
    });

    expect(ok).toBe(false);
    expect(invalidatePersonality).toHaveBeenCalledWith('char-1');
  });

  it('swallows clearAllModeEndedMarkers errors, keeps sibling sweeps running, and returns false', async () => {
    const { deps } = makeDeps();
    mockClearModeEndedMarkers.mockRejectedValueOnce(new Error('redis down'));

    const ok = await new AccountEraserService(deps).cleanupOffDb('d1', {
      characterSlugs: [],
      characterIds: [],
    });

    expect(ok).toBe(false);
    expect(mockDisableAll).toHaveBeenCalledTimes(2);
    expect(mockClearModeEndedMarkers).toHaveBeenCalledWith(deps.redis, 'd1');
  });

  describe('voice cleanup', () => {
    it('enqueues the erased characters slugs and keeps cleanupOffDb true on success', async () => {
      const { deps, queueAdd } = makeDeps();
      const ok = await new AccountEraserService(deps).cleanupOffDb('d1', {
        characterSlugs: ['erased-a', 'erased-b'],
        characterIds: [],
      });

      expect(ok).toBe(true);
      expect(queueAdd).toHaveBeenCalledTimes(1);
      expect(queueAdd.mock.calls[0]?.[1]).toMatchObject({ slugs: ['erased-a', 'erased-b'] });
    });

    it('makes cleanupOffDb false when the voice-cleanup enqueue fails', async () => {
      const { deps, queueAdd } = makeDeps();
      queueAdd.mockRejectedValueOnce(new Error('redis down'));

      const ok = await new AccountEraserService(deps).cleanupOffDb('d1', {
        characterSlugs: ['erased-a'],
        characterIds: [],
      });

      expect(ok).toBe(false);
      expect(queueAdd).toHaveBeenCalledTimes(1);
    });

    it('enqueues nothing and stays true when no characters were erased', async () => {
      const { deps, queueAdd } = makeDeps();
      const ok = await new AccountEraserService(deps).cleanupOffDb('d1', {
        characterSlugs: [],
        characterIds: [],
      });

      expect(ok).toBe(true);
      expect(queueAdd).not.toHaveBeenCalled();
    });

    it('retries the enqueue for the self-serve erase only', async () => {
      vi.useFakeTimers();
      try {
        const { deps, queueAdd } = makeDeps({ withAiQueue: true });
        queueAdd.mockRejectedValueOnce(new Error('redis timeout'));
        mockDeleteAccount.mockResolvedValue(makeSummary({ characterSlugs: ['erased-a'] }));

        const pending = new AccountEraserService(deps).erase({
          userId: 'u1',
          discordUserId: 'd1',
          mode: 'self-serve',
        });
        await vi.runAllTimersAsync();
        await pending;

        expect(queueAdd).toHaveBeenCalledTimes(2);
        expect(queueAdd.mock.calls[0]?.[2]).toMatchObject({ jobId: expect.any(String) });
        expect(queueAdd.mock.calls[1]?.[2]).toEqual(queueAdd.mock.calls[0]?.[2]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not retry the enqueue for the retention erase', async () => {
      const { deps, queueAdd } = makeDeps({ withAiQueue: true });
      queueAdd.mockRejectedValueOnce(new Error('redis timeout'));
      mockDeleteAccount.mockResolvedValue(makeSummary({ characterSlugs: ['erased-a'] }));

      await new AccountEraserService(deps).erase({
        userId: 'u1',
        discordUserId: 'd1',
        mode: 'retention',
      });

      expect(queueAdd).toHaveBeenCalledTimes(1);
    });
  });

  describe('provider voice purge', () => {
    const keys = new Map([['elevenlabs', 'el-secret-key-1']]);
    const noneUnreadable: AudioProviderId[] = [];

    it('reads the provider keys before deleteAccount removes the user row', async () => {
      mockResolveKeys.mockResolvedValue({ keys, unreadable: noneUnreadable });
      mockDeleteAccount.mockResolvedValue(makeSummary());
      const { deps } = makeDeps();

      await new AccountEraserService(deps).erase({
        userId: 'u1',
        discordUserId: 'd1',
        mode: 'self-serve',
      });

      expect(mockResolveKeys.mock.invocationCallOrder[0]).toBeLessThan(
        mockDeleteAccount.mock.invocationCallOrder[0] ?? Infinity
      );
      expect(mockPurge).toHaveBeenCalledWith(keys);
    });

    it('purges the readable key and reports incomplete when another stored key is unreadable', async () => {
      mockResolveKeys.mockResolvedValue({
        keys: new Map([['elevenlabs', 'el-secret-key-1']]),
        unreadable: ['mistral'],
      });
      mockPurge.mockResolvedValue('done');
      mockDeleteAccount.mockResolvedValue(makeSummary());
      const { deps } = makeDeps();

      const result = await new AccountEraserService(deps).erase({
        userId: 'u1',
        discordUserId: 'd1',
        mode: 'self-serve',
      });

      expect(mockPurge).toHaveBeenCalledWith(new Map([['elevenlabs', 'el-secret-key-1']]));
      expect(result).toMatchObject({ providerVoicesCleanup: 'incomplete' });
    });

    it('does not fetch when deleteAccount throws', async () => {
      mockResolveKeys.mockResolvedValue({ keys, unreadable: noneUnreadable });
      mockDeleteAccount.mockRejectedValue(new Error('db down'));
      const { deps } = makeDeps();

      await expect(
        new AccountEraserService(deps).erase({
          userId: 'u1',
          discordUserId: 'd1',
          mode: 'self-serve',
        })
      ).rejects.toThrow('db down');
      expect(mockPurge).not.toHaveBeenCalled();
    });

    it('does not purge on the retention-ineligible path (null)', async () => {
      mockResolveKeys.mockResolvedValue({ keys, unreadable: noneUnreadable });
      mockDeleteAccount.mockRejectedValue(new RetentionIneligibleError());
      const { deps } = makeDeps();

      const result = await new AccountEraserService(deps).erase({
        userId: 'u1',
        discordUserId: 'd1',
        mode: 'retention',
      });

      expect(result).toBeNull();
      expect(mockPurge).not.toHaveBeenCalled();
    });

    it('reports incomplete and still erases when the keys cannot be read (errorResponse)', async () => {
      mockResolveKeys.mockResolvedValue({
        errorResponse: { error: 'NOT_FOUND', message: 'User not found', timestamp: 'x' },
      });
      mockDeleteAccount.mockResolvedValue(makeSummary());
      const { deps } = makeDeps();

      const result = await new AccountEraserService(deps).erase({
        userId: 'u1',
        discordUserId: 'd1',
        mode: 'self-serve',
      });

      expect(result).toMatchObject({ providerVoicesCleanup: 'incomplete' });
      expect(mockPurge).not.toHaveBeenCalled();
    });

    it('reports incomplete and still erases when reading the keys throws', async () => {
      mockResolveKeys.mockRejectedValue(new Error('decrypt failed'));
      mockDeleteAccount.mockResolvedValue(makeSummary());
      const { deps } = makeDeps();

      const result = await new AccountEraserService(deps).erase({
        userId: 'u1',
        discordUserId: 'd1',
        mode: 'self-serve',
      });

      expect(result).toMatchObject({ providerVoicesCleanup: 'incomplete' });
      expect(mockPurge).not.toHaveBeenCalled();
    });

    it('keeps an incomplete purge out of the off-DB ledger (settles done)', async () => {
      mockResolveKeys.mockResolvedValue({ keys, unreadable: noneUnreadable });
      mockPurge.mockResolvedValue('incomplete');
      mockDeleteAccount.mockResolvedValue(makeSummary({ auditLogId: 'audit-1' }));
      const { deps } = makeDeps();

      const result = await new AccountEraserService(deps).erase({
        userId: 'u1',
        discordUserId: 'd1',
        mode: 'retention',
      });

      expect(result).toMatchObject({ providerVoicesCleanup: 'incomplete' });
      expect(mockSettleOffDb).toHaveBeenCalledWith(deps.prisma, 'audit-1', 'done');
    });
  });

  describe('owner-channel feedback deletion enqueue', () => {
    it('enqueues owner-channel delete jobs for collected feedbackMessageIds', async () => {
      mockDeleteAccount.mockResolvedValue(
        makeSummary({
          characterSlugs: [],
          feedbackMessageIds: ['830000000000000011', '830000000000000022'],
        })
      );
      const { deps, ownerChannelDeleteAdd } = makeDeps();

      await new AccountEraserService(deps).erase({
        userId: 'u1',
        discordUserId: 'd1',
        mode: 'self-serve',
      });

      expect(ownerChannelDeleteAdd).toHaveBeenCalledTimes(1);
      expect(ownerChannelDeleteAdd.mock.calls[0]?.[1]).toMatchObject({
        messageIds: ['830000000000000011', '830000000000000022'],
      });
    });

    it('never throws or blocks erase when ownerChannelDeleteQueue is missing or rejects', async () => {
      mockDeleteAccount.mockResolvedValue(
        makeSummary({
          characterSlugs: [],
          feedbackMessageIds: ['830000000000000011'],
          auditLogId: 'audit-fb-1',
        })
      );
      const { deps } = makeDeps({ withOwnerChannelDeleteQueue: false });

      const result = await new AccountEraserService(deps).erase({
        userId: 'u1',
        discordUserId: 'd1',
        mode: 'retention',
      });

      expect(result).not.toBeNull();
      expect(mockSettleOffDb).toHaveBeenCalledWith(deps.prisma, 'audit-fb-1', 'failed');
    });
  });
});
