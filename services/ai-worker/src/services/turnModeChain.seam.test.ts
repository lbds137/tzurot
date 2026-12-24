/**
 * Seam test: the job's turn mode decides retrieval and memory writes.
 *
 * Runs the real chain `buildConversationContext` →
 * `ConversationalRAGService.generateResponse`, with the real MemoryRetriever,
 * resolveIncognito, skipped-trigger assembly and MemoryPersistenceService.
 * Faked at the external boundaries only: the model client, Prisma, the
 * memory/vector adapter, the persona lookup and the system settings source.
 *
 * The worker keeps no mode store: the job is the only source of the mode, and
 * an absent mode leaves no past and no trace.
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

// EXTERNAL BOUNDARY: Redis (the caches the model path touches; the worker reads no mode store).
vi.mock('../redis.js', () => ({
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
  ])('follows a $label job mode', async ({ turnMode, queried, written }) => {
    const response = await runTurn({ turnMode });

    expect(queryMemories.mock.calls.length > 0).toBe(queried);
    expect(response.deferredMemoryData !== undefined).toBe(written);
    expect(response.incognitoModeActive).toBe(!written);
    expect(response.freshModeEnabled).toBe(!queried);
  });

  it.each([
    { label: 'normal', usesPast: true, leavesTrace: true },
    { label: 'fresh', usesPast: false, leavesTrace: true },
    { label: 'incognito', usesPast: true, leavesTrace: false },
  ])('gives a retried $label job the same outcome', async ({ usesPast, leavesTrace }) => {
    const jobContext = makeJobContext({ turnMode: mode(usesPast, leavesTrace) });
    const attempt = async () => {
      queryMemories.mockClear();
      const response = await runJob(jobContext);
      return {
        queried: queryMemories.mock.calls.length > 0,
        written: response.deferredMemoryData !== undefined,
      };
    };

    const first = await attempt();
    const retry = await attempt();

    expect(first, 'first attempt').toEqual({ queried: usesPast, written: leavesTrace });
    expect(retry, 'retry').toEqual({ queried: usesPast, written: leavesTrace });
    expect(jobContext.turnMode).toEqual(mode(usesPast, leavesTrace));
  });

  it('writes no memory for a reroll whose job mode leaves no trace', async () => {
    const response = await runTurn({
      turnMode: mode(true, false),
      reroll: { rowId: 'row-1', attemptId: 'attempt-1', payerUserId: 'user-1' },
    });

    expect(response.deferredMemoryData).toBeUndefined();
    expect(response.incognitoKind).toBe('session');
  });

  it('queries no memory for a reroll whose job mode does not use the past', async () => {
    const response = await runTurn({
      turnMode: mode(false, true),
      reroll: { rowId: 'row-1', attemptId: 'attempt-1', payerUserId: 'user-1' },
    });

    expect(queryMemories).not.toHaveBeenCalled();
    expect(response.freshModeEnabled).toBe(true);
    expect(response.deferredMemoryData).toBeDefined();
  });

  it('reads no memory or facts, and writes none, under a merged no-past, no-trace job with a permissive skipped person', async () => {
    registerSystemSettings({
      get: (key: keyof typeof SYSTEM_SETTINGS_FALLBACKS) =>
        key === 'factsInPromptEnabled' ? true : SYSTEM_SETTINGS_FALLBACKS[key],
    } as unknown as SystemSettingsService);

    const response = await runTurn({
      turnMode: mode(false, false),
      skippedMessages: [{ messageId: 'm-a', authorId: 'author-a', turnMode: mode(true, true) }],
    });

    expect(queryMemories).not.toHaveBeenCalled();
    // The fresh skip returns before persona resolution, so no personaId reaches the fact path.
    expect(personaResolver.resolveForMemory).not.toHaveBeenCalled();
    expect(response.deferredMemoryData).toBeUndefined();
    expect(response.skippedDeferredMemories).toBeUndefined();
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
      const response = await runTurn({
        turnMode: survivor,
        skippedMessages: [
          { messageId: 'm-a', authorId: 'author-a', turnMode: mode(true, a) },
          { messageId: 'm-b', authorId: 'author-b', turnMode: mode(true, b) },
        ],
      });

      expect(response.skippedDeferredMemories?.map(entry => entry.authorId)).toEqual(expected);
    }
  );

  it('builds no skipped-author memory under a no-trace survivor, even for a permissive entry, and still queries recall', async () => {
    const response = await runTurn({
      turnMode: mode(true, false),
      skippedMessages: [{ messageId: 'm-a', authorId: 'author-a', turnMode: mode(true, true) }],
    });

    expect(queryMemories).toHaveBeenCalled();
    expect(response.skippedDeferredMemories).toBeUndefined();
  });

  it('an absent mode: no memory read, no memory written, kind session, and a skipped entry without a mode builds no memory', async () => {
    const response = await runTurn({
      skippedMessages: [
        { messageId: 'm-a', authorId: 'author-a' },
        { messageId: 'm-b', authorId: 'author-b' },
      ],
    });

    expect(queryMemories).not.toHaveBeenCalled();
    expect(response.freshModeEnabled).toBe(true);
    expect(response.incognitoKind).toBe('session');
    expect(response.deferredMemoryData).toBeUndefined();
    expect(response.skippedDeferredMemories).toBeUndefined();
  });

  it('under a permissive survivor, writes the skipped entry with a mode and drops the one without', async () => {
    // A permissive survivor does not skip the entries by its own mode, so only the
    // entry's own mode decides: the entry with no mode must not be written.
    const response = await runTurn({
      turnMode: mode(true, true),
      skippedMessages: [
        { messageId: 'm-a', authorId: 'author-a' },
        { messageId: 'm-b', authorId: 'author-b', turnMode: mode(true, true) },
      ],
    });

    expect(response.skippedDeferredMemories?.map(entry => entry.authorId)).toEqual(['author-b']);
  });
});
