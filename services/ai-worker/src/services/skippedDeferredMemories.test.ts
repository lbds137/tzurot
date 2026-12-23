/**
 * Tests for buildSkippedDeferredMemories — the deferred-memory assembly for
 * activation triggers coalesced into a follow-up turn.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { buildSkippedDeferredMemories } from './skippedDeferredMemories.js';
import type { ConversationContext } from './ConversationalRAGTypes.js';

const { mockIsIncognitoActive } = vi.hoisted(() => ({
  mockIsIncognitoActive: vi.fn(),
}));

vi.mock('../redis.js', () => ({
  redisService: { isIncognitoActive: mockIsIncognitoActive },
}));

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

function makeContext(
  history: unknown[],
  skipped: { messageId: string; authorId: string }[] | undefined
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
    mockIsIncognitoActive.mockResolvedValue(false);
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
    const context = makeContext([historyRow()], [{ messageId: 'm-1', authorId: 'author-1' }]);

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

  it('drops a trigger whose history row is missing or empty', async () => {
    const context = makeContext(
      [historyRow({ discordMessageId: ['m-2'], content: '   ' })],
      [
        { messageId: 'm-1', authorId: 'author-1' },
        { messageId: 'm-2', authorId: 'author-2' },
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

  it('skips an author with incognito active without building data', async () => {
    mockIsIncognitoActive.mockResolvedValue(true);
    const context = makeContext([historyRow()], [{ messageId: 'm-1', authorId: 'author-1' }]);

    expect(await buildSkippedDeferredMemories(deps, 'p1', context, 'r', undefined)).toBeUndefined();
    expect(mockIsIncognitoActive).toHaveBeenCalledWith('author-1', 'p1');
    expect(mockBuildDeferred).not.toHaveBeenCalled();
  });

  const mode = (leavesTrace: boolean) => ({ usesPast: true, leavesTrace, knowsYou: true });

  it.each([
    { entry: false, survivor: true, stored: false, built: 0 },
    { entry: true, survivor: false, stored: true, built: 1 },
  ])(
    'follows the entry mode (leavesTrace=$entry) over the survivor and the store',
    async ({ entry, survivor, stored, built }) => {
      mockIsIncognitoActive.mockResolvedValue(stored);
      const context = {
        ...makeContext([historyRow()], undefined),
        turnMode: mode(survivor),
        skippedMessages: [{ messageId: 'm-1', authorId: 'author-1', turnMode: mode(entry) }],
      };

      const result = await buildSkippedDeferredMemories(deps, 'p1', context, 'r', undefined);

      expect(result ?? []).toHaveLength(built);
      expect(mockBuildDeferred).toHaveBeenCalledTimes(built);
      expect(mockIsIncognitoActive).not.toHaveBeenCalled();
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

  it('lets the store decide for an entry without a mode, whatever the survivor mode says', async () => {
    mockIsIncognitoActive.mockResolvedValue(true);
    const context = {
      ...makeContext([historyRow()], [{ messageId: 'm-1', authorId: 'author-1' }]),
      turnMode: mode(true),
    };

    expect(await buildSkippedDeferredMemories(deps, 'p1', context, 'r', undefined)).toBeUndefined();
    expect(mockIsIncognitoActive).toHaveBeenCalledWith('author-1', 'p1');
  });

  it('catches a per-trigger failure and keeps the remaining triggers', async () => {
    mockBuildDeferred.mockRejectedValueOnce(new Error('boom'));
    const context = makeContext(
      [historyRow(), historyRow({ discordMessageId: ['m-2'], content: 'second' })],
      [
        { messageId: 'm-1', authorId: 'author-1' },
        { messageId: 'm-2', authorId: 'author-2' },
      ]
    );

    const result = await buildSkippedDeferredMemories(deps, 'p1', context, 'r', undefined);

    expect(result).toEqual([
      { messageId: 'm-2', authorId: 'author-2', deferredData: { payload: 'deferred' } },
    ]);
  });

  it('omits a trigger when buildDeferredMemoryData returns null', async () => {
    mockBuildDeferred.mockResolvedValue(null);
    const context = makeContext([historyRow()], [{ messageId: 'm-1', authorId: 'author-1' }]);

    expect(await buildSkippedDeferredMemories(deps, 'p1', context, 'r', undefined)).toBeUndefined();
  });
});
