/**
 * Real-chain test for forwarded turns across `@tzurot/common-types` and `@tzurot/ai-worker`.
 *
 * Exercises `rawAssemblyInputsSchema.parse` -> `buildConversationContext` ->
 * `MemoryPersistenceService` (immediate and deferred paths) ->
 * `LongTermMemoryService.storeInteraction` -> `episodeTextForExtraction` and
 * `splitMemoryContent` -> `formatMemoriesContextWithStats` with zero mocked
 * intermediate transforms. Only external boundaries (Prisma, vector store
 * write, and persona lookup) are stubbed.
 *
 * The cross-channel quote block at the end runs the real reference formatter and
 * input processor as well, so the memory text and the trigger-row write are
 * compared from one turn. Its only stub is the trigger-row writer.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { type LLMGenerationJobData } from '@tzurot/common-types/types/jobs';
import { rawAssemblyInputsSchema } from '@tzurot/common-types/types/schemas/rawEnvelope';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { splitMemoryContent } from '@tzurot/common-types/utils/memoryContentSplit';
import type {
  ReferencedMessage,
  StoredReferencedMessage,
} from '@tzurot/common-types/types/schemas/message';
import { buildConversationContext } from '../jobs/handlers/pipeline/steps/conversationContextBuilder.js';
import type { PreparedContext } from '../jobs/handlers/pipeline/types.js';
import { persistBuiltReferences } from './context/referencePersistence.js';
import { ConversationInputProcessor } from './ConversationInputProcessor.js';
import { LongTermMemoryService } from './LongTermMemoryService.js';
import { MemoryPersistenceService } from './MemoryPersistenceService.js';
import type { MemoryRetriever } from './MemoryRetriever.js';
import type { PgvectorMemoryAdapter } from './PgvectorMemoryAdapter.js';
import { PromptBuilder } from './PromptBuilder.js';
import { ReferencedMessageFormatter } from './ReferencedMessageFormatter.js';
import { episodeTextForExtraction } from './extraction/episodeTextForExtraction.js';
import {
  formatMemoriesContextWithStats,
  MEMORY_ARCHIVE_SHARED_TEXT_SENTENCE,
} from './prompt/MemoryFormatter.js';

// EXTERNAL BOUNDARY: the trigger-row writer (database). Its call arguments are
// the stored references under test; the real persistence wrapper runs above it.
const mockWriteTriggerReferences = vi.hoisted(() => vi.fn().mockResolvedValue(1));
vi.mock('@tzurot/conversation-history', async importOriginal => ({
  ...(await importOriginal<typeof import('@tzurot/conversation-history')>()),
  writeTriggerReferences: mockWriteTriggerReferences,
}));

const FORWARDED_TEXT = 'Book club moved to Maple Street Library at 2pm';
const ASSISTANT_REPLY = 'Noted!';
const REFERENCED_TEXT = 'Prior deleted reply';

describe('forwarded memory real chain', () => {
  let capturedTexts: string[];
  let mockPrisma: PrismaClient;
  let mockMemoryManager: PgvectorMemoryAdapter;
  let mockMemoryRetriever: MemoryRetriever;
  let persistence: MemoryPersistenceService;

  const personality: LoadedPersonality = {
    id: 'personality-nova',
    name: 'Nova',
    displayName: 'Nova',
    slug: 'nova',
    ownerId: 'owner-uuid-test',
    systemPrompt: 'You are Nova',
    model: 'test-model',
    provider: 'openrouter',
    temperature: 0.7,
    maxTokens: 2000,
    contextWindowTokens: 131072,
    characterInfo: 'Test character',
    personalityTraits: 'Helpful',
    voiceEnabled: false,
  };

  const preparedContext: PreparedContext = {
    rawConversationHistory: [],
    participants: [],
  };

  const buildJobContext = (rawIsForwarded?: boolean): LLMGenerationJobData['context'] => ({
    kind: 'envelope',
    userId: 'user-alice',
    userName: 'Alice',
    channelId: 'channel-1',
    serverId: 'server-1',
    turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
    activePersonaId: 'persona-alice',
    activePersonaName: 'Alice',
    rawAssemblyInputs: rawAssemblyInputsSchema.parse({
      rawMessageContent: FORWARDED_TEXT,
      ...(rawIsForwarded !== undefined ? { rawIsForwarded } : {}),
    }),
  });

  const assertForwardedOutputs = (captured: string) => {
    expect(episodeTextForExtraction(captured)).toBe(
      `{user}: <shared_text kind="forward">${FORWARDED_TEXT}</shared_text>\n{assistant}: ${ASSISTANT_REPLY}`
    );

    const split = splitMemoryContent(captured);
    expect(split).not.toBeNull();
    const render = formatMemoriesContextWithStats(
      [
        {
          pageContent: captured,
          metadata: {
            id: 'mem-1',
            userTurn: split!.user,
            subjectName: 'Alice',
            personalityName: 'Nova',
            archiveRender: { mode: 'split', linkedFacts: [] },
          },
        },
      ],
      undefined,
      { subjectName: 'Alice', personalityName: 'Nova', personalityId: personality.id }
    );
    expect(render.text).toContain(`<shared_text kind="forward">${FORWARDED_TEXT}</shared_text>`);
    expect(render.text).toContain(MEMORY_ARCHIVE_SHARED_TEXT_SENTENCE);
    expect(render.summary.sharedTextBlocks).toBe(1);
  };

  beforeEach(() => {
    capturedTexts = [];
    mockPrisma = {
      persona: {
        findUnique: vi.fn().mockResolvedValue({ id: 'persona-alice' }),
      },
      pendingMemory: {
        create: vi.fn().mockResolvedValue({ id: 'pending-1' }),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      $queryRaw: vi.fn().mockResolvedValue([]),
    } as unknown as PrismaClient;

    mockMemoryManager = {
      addMemory: vi.fn().mockImplementation(async (data: { text: string }) => {
        capturedTexts.push(data.text);
        return ['mem-1'];
      }),
    } as unknown as PgvectorMemoryAdapter;

    mockMemoryRetriever = {
      resolvePersonaForMemory: vi.fn().mockResolvedValue({ personaId: 'persona-alice' }),
    } as unknown as MemoryRetriever;

    const longTermMemory = new LongTermMemoryService(mockPrisma, mockMemoryManager);
    persistence = new MemoryPersistenceService(longTermMemory, mockMemoryRetriever);
  });

  it('threads rawIsForwarded=true through immediate storage, extraction, and split recall', async () => {
    const context = buildConversationContext(
      buildJobContext(true),
      preparedContext,
      undefined,
      'req-chain-1'
    );

    await persistence.storeInteraction({
      personality,
      context,
      contentForStorage: FORWARDED_TEXT,
      responseContent: ASSISTANT_REPLY,
      referencedMessagesTextForStorage: undefined,
    });

    expect(capturedTexts).toHaveLength(1);
    const captured = capturedTexts[0]!;
    expect(captured).toBe(
      `{user}: [Forwarded content: ${FORWARDED_TEXT}]\n{assistant}: ${ASSISTANT_REPLY}`
    );
    assertForwardedOutputs(captured);
  });

  it('strips trailing referenced content on a forwarded immediate turn while keeping the forward fenced', async () => {
    const context = buildConversationContext(
      buildJobContext(true),
      preparedContext,
      undefined,
      'req-chain-2'
    );

    await persistence.storeInteraction({
      personality,
      context,
      contentForStorage: FORWARDED_TEXT,
      responseContent: ASSISTANT_REPLY,
      referencedMessagesTextForStorage: REFERENCED_TEXT,
    });

    expect(capturedTexts).toHaveLength(1);
    const captured = capturedTexts[0]!;
    expect(captured).toBe(
      `{user}: [Forwarded content: ${FORWARDED_TEXT}]\n\n[Referenced content: ${REFERENCED_TEXT}]\n{assistant}: ${ASSISTANT_REPLY}`
    );
    assertForwardedOutputs(captured);
  });

  it('threads rawIsForwarded=true through deferred memory build and storage', async () => {
    const context = buildConversationContext(
      buildJobContext(true),
      preparedContext,
      undefined,
      'req-chain-3'
    );

    const deferred = await persistence.buildDeferredMemoryData({
      context,
      personalityId: personality.id,
      contentForStorage: FORWARDED_TEXT,
      responseContent: ASSISTANT_REPLY,
      referencedMessagesTextForStorage: REFERENCED_TEXT,
    });
    expect(deferred).not.toBeNull();
    await persistence.storeDeferredMemory(personality, context, deferred!);

    expect(capturedTexts).toHaveLength(1);
    const captured = capturedTexts[0]!;
    expect(captured).toBe(
      `{user}: [Forwarded content: ${FORWARDED_TEXT}]\n\n[Referenced content: ${REFERENCED_TEXT}]\n{assistant}: ${ASSISTANT_REPLY}`
    );
    assertForwardedOutputs(captured);
  });

  it('keeps non-forwarded turns unwrapped across storage, extraction, and split recall', async () => {
    for (const flag of [false, undefined] as const) {
      capturedTexts = [];
      const context = buildConversationContext(
        buildJobContext(flag),
        preparedContext,
        undefined,
        'req-chain-plain'
      );

      await persistence.storeInteraction({
        personality,
        context,
        contentForStorage: FORWARDED_TEXT,
        responseContent: ASSISTANT_REPLY,
        referencedMessagesTextForStorage: undefined,
      });

      expect(capturedTexts).toHaveLength(1);
      const captured = capturedTexts[0]!;
      expect(captured).not.toContain('[Forwarded content:');
      expect(captured).toBe(`{user}: ${FORWARDED_TEXT}\n{assistant}: ${ASSISTANT_REPLY}`);

      const extracted = episodeTextForExtraction(captured);
      expect(extracted).toBe(captured);
      expect(extracted).not.toContain('<shared_text');

      const split = splitMemoryContent(captured);
      expect(split).not.toBeNull();
      const render = formatMemoriesContextWithStats(
        [
          {
            pageContent: captured,
            metadata: {
              id: 'mem-plain',
              userTurn: split!.user,
              subjectName: 'Alice',
              personalityName: 'Nova',
              archiveRender: { mode: 'split', linkedFacts: [] },
            },
          },
        ],
        undefined,
        { subjectName: 'Alice', personalityName: 'Nova', personalityId: personality.id }
      );
      expect(render.text).not.toContain('<shared_text');
      expect(render.text).not.toContain(MEMORY_ARCHIVE_SHARED_TEXT_SENTENCE);
      expect(render.summary.sharedTextBlocks).toBe(0);
    }
  });
});

describe('cross-channel quote storage: real formatter, input processor and persistence', () => {
  const TURN_CHANNEL = 'channel-1';
  const SERVER = 'server-1';
  const SAME_CHANNEL_QUOTE = 'SAME_CHANNEL_QUOTE: said in this channel';
  const OTHER_CHANNEL_QUOTE = 'OTHER_CHANNEL_QUOTE: said in another channel';
  const LEGACY_QUOTE = 'LEGACY_QUOTE: no source channel recorded';
  const STORED_REPLY = 'Noted!';
  const TRIGGER_TEXT = 'Book club moved to Maple Street Library at 2pm';

  const personality: LoadedPersonality = {
    id: 'personality-nova',
    name: 'Nova',
    displayName: 'Nova',
    slug: 'nova',
    ownerId: 'owner-uuid-test',
    systemPrompt: 'You are Nova',
    model: 'test-model',
    provider: 'openrouter',
    temperature: 0.7,
    maxTokens: 2000,
    contextWindowTokens: 131072,
    characterInfo: 'Test character',
    personalityTraits: 'Helpful',
    voiceEnabled: false,
  };

  const quote = (overrides: Partial<ReferencedMessage>): ReferencedMessage => ({
    referenceNumber: 1,
    discordMessageId: 'msg',
    discordUserId: 'user-bob',
    authorUsername: 'bob',
    authorDisplayName: 'Bob',
    content: '',
    embeds: '',
    timestamp: '2025-12-06T00:00:00Z',
    locationContext: '<location type="guild"/>',
    ...overrides,
  });

  const mixedQuotes = (): ReferencedMessage[] => [
    quote({
      referenceNumber: 1,
      discordMessageId: 'msg-same',
      sourceChannelId: TURN_CHANNEL,
      content: SAME_CHANNEL_QUOTE,
    }),
    quote({
      referenceNumber: 2,
      discordMessageId: 'msg-other',
      sourceChannelId: 'channel-other',
      content: OTHER_CHANNEL_QUOTE,
    }),
    quote({ referenceNumber: 3, discordMessageId: 'msg-legacy', content: LEGACY_QUOTE }),
  ];

  let capturedMemoryTexts: string[];
  let prisma: PrismaClient;
  let persistence: MemoryPersistenceService;

  beforeEach(() => {
    vi.clearAllMocks();
    capturedMemoryTexts = [];
    prisma = {
      persona: {
        findUnique: vi.fn().mockResolvedValue({ id: 'persona-alice' }),
      },
      pendingMemory: {
        create: vi.fn().mockResolvedValue({ id: 'pending-1' }),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      $queryRaw: vi.fn().mockResolvedValue([]),
    } as unknown as PrismaClient;
    const memoryManager = {
      addMemory: vi.fn().mockImplementation(async (data: { text: string }) => {
        capturedMemoryTexts.push(data.text);
        return ['mem-1'];
      }),
    } as unknown as PgvectorMemoryAdapter;
    const memoryRetriever = {
      resolvePersonaForMemory: vi.fn().mockResolvedValue({ personaId: 'persona-alice' }),
    } as unknown as MemoryRetriever;
    persistence = new MemoryPersistenceService(
      new LongTermMemoryService(prisma, memoryManager),
      memoryRetriever
    );
  });

  /** One server turn through the real input processor, with the quotes attached. */
  async function runTurn(references: ReferencedMessage[]) {
    const jobContext = {
      kind: 'envelope',
      userId: 'user-alice',
      userName: 'Alice',
      channelId: TURN_CHANNEL,
      serverId: SERVER,
      turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
      activePersonaId: 'persona-alice',
      activePersonaName: 'Alice',
      rawAssemblyInputs: rawAssemblyInputsSchema.parse({ rawMessageContent: TRIGGER_TEXT }),
      referencedMessages: references,
    } as unknown as LLMGenerationJobData['context'];
    const context = buildConversationContext(
      jobContext,
      { rawConversationHistory: [], participants: [] },
      undefined,
      'req-chain-quotes'
    );
    const processor = new ConversationInputProcessor(
      new PromptBuilder(),
      new ReferencedMessageFormatter(prisma)
    );
    const inputs = await processor.processInputs(personality, TRIGGER_TEXT, context, {
      isGuestMode: true,
      realMessagesEnabled: false,
    });
    return { context, inputs };
  }

  it('immediate path: a server turn quoting another channel stores no copy of that quote', async () => {
    const { context, inputs } = await runTurn(mixedQuotes());

    // The retrieval query still carries every quote; only storage is scoped.
    expect(inputs.referencedMessagesTextForSearch).toContain(OTHER_CHANNEL_QUOTE);

    await persistence.storeInteraction({
      personality,
      context,
      contentForStorage: TRIGGER_TEXT,
      responseContent: STORED_REPLY,
      referencedMessagesTextForStorage: inputs.referencedMessagesTextForStorage,
    });

    expect(capturedMemoryTexts).toHaveLength(1);
    const stored = capturedMemoryTexts[0]!;
    expect(stored).toContain(SAME_CHANNEL_QUOTE);
    expect(stored).not.toContain(OTHER_CHANNEL_QUOTE);
    expect(stored).not.toContain(LEGACY_QUOTE);
  });

  it('deferred path: the stored memory of a server turn quoting another channel omits that quote', async () => {
    const { context, inputs } = await runTurn(mixedQuotes());

    const deferred = await persistence.buildDeferredMemoryData({
      context,
      personalityId: personality.id,
      contentForStorage: TRIGGER_TEXT,
      responseContent: STORED_REPLY,
      referencedMessagesTextForStorage: inputs.referencedMessagesTextForStorage,
    });
    expect(deferred).not.toBeNull();
    await persistence.storeDeferredMemory(personality, context, deferred!);

    expect(capturedMemoryTexts).toHaveLength(1);
    const stored = capturedMemoryTexts[0]!;
    expect(stored).toContain(SAME_CHANNEL_QUOTE);
    expect(stored).not.toContain(OTHER_CHANNEL_QUOTE);
    expect(stored).not.toContain(LEGACY_QUOTE);
  });

  it('the quotes in stored memory are exactly the quotes the trigger row keeps', async () => {
    const { context, inputs } = await runTurn(mixedQuotes());

    await persistBuiltReferences({
      prisma,
      references: inputs.durableReferences,
      personalityId: personality.id,
      scope: {
        channelId: TURN_CHANNEL,
        serverId: SERVER,
        activePersonaId: 'persona-alice',
        triggerMessageId: 'msg-trigger',
      },
    });
    const written = mockWriteTriggerReferences.mock.calls[0]?.[2] as StoredReferencedMessage[];
    expect(written.map(ref => ref.content)).toEqual([SAME_CHANNEL_QUOTE]);

    await persistence.storeInteraction({
      personality,
      context,
      contentForStorage: TRIGGER_TEXT,
      responseContent: STORED_REPLY,
      referencedMessagesTextForStorage: inputs.referencedMessagesTextForStorage,
    });

    const stored = capturedMemoryTexts[0]!;
    for (const ref of written) {
      expect(stored).toContain(ref.content);
    }
    expect(stored).not.toContain(OTHER_CHANNEL_QUOTE);
    expect(stored).not.toContain(LEGACY_QUOTE);
  });
});
