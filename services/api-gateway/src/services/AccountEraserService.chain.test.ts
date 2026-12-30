/**
 * Real-chain test for the provider-voice purge at account erase.
 *
 * Runs the real AccountEraserService.erase, the real key resolver (with a real
 * encrypted key row), the real purgeProviderVoices and the real ElevenLabs
 * client. Only fetch, the Prisma client and AccountDeletionService are faked.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AI_ENDPOINTS, AIProvider } from '@tzurot/common-types/constants/ai';
import { encryptApiKey } from '@tzurot/common-types/utils/encryption';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { AccountEraserService } from './AccountEraserService.js';

const { mockDeleteAccount } = vi.hoisted(() => ({ mockDeleteAccount: vi.fn() }));

vi.mock('./AccountDeletionService.js', () => ({
  AccountDeletionService: function MockDeletionService() {
    return { deleteAccount: mockDeleteAccount };
  },
  RetentionIneligibleError: class MockRetentionIneligibleError extends Error {},
}));
vi.mock('./AuthMiddleware.js', () => ({
  getOrCreateUserService: vi.fn(() => ({ invalidateUser: vi.fn() })),
}));

const ENCRYPTION_KEY = 'ab'.repeat(32);
const ELEVEN = AI_ENDPOINTS.ELEVENLABS_BASE_URL;

function summaryFixture() {
  return {
    personas: 1,
    characters: 0,
    conversationMessages: 0,
    memories: 0,
    facts: 0,
    factsSweptByTag: 0,
    pendingMemories: 0,
    diagnosticLogs: 0,
    commandEvents: 0,
    characterSlugs: [],
    characterIds: [],
    characterNames: [],
    keptCharacterNames: [],
    charactersReHomed: 0,
    clearedChannelIds: [],
    feedbackMessageIds: [],
    auditLogId: null,
  };
}

function makePrisma() {
  const row = encryptApiKey('el-user-key');
  return {
    user: {
      findFirst: vi.fn().mockResolvedValue({
        id: 'user-uuid',
        apiKeys: [{ provider: AIProvider.ElevenLabs, ...row }],
      }),
    },
  } as unknown as PrismaClient;
}

function makeService(prisma: PrismaClient) {
  return new AccountEraserService({
    prisma,
    redis: undefined,
    cacheInvalidationService: { invalidatePersonality: vi.fn() } as never,
    userCacheInvalidation: undefined,
    channelActivationInvalidation: undefined,
    aiQueue: undefined,
  });
}

function stubFetch(listVoices: unknown, deleteStatus = 200) {
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'DELETE') {
      return new Response(null, { status: deleteStatus });
    }
    if (url.startsWith(`${ELEVEN}/voices`)) {
      return new Response(JSON.stringify({ voices: listVoices }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function deleteUrls(fetchMock: ReturnType<typeof stubFetch>): string[] {
  return fetchMock.mock.calls
    .filter(call => (call[1] as RequestInit | undefined)?.method === 'DELETE')
    .map(call => String(call[0]));
}

describe('AccountEraserService provider-voice purge (real chain)', () => {
  beforeEach(() => {
    vi.stubEnv('API_KEY_ENCRYPTION_KEY', ENCRYPTION_KEY);
    mockDeleteAccount.mockResolvedValue(summaryFixture());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('deletes only tzurot- voices from the ElevenLabs account and reports done', async () => {
    const fetchMock = stubFetch([
      { voice_id: 'v-tzurot-1', name: 'tzurot-alpha' },
      { voice_id: 'v-mine', name: 'my-own-voice' },
      { voice_id: 'v-tzurot-2', name: 'tzurot-beta' },
    ]);

    const result = await makeService(makePrisma()).erase({
      userId: 'u1',
      discordUserId: 'd1',
      mode: 'self-serve',
    });

    expect(result.providerVoicesCleanup).toBe('done');
    expect(deleteUrls(fetchMock).sort()).toEqual(
      [`${ELEVEN}/voices/v-tzurot-1`, `${ELEVEN}/voices/v-tzurot-2`].sort()
    );
    expect(mockDeleteAccount).toHaveBeenCalledTimes(1);
  });

  it('deletes the readable ElevenLabs copies and reports incomplete when the Mistral key is corrupt', async () => {
    const elevenRow = encryptApiKey('el-user-key');
    const prisma = {
      user: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'user-uuid',
          apiKeys: [
            { provider: AIProvider.ElevenLabs, ...elevenRow },
            { provider: AIProvider.Mistral, iv: 'zz', content: 'zz', tag: 'zz' },
          ],
        }),
      },
    } as unknown as PrismaClient;
    const fetchMock = stubFetch([{ voice_id: 'v-tzurot-1', name: 'tzurot-alpha' }]);

    const result = await makeService(prisma).erase({
      userId: 'u1',
      discordUserId: 'd1',
      mode: 'self-serve',
    });

    expect(deleteUrls(fetchMock)).toEqual([`${ELEVEN}/voices/v-tzurot-1`]);
    expect(result.providerVoicesCleanup).toBe('incomplete');
  });

  it('reports incomplete and still erases when the provider delete fails', async () => {
    const fetchMock = stubFetch([{ voice_id: 'v-tzurot-1', name: 'tzurot-alpha' }], 500);

    const result = await makeService(makePrisma()).erase({
      userId: 'u1',
      discordUserId: 'd1',
      mode: 'self-serve',
    });

    expect(result.providerVoicesCleanup).toBe('incomplete');
    expect(deleteUrls(fetchMock)).toEqual([`${ELEVEN}/voices/v-tzurot-1`]);
    expect(mockDeleteAccount).toHaveBeenCalledTimes(1);
  });

  it('resolves the erase when the listing hangs past the budget (fake timers)', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
      })
    );

    const pending = makeService(makePrisma()).erase({
      userId: 'u1',
      discordUserId: 'd1',
      mode: 'self-serve',
    });
    await vi.advanceTimersByTimeAsync(30_000);
    const result = await pending;

    expect(result.providerVoicesCleanup).toBe('incomplete');
    expect(mockDeleteAccount).toHaveBeenCalledTimes(1);
  });
});
