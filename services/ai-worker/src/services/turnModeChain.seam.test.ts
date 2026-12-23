/**
 * Seam test: the job's turn mode decides retrieval and memory writes.
 *
 * Runs the real chain `buildConversationContext` →
 * `ConversationalRAGService.generateResponse`, with the real MemoryRetriever,
 * resolveIncognito, skipped-trigger assembly and MemoryPersistenceService.
 * Faked at the external boundaries only: the model client, Prisma, the
 * memory/vector adapter, the persona lookup, the system settings source and the
 * `../redis.js` store.
 *
 * Wherever the job carries a mode, the fake store answers the OPPOSITE, so an
 * outcome that follows the store is visible.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AIMessage } from '@langchain/core/messages';
import { AIProvider } from '@tzurot/common-types/constants/ai';
import { buildFooterLines } from '@tzurot/common-types/constants/footerLines';
import { FOOTER_MODE_TAGS } from '@tzurot/common-types/constants/footerVocabulary';
import { SYSTEM_SETTINGS_FALLBACKS } from '@tzurot/common-types/schemas/api/systemSettingsRegistry';
import {
  registerSystemSettings,
  resetSystemSettingsRegistration,
  type SystemSettingsService,
} from '@tzurot/common-types/services/SystemSettingsService';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { LLMGenerationJobData } from '@tzurot/common-types/types/jobs';
import type { TurnMode } from '@tzurot/common-types/types/schemas/message';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { buildConversationContext } from '../jobs/handlers/pipeline/steps/conversationContextBuilder.js';
import type { PreparedContext } from '../jobs/handlers/pipeline/types.js';
import { ConversationalRAGService } from './ConversationalRAGService.js';
import type { PersonaResolver } from '@tzurot/identity';
import type { PgvectorMemoryAdapter } from './PgvectorMemoryAdapter.js';

const mocks = vi.hoisted(() => ({
  modelInvoke: vi.fn(),
  isFreshActive: vi.fn(),
  isIncognitoActive: vi.fn(),
}));

// EXTERNAL BOUNDARY: the model client.
vi.mock('@langchain/openai', () => ({
  ChatOpenAI: class MockChatOpenAI {
    invoke = mocks.modelInvoke;
    generate = async (messageSets: unknown[], options?: unknown) => {
      const message = await mocks.modelInvoke(messageSets[0], options);
      return { generations: [[{ message }]] };
    };
  },
}));

// EXTERNAL BOUNDARY: Redis.
vi.mock('../redis.js', () => ({
  redisService: {
    isFreshActive: (...args: unknown[]) => mocks.isFreshActive(...args),
    isIncognitoActive: (...args: unknown[]) => mocks.isIncognitoActive(...args),
  },
  visionDescriptionCache: {
    get: vi.fn().mockResolvedValue(null),
    getCanonical: vi.fn().mockResolvedValue(null),
    tryAcquireInflight: vi.fn().mockResolvedValue(true),
    isInflight: vi.fn().mockResolvedValue(false),
    releaseInflight: vi.fn().mockResolvedValue(undefined),
  },
  checkModelReasoningSupport: vi.fn().mockResolvedValue(false),
  checkModelContextLength: vi.fn().mockResolvedValue(null),
  rateLimitCache: {
    isRateLimited: vi.fn().mockResolvedValue({ rateLimited: false }),
    markRateLimited: vi.fn().mockResolvedValue(undefined),
  },
  creditExhaustionCache: {
    isCreditExhausted: vi.fn().mockResolvedValue({ exhausted: false }),
    markCreditExhausted: vi.fn().mockResolvedValue(undefined),
  },
  keyInvalidCache: {
    isKeyInvalid: vi.fn().mockResolvedValue({ invalid: false }),
    markKeyInvalid: vi.fn().mockResolvedValue(undefined),
  },
}));

const PERSONALITY: LoadedPersonality = {
  id: 'personality-1',
  slug: 'test-bot',
  ownerId: 'owner-uuid',
  name: 'TestBot',
  displayName: 'Test Bot',
  systemPrompt: 'You are a test bot',
  characterInfo: 'Test character',
  personalityTraits: 'Helpful',
  model: 'test-model',
  provider: AIProvider.OpenRouter,
  temperature: 0.7,
  maxTokens: 500,
  contextWindowTokens: 131072,
  voiceEnabled: false,
};

const PERSONAS: Record<string, string> = {
  'user-1': '00000000-0000-4000-8000-000000000001',
  'author-a': '00000000-0000-4000-8000-00000000000a',
  'author-b': '00000000-0000-4000-8000-00000000000b',
};

const queryMemories = vi.fn();
const memoryAdapter = {
  queryMemories,
  queryMemoriesWithChannelScoping: queryMemories,
  stampRetrievedMemories: vi.fn(),
  getArchiveSummaryTrigger: vi.fn().mockReturnValue(undefined),
  getEmbeddingService: vi.fn().mockReturnValue(undefined),
} as unknown as PgvectorMemoryAdapter;

const personaResolver = {
  resolveForMemory: vi.fn(async (userId: string) => ({ personaId: PERSONAS[userId] })),
  resolveToUuid: vi.fn(async (personaId: string) => personaId),
  getPersonaForPrompt: vi.fn().mockResolvedValue(null),
} as unknown as PersonaResolver;

/** The history rows the skipped triggers resolve their text from. */
const HISTORY = [
  { role: 'user', content: 'from a', personaId: PERSONAS['author-a'], discordMessageId: ['m-a'] },
  { role: 'user', content: 'from b', personaId: PERSONAS['author-b'], discordMessageId: ['m-b'] },
];

function mode(usesPast: boolean, leavesTrace: boolean): TurnMode {
  return { usesPast, leavesTrace, knowsYou: true };
}

/** The store answering the reverse of the job's mode for every user. */
function storeOpposes(turnMode: TurnMode): void {
  mocks.isFreshActive.mockResolvedValue(turnMode.usesPast);
  mocks.isIncognitoActive.mockResolvedValue(turnMode.leavesTrace);
}

/** The store answering what the job's mode says, for every user. */
function storeAgrees(turnMode: TurnMode): void {
  mocks.isFreshActive.mockResolvedValue(!turnMode.usesPast);
  mocks.isIncognitoActive.mockResolvedValue(!turnMode.leavesTrace);
}

type JobContext = LLMGenerationJobData['context'];

function makeJobContext(job: Partial<JobContext>): JobContext {
  return {
    userId: 'user-1',
    userName: 'Tester',
    channelId: 'channel-1',
    serverId: 'server-1',
    // A personal summon carries its persona. Without one resolveSummonAnonymity
    // falls back to anonymous (pinned in summon-anonymity.test.ts).
    activePersonaId: PERSONAS['user-1'],
    activePersonaName: 'Tester',
    ...job,
  } as JobContext;
}

/** One attempt at the job: the worker's chain over the job's own context object. */
async function runJob(jobContext: JobContext) {
  const prepared = {
    conversationHistory: [],
    rawConversationHistory: HISTORY,
    participants: [],
  } as unknown as PreparedContext;

  const context = buildConversationContext(jobContext, prepared, undefined, 'req-1');
  const service = new ConversationalRAGService(
    {} as unknown as PrismaClient,
    memoryAdapter,
    personaResolver
  );
  return service.generateResponse(PERSONALITY, 'hello there', context, {
    userApiKey: 'test-key',
    keyProvenance: 'user',
    effectiveTier: 'paid',
    providerRoutingOptOut: false,
    skipMemoryStorage: true,
  });
}

function runTurn(job: Partial<JobContext>) {
  return runJob(makeJobContext(job));
}

describe('turn mode through the real generation chain', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.clearAllMocks();
    registerSystemSettings({
      get: (key: keyof typeof SYSTEM_SETTINGS_FALLBACKS) =>
        key === 'factsInPromptEnabled' ? false : SYSTEM_SETTINGS_FALLBACKS[key],
    } as unknown as SystemSettingsService);
    mocks.modelInvoke.mockResolvedValue(new AIMessage('a reply'));
    queryMemories.mockResolvedValue([]);
  });

  afterEach(() => {
    resetSystemSettingsRegistration();
    vi.useRealTimers();
  });

  it.each([
    { label: 'normal', turnMode: mode(true, true), queried: true, written: true },
    { label: 'fresh', turnMode: mode(false, true), queried: false, written: true },
    { label: 'incognito', turnMode: mode(true, false), queried: true, written: false },
    { label: 'fresh and incognito', turnMode: mode(false, false), queried: false, written: false },
  ])('follows a $label job mode over an opposite store', async ({ turnMode, queried, written }) => {
    storeOpposes(turnMode);

    const response = await runTurn({ turnMode });

    expect(queryMemories.mock.calls.length > 0).toBe(queried);
    expect(response.deferredMemoryData !== undefined).toBe(written);
    expect(response.incognitoModeActive).toBe(!written);
    expect(response.freshModeEnabled).toBe(!queried);
    expect(mocks.isFreshActive).not.toHaveBeenCalled();
    expect(mocks.isIncognitoActive).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'normal', usesPast: true, leavesTrace: true },
    { label: 'fresh', usesPast: false, leavesTrace: true },
    { label: 'incognito', usesPast: true, leavesTrace: false },
  ])(
    'gives a retried $label job the same outcome after the store flips',
    async ({ usesPast, leavesTrace }) => {
      const jobContext = makeJobContext({ turnMode: mode(usesPast, leavesTrace) });
      const attempt = async () => {
        queryMemories.mockClear();
        const response = await runJob(jobContext);
        return {
          queried: queryMemories.mock.calls.length > 0,
          written: response.deferredMemoryData !== undefined,
        };
      };

      storeAgrees(mode(usesPast, leavesTrace));
      const first = await attempt();
      storeOpposes(mode(usesPast, leavesTrace));
      const retry = await attempt();

      expect(first, 'first attempt').toEqual({ queried: usesPast, written: leavesTrace });
      expect(retry, 'retry').toEqual({ queried: usesPast, written: leavesTrace });
      expect(jobContext.turnMode).toEqual(mode(usesPast, leavesTrace));
    }
  );

  it('writes no memory for a reroll whose job mode leaves no trace', async () => {
    const turnMode = mode(true, false);
    storeOpposes(turnMode);

    const response = await runTurn({
      turnMode,
      reroll: { rowId: 'row-1', attemptId: 'attempt-1', payerUserId: 'user-1' },
    });

    expect(response.deferredMemoryData).toBeUndefined();
    expect(response.incognitoKind).toBe('session');
    expect(mocks.isIncognitoActive).not.toHaveBeenCalled();
  });

  it('queries no memory for a reroll whose job mode does not use the past', async () => {
    const turnMode = mode(false, true);
    storeOpposes(turnMode);

    const response = await runTurn({
      turnMode,
      reroll: { rowId: 'row-1', attemptId: 'attempt-1', payerUserId: 'user-1' },
    });

    expect(queryMemories).not.toHaveBeenCalled();
    expect(response.freshModeEnabled).toBe(true);
    expect(response.deferredMemoryData).toBeDefined();
    expect(mocks.isFreshActive).not.toHaveBeenCalled();
  });

  it('reads no memory or facts, and writes none, under a merged no-past, no-trace job with a permissive skipped person', async () => {
    const merged = mode(false, false);
    storeOpposes(merged);
    registerSystemSettings({
      get: (key: keyof typeof SYSTEM_SETTINGS_FALLBACKS) =>
        key === 'factsInPromptEnabled' ? true : SYSTEM_SETTINGS_FALLBACKS[key],
    } as unknown as SystemSettingsService);

    const response = await runTurn({
      turnMode: merged,
      skippedMessages: [{ messageId: 'm-a', authorId: 'author-a', turnMode: mode(true, true) }],
    });

    expect(queryMemories).not.toHaveBeenCalled();
    // The fresh skip returns before persona resolution, so no personaId reaches the fact path.
    expect(personaResolver.resolveForMemory).not.toHaveBeenCalled();
    expect(response.deferredMemoryData).toBeUndefined();
    expect(response.skippedDeferredMemories).toBeUndefined();
    expect(mocks.isFreshActive).not.toHaveBeenCalled();
    expect(mocks.isIncognitoActive).not.toHaveBeenCalled();
  });

  it('footer shows fresh and incognito when one of two people set the no-past, no-trace mode', async () => {
    // The job carries the merged mode: the one person who set no-past and no-trace is the strictest.
    const response = await runTurn({
      turnMode: mode(false, false),
      skippedMessages: [{ messageId: 'm-a', authorId: 'author-a', turnMode: mode(true, true) }],
    });

    expect(response.freshModeEnabled).toBe(true);
    expect(response.incognitoModeActive).toBe(true);
    const footer = buildFooterLines({
      style: 'words',
      freshModeEnabled: response.freshModeEnabled,
      incognitoModeActive: response.incognitoModeActive,
    }).join('\n');
    expect(footer).toContain(FOOTER_MODE_TAGS.fresh.word);
    expect(footer).toContain(FOOTER_MODE_TAGS.incognito.word);
  });

  it('footer shows no fresh or incognito tag when nobody set the mode', async () => {
    const response = await runTurn({
      turnMode: mode(true, true),
      skippedMessages: [{ messageId: 'm-a', authorId: 'author-a', turnMode: mode(true, true) }],
    });

    expect(response.freshModeEnabled).toBe(false);
    expect(response.incognitoModeActive).toBe(false);
    const footer = buildFooterLines({
      style: 'words',
      freshModeEnabled: response.freshModeEnabled,
      incognitoModeActive: response.incognitoModeActive,
    }).join('\n');
    expect(footer).not.toContain(FOOTER_MODE_TAGS.fresh.word);
    expect(footer).not.toContain(FOOTER_MODE_TAGS.incognito.word);
  });

  it('lets an anonymous summon outrank a normal job mode', async () => {
    const turnMode = mode(true, true);
    storeOpposes(turnMode);

    const response = await runTurn({
      turnMode,
      isWeighIn: true,
      incognito: true,
      skippedMessages: [{ messageId: 'm-a', authorId: 'author-a', turnMode }],
    });

    expect(queryMemories).not.toHaveBeenCalled();
    expect(response.deferredMemoryData).toBeUndefined();
    expect(response.skippedDeferredMemories).toBeUndefined();
    expect(response.incognitoKind).toBe('summon');
  });

  it.each([
    { survivor: mode(true, true), a: false, b: true, expected: ['author-b'] },
    { survivor: mode(true, true), a: true, b: false, expected: ['author-a'] },
  ])(
    'writes each skipped entry under its own mode (a=$a, b=$b)',
    async ({ survivor, a, b, expected }) => {
      storeOpposes(survivor);

      const response = await runTurn({
        turnMode: survivor,
        skippedMessages: [
          { messageId: 'm-a', authorId: 'author-a', turnMode: mode(true, a) },
          { messageId: 'm-b', authorId: 'author-b', turnMode: mode(true, b) },
        ],
      });

      expect(response.skippedDeferredMemories?.map(entry => entry.authorId)).toEqual(expected);
      expect(mocks.isIncognitoActive).not.toHaveBeenCalled();
    }
  );

  it('builds no skipped-author memory under a no-trace survivor, even for a permissive entry, and still queries recall', async () => {
    const survivor = mode(true, false);
    storeOpposes(survivor);

    const response = await runTurn({
      turnMode: survivor,
      skippedMessages: [{ messageId: 'm-a', authorId: 'author-a', turnMode: mode(true, true) }],
    });

    expect(queryMemories).toHaveBeenCalled();
    expect(response.skippedDeferredMemories).toBeUndefined();
    expect(mocks.isIncognitoActive).not.toHaveBeenCalled();
  });

  it.each([
    {
      fresh: true,
      incognitoUsers: ['author-a'],
      queried: false,
      written: true,
      skipped: ['author-b'],
      checked: 'author-b',
    },
    {
      fresh: false,
      incognitoUsers: ['user-1', 'author-b'],
      queried: true,
      written: false,
      skipped: [],
      checked: 'user-1',
      notChecked: 'author-a',
    },
  ])(
    'lets the store decide when the job has no mode (fresh=$fresh, incognito=$incognitoUsers)',
    async ({ fresh, incognitoUsers, queried, written, skipped, checked, notChecked }) => {
      mocks.isFreshActive.mockResolvedValue(fresh);
      mocks.isIncognitoActive.mockImplementation(async (userId: string) =>
        incognitoUsers.includes(userId)
      );

      const response = await runTurn({
        skippedMessages: [
          { messageId: 'm-a', authorId: 'author-a' },
          { messageId: 'm-b', authorId: 'author-b' },
        ],
      });

      expect(queryMemories.mock.calls.length > 0).toBe(queried);
      expect(response.deferredMemoryData !== undefined).toBe(written);
      expect((response.skippedDeferredMemories ?? []).map(entry => entry.authorId)).toEqual(
        skipped
      );
      expect(mocks.isIncognitoActive).toHaveBeenCalledWith(checked, PERSONALITY.id);
      if (notChecked !== undefined) {
        expect(mocks.isIncognitoActive).not.toHaveBeenCalledWith(notChecked, PERSONALITY.id);
      }
    }
  );
});
