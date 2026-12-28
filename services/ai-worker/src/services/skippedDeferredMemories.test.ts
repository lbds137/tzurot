/**
 * Tests for buildSkippedDeferredMemories — the deferred-memory assembly for
 * activation triggers coalesced into a follow-up turn.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { buildSkippedDeferredMemories } from './skippedDeferredMemories.js';
import { MemoryPersistenceService } from './MemoryPersistenceService.js';
import type { LongTermMemoryService } from './LongTermMemoryService.js';
import type { MemoryRetriever } from './MemoryRetriever.js';
import type { ConversationContext } from './ConversationalRAGTypes.js';

const mockResolvePersona = vi.fn();
const mockBuildDeferred = vi.fn();
const deps = {
  memoryRetriever: { resolvePersonaForMemory: mockResolvePersona },
  memoryPersistence: { buildDeferredMemoryData: mockBuildDeferred },
};

function historyRow(overrides: Record<string, unknown> = {}) {
  return {
    role: 'user',
    content: 'skipped text',
    personaId: 'persona-a',
    discordMessageId: ['m-1'],
    ...overrides,
  };
}

/** A skipped entry's mode that leaves a trace, so the entry builds memory. */
const TRACE_MODE = { usesPast: true, leavesTrace: true, knowsYou: true };

function makeContext(
  history: unknown[],
  skipped: { messageId: string; authorId: string; turnMode?: typeof TRACE_MODE }[] | undefined
): ConversationContext {
  return {
    userId: 'primary',
    channelId: 'chan-1',
    rawConversationHistory: history,
    skippedMessages: skipped,
  } as unknown as ConversationContext;
}

describe('buildSkippedDeferredMemories', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockResolvePersona.mockResolvedValue({ personaId: 'persona-a' });
    mockBuildDeferred.mockResolvedValue({ payload: 'deferred' });
  });

  it('returns undefined when there are no skipped messages', async () => {
    expect(
      await buildSkippedDeferredMemories(deps, 'p1', makeContext([], undefined), 'r', undefined)
    ).toBeUndefined();
    expect(
      await buildSkippedDeferredMemories(deps, 'p1', makeContext([], []), 'r', undefined)
    ).toBeUndefined();
    expect(mockResolvePersona).not.toHaveBeenCalled();
  });

  it('builds deferred data for a skipped trigger found in history and forwards the arguments', async () => {
    const context = makeContext(
      [historyRow()],
      [{ messageId: 'm-1', authorId: 'author-1', turnMode: TRACE_MODE }]
    );

    const result = await buildSkippedDeferredMemories(deps, 'p1', context, 'the reply', 'thoughts');

    expect(result).toEqual([
      { messageId: 'm-1', authorId: 'author-1', deferredData: { payload: 'deferred' } },
    ]);
    expect(mockResolvePersona).toHaveBeenCalledWith('author-1', 'p1');
    expect(mockBuildDeferred).toHaveBeenCalledWith(
      expect.objectContaining({
        personalityId: 'p1',
        contentForStorage: 'skipped text',
        responseContent: 'the reply',
        thinkingContent: 'thoughts',
        context: expect.objectContaining({ userId: 'author-1', triggerMessageId: 'm-1' }),
      })
    );
  });

  it('forwards historyEntry.isForwarded onto skippedContext without inheriting the primary turn flag', async () => {
    const context = {
      ...makeContext(
        [
          historyRow({ discordMessageId: ['m-fwd'], isForwarded: true }),
          historyRow({ discordMessageId: ['m-plain'] }),
        ],
        [
          { messageId: 'm-fwd', authorId: 'author-1', turnMode: TRACE_MODE },
          { messageId: 'm-plain', authorId: 'author-2', turnMode: TRACE_MODE },
        ]
      ),
      isForwarded: true,
    };

    await buildSkippedDeferredMemories(deps, 'p1', context, 'the reply', undefined);

    expect(mockBuildDeferred).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        context: expect.objectContaining({ userId: 'author-1', isForwarded: true }),
      })
    );
    expect(mockBuildDeferred).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        context: expect.objectContaining({ userId: 'author-2', isForwarded: undefined }),
      })
    );
  });

  it('drops a trigger whose history row is missing or empty', async () => {
    const context = makeContext(
      [historyRow({ discordMessageId: ['m-2'], content: '   ' })],
      [
        { messageId: 'm-1', authorId: 'author-1', turnMode: TRACE_MODE },
        { messageId: 'm-2', authorId: 'author-2', turnMode: TRACE_MODE },
      ]
    );

    expect(await buildSkippedDeferredMemories(deps, 'p1', context, 'r', undefined)).toBeUndefined();
    expect(mockBuildDeferred).not.toHaveBeenCalled();
  });

  it('drops a trigger whose row is not the author own user turn (role or persona mismatch)', async () => {
    const assistantRow = makeContext(
      [historyRow({ role: 'assistant' })],
      [{ messageId: 'm-1', authorId: 'author-1' }]
    );
    expect(
      await buildSkippedDeferredMemories(deps, 'p1', assistantRow, 'r', undefined)
    ).toBeUndefined();

    const otherPersona = makeContext(
      [historyRow({ personaId: 'persona-b' })],
      [{ messageId: 'm-1', authorId: 'author-1' }]
    );
    expect(
      await buildSkippedDeferredMemories(deps, 'p1', otherPersona, 'r', undefined)
    ).toBeUndefined();

    mockResolvePersona.mockResolvedValue(null);
    const noPersona = makeContext([historyRow()], [{ messageId: 'm-1', authorId: 'author-1' }]);
    expect(
      await buildSkippedDeferredMemories(deps, 'p1', noPersona, 'r', undefined)
    ).toBeUndefined();
    expect(mockBuildDeferred).not.toHaveBeenCalled();
  });

  const mode = (leavesTrace: boolean) => ({ usesPast: true, leavesTrace, knowsYou: true });

  it('skips an entry whose own mode leaves no trace, without building data', async () => {
    const context = {
      ...makeContext([historyRow()], undefined),
      turnMode: mode(true),
      skippedMessages: [
        {
          messageId: 'm-1',
          authorId: 'author-1',
          turnMode: { usesPast: false, leavesTrace: false, knowsYou: true },
        },
      ],
    };

    expect(await buildSkippedDeferredMemories(deps, 'p1', context, 'r', undefined)).toBeUndefined();
    expect(mockBuildDeferred).not.toHaveBeenCalled();
  });

  it.each([
    { entry: false, survivor: true, built: 0 },
    { entry: true, survivor: false, built: 1 },
  ])(
    'follows the entry mode (leavesTrace=$entry) over the survivor mode',
    async ({ entry, survivor, built }) => {
      const context = {
        ...makeContext([historyRow()], undefined),
        turnMode: mode(survivor),
        skippedMessages: [{ messageId: 'm-1', authorId: 'author-1', turnMode: mode(entry) }],
      };

      const result = await buildSkippedDeferredMemories(deps, 'p1', context, 'r', undefined);

      expect(result ?? []).toHaveLength(built);
      expect(mockBuildDeferred).toHaveBeenCalledTimes(built);
    }
  );

  it('builds the entry context under the entry mode, not the survivor mode', async () => {
    const context = {
      ...makeContext([historyRow()], undefined),
      turnMode: mode(false),
      skippedMessages: [{ messageId: 'm-1', authorId: 'author-1', turnMode: mode(true) }],
    };

    await buildSkippedDeferredMemories(deps, 'p1', context, 'r', undefined);

    expect(mockBuildDeferred.mock.calls[0][0].context.turnMode).toEqual(mode(true));
  });

  it('an absent entry mode: no memory is built, whatever the survivor mode says', async () => {
    const context = {
      ...makeContext([historyRow()], [{ messageId: 'm-1', authorId: 'author-1' }]),
      turnMode: mode(true),
    };

    expect(await buildSkippedDeferredMemories(deps, 'p1', context, 'r', undefined)).toBeUndefined();
    expect(mockBuildDeferred).not.toHaveBeenCalled();
  });

  it('catches a per-trigger failure and keeps the remaining triggers', async () => {
    mockBuildDeferred.mockRejectedValueOnce(new Error('boom'));
    const context = makeContext(
      [historyRow(), historyRow({ discordMessageId: ['m-2'], content: 'second' })],
      [
        { messageId: 'm-1', authorId: 'author-1', turnMode: TRACE_MODE },
        { messageId: 'm-2', authorId: 'author-2', turnMode: TRACE_MODE },
      ]
    );

    const result = await buildSkippedDeferredMemories(deps, 'p1', context, 'r', undefined);

    expect(result).toEqual([
      { messageId: 'm-2', authorId: 'author-2', deferredData: { payload: 'deferred' } },
    ]);
  });

  it('omits a trigger when buildDeferredMemoryData returns null', async () => {
    mockBuildDeferred.mockResolvedValue(null);
    const context = makeContext(
      [historyRow()],
      [{ messageId: 'm-1', authorId: 'author-1', turnMode: TRACE_MODE }]
    );

    expect(await buildSkippedDeferredMemories(deps, 'p1', context, 'r', undefined)).toBeUndefined();
  });

  it('builds memory text with no referenced-content block, even when the turn quotes messages', async () => {
    // The real persistence service, so the assertion reads the text it builds
    // rather than an argument. The turn's quote is on the context; the skipped
    // entry must not inherit it.
    const realDeps = {
      memoryRetriever: deps.memoryRetriever,
      memoryPersistence: new MemoryPersistenceService(
        {} as LongTermMemoryService,
        { resolvePersonaForMemory: mockResolvePersona } as unknown as MemoryRetriever
      ),
    };
    const context = {
      ...makeContext(
        [historyRow()],
        [{ messageId: 'm-1', authorId: 'author-1', turnMode: TRACE_MODE }]
      ),
      referencedMessages: [{ content: 'quoted text from the turn' }],
    } as unknown as ConversationContext;

    const result = await buildSkippedDeferredMemories(
      realDeps,
      'p1',
      context,
      'the reply',
      undefined
    );

    expect(result?.[0]?.deferredData.contentForEmbedding).toContain('skipped text');
    expect(result?.[0]?.deferredData.contentForEmbedding).not.toContain('[Referenced content:');
    expect(result?.[0]?.deferredData.contentForEmbedding).not.toContain(
      'quoted text from the turn'
    );
  });
});
