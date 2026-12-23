/**
 * Unit tests for the sibling rules: which rows of the other answered messages
 * are planned. Real-row behavior is pinned in
 * `forgetDeletedMessages.component.test.ts`.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { planSiblingReplyMemories, SIBLING_ROWS_TAKE } from './siblingReplyMemories.js';
import { nothing } from './tableChoice.js';

const ROW = {
  id: 'reply-1',
  content: 'OLD',
  channelId: 'channel-1',
  personaId: 'persona-own',
  personalityId: 'personality-1',
  createdAt: new Date('2026-06-04T14:00:00.000Z'),
};

const X = { personaId: 'persona-x', discordMessageId: ['x1', 'x2'] };
const Y = { personaId: 'persona-y', discordMessageId: ['y1'] };
const LONG = 'L'.repeat(80);

const text = (reply: string) => `{user}: hi\n{assistant}: ${reply}`;

function memory(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    personaId: X.personaId as string | null,
    messageIds: ['x1'],
    content: text('OLD'),
    isLocked: false,
    chunkGroupId: null as string | null,
    ...extra,
  };
}

function pending(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    personaId: X.personaId as string | null,
    text: text('OLD'),
    metadata: { messageIds: ['x1'] },
    ...extra,
  };
}

const chunk = (id: string, content: string, chunkGroupId = 'g1') =>
  memory(id, { content, chunkGroupId });

describe('planSiblingReplyMemories', () => {
  const findFirst = vi.fn();
  const historyFindMany = vi.fn();
  const memoryFindMany = vi.fn();
  const pendingFindMany = vi.fn();
  const prisma = {
    conversationHistory: { findFirst, findMany: historyFindMany },
    memory: { findMany: memoryFindMany },
    pendingMemory: { findMany: pendingFindMany },
  } as unknown as PrismaClient;

  const plan = (content = ROW.content) =>
    planSiblingReplyMemories(prisma, { ...ROW, content }, ['t1']);

  /** The history read serves the candidate search and the live-twin check. */
  const serveHistory = (candidates: unknown[], twins: { content: string }[] = []) =>
    historyFindMany.mockImplementation(async ({ where }: { where: { role: string } }) =>
      where.role === 'user' ? candidates : twins
    );

  const twinReads = () =>
    historyFindMany.mock.calls.filter(([args]) => args.where.role === 'assistant');

  beforeEach(() => {
    vi.clearAllMocks();
    findFirst.mockResolvedValue(null);
    serveHistory([X, Y]);
    memoryFindMany.mockResolvedValue([]);
    pendingFindMany.mockResolvedValue([]);
  });

  it('issues no query for an empty or whitespace reply', async () => {
    expect(await plan(' \n')).toEqual([nothing(), nothing()]);

    expect(findFirst).not.toHaveBeenCalled();
    expect(historyFindMany).not.toHaveBeenCalled();
    expect(memoryFindMany).not.toHaveBeenCalled();
    expect(pendingFindMany).not.toHaveBeenCalled();
  });

  it('reads neither table without a candidate', async () => {
    serveHistory([]);

    expect(await plan()).toEqual([nothing(), nothing()]);

    expect(memoryFindMany).not.toHaveBeenCalled();
    expect(pendingFindMany).not.toHaveBeenCalled();
  });

  it('leaves the primary trigger out of the candidate search', async () => {
    await plan();

    expect(historyFindMany.mock.calls[0][0].where.NOT).toEqual({
      discordMessageId: { hasSome: ['t1'] },
    });
  });

  it('reads each table once for all candidates, with no text prefilter', async () => {
    serveHistory([X, Y, { ...Y, discordMessageId: ['y1', 'y2'] }]);

    await plan();

    const scope = {
      personalityId: 'personality-1',
      personaId: { in: ['persona-x', 'persona-y'] },
    };
    expect(memoryFindMany).toHaveBeenCalledTimes(1);
    expect(memoryFindMany).toHaveBeenCalledWith({
      where: {
        ...scope,
        messageIds: { hasSome: ['x1', 'x2', 'y1', 'y2'] },
        visibility: 'normal',
        type: 'memory',
        isSummarized: false,
      },
      select: {
        id: true,
        personaId: true,
        messageIds: true,
        content: true,
        isLocked: true,
        chunkGroupId: true,
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: SIBLING_ROWS_TAKE,
    });
    expect(pendingFindMany).toHaveBeenCalledTimes(1);
    expect(pendingFindMany).toHaveBeenCalledWith({
      where: {
        ...scope,
        OR: ['x1', 'x2', 'y1', 'y2'].map(id => ({
          metadata: { path: ['messageIds'], array_contains: [id] },
        })),
      },
      select: { id: true, personaId: true, text: true, metadata: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: SIBLING_ROWS_TAKE,
    });
    expect(SIBLING_ROWS_TAKE).toBe(200);
  });

  it('reads the pending rows before the memories', async () => {
    await plan();

    expect(pendingFindMany.mock.invocationCallOrder[0]).toBeLessThan(
      memoryFindMany.mock.invocationCallOrder[0]
    );
  });

  it('plans each candidate’s own rows in both tables', async () => {
    memoryFindMany.mockResolvedValue([
      memory('mx'),
      memory('my', { personaId: Y.personaId, messageIds: ['y1'] }),
    ]);
    pendingFindMany.mockResolvedValue([pending('px')]);

    expect(await plan()).toEqual([nothing({ ids: ['mx', 'my'] }), nothing({ ids: ['px'] })]);
  });

  it('does not take one persona’s row under another persona’s message', async () => {
    memoryFindMany.mockResolvedValue([
      memory('crossed', { messageIds: ['y1'] }),
      memory('no-persona', { personaId: null }),
    ]);
    pendingFindMany.mockResolvedValue([
      pending('p-crossed', { metadata: { messageIds: ['y1'] } }),
      pending('p-no-persona', { personaId: null }),
    ]);

    expect(await plan()).toEqual([nothing(), nothing()]);
  });

  it('lists a row two candidates own once', async () => {
    serveHistory([X, { ...X, discordMessageId: ['x3'] }]);
    memoryFindMany.mockResolvedValue([memory('both', { messageIds: ['x1', 'x3'] })]);

    expect((await plan())[0].ids).toEqual(['both']);
  });

  it('ignores a row of another reply without calling it ambiguous', async () => {
    memoryFindMany.mockResolvedValue([
      memory('other', { content: text('SOMETHING ELSE') }),
      memory('unparseable', { content: 'OLD' }),
    ]);

    expect(await plan()).toEqual([nothing(), nothing()]);
  });

  it('matches through a newline one side lost, inside the start', async () => {
    memoryFindMany.mockResolvedValue([memory('own', { content: text('one.\ntwo') })]);

    expect((await plan('one.two'))[0].ids).toEqual(['own']);
  });

  it('takes several exact matches of one candidate, and keeps a locked one', async () => {
    memoryFindMany.mockResolvedValue([memory('a'), memory('b'), memory('pin', { isLocked: true })]);

    expect((await plan())[0]).toEqual(nothing({ ids: ['a', 'b'], pinned: true }));
  });

  it('plans a chunk group holding the start of a long enough reply', async () => {
    memoryFindMany.mockResolvedValue([chunk('c1', text(LONG)), chunk('c2', 'the rest of it')]);

    expect((await plan(LONG))[0]).toEqual(nothing({ groupIds: ['g1'] }));
  });

  it('cannot decide a chunk group for a short reply', async () => {
    memoryFindMany.mockResolvedValue([chunk('c1', text('OLD'))]);

    expect((await plan())[0]).toEqual(nothing({ ambiguous: true }));
  });

  it('ignores a chunk group that does not hold the reply’s start', async () => {
    memoryFindMany.mockResolvedValue([chunk('c1', 'something else')]);

    expect((await plan(LONG))[0]).toEqual(nothing());
  });

  it('plans neither of two groups for one candidate, but still its exact rows', async () => {
    memoryFindMany.mockResolvedValue([
      memory('exact', { content: text(LONG) }),
      chunk('c1', LONG),
      chunk('c2', LONG, 'g2'),
    ]);

    expect((await plan(LONG))[0]).toEqual(nothing({ ids: ['exact'], ambiguous: true }));
  });

  it('plans one group for each of two candidates', async () => {
    memoryFindMany.mockResolvedValue([
      chunk('c1', LONG),
      memory('c2', {
        personaId: Y.personaId,
        messageIds: ['y1'],
        content: LONG,
        chunkGroupId: 'g2',
      }),
    ]);

    expect((await plan(LONG))[0]).toEqual(nothing({ groupIds: ['g1', 'g2'] }));
  });

  it('plans nothing from a full memory page, and judges one row short of it', async () => {
    const rows = (count: number) => Array.from({ length: count }, (_, i) => memory(`m${i}`));
    pendingFindMany.mockResolvedValue([pending('px')]);

    memoryFindMany.mockResolvedValue(rows(SIBLING_ROWS_TAKE));
    expect(await plan()).toEqual([nothing({ ambiguous: true }), nothing({ ids: ['px'] })]);

    memoryFindMany.mockResolvedValue(rows(SIBLING_ROWS_TAKE - 1));
    expect((await plan())[0].ids).toHaveLength(SIBLING_ROWS_TAKE - 1);
  });

  it('plans nothing from a full pending page, and judges one row short of it', async () => {
    const rows = (count: number) => Array.from({ length: count }, (_, i) => pending(`p${i}`));
    memoryFindMany.mockResolvedValue([memory('mx')]);

    pendingFindMany.mockResolvedValue(rows(SIBLING_ROWS_TAKE));
    expect(await plan()).toEqual([nothing({ ids: ['mx'] }), nothing({ ambiguous: true })]);

    pendingFindMany.mockResolvedValue(rows(SIBLING_ROWS_TAKE - 1));
    expect((await plan())[1].ids).toHaveLength(SIBLING_ROWS_TAKE - 1);
  });

  it('looks for no live twin when nothing was found', async () => {
    await plan();

    expect(twinReads()).toHaveLength(0);
  });

  it('looks for a live twin when only a pin was found', async () => {
    memoryFindMany.mockResolvedValue([memory('pin', { isLocked: true })]);

    await plan();

    expect(twinReads()).toHaveLength(1);
  });

  it('plans nothing in either table beside an exact twin', async () => {
    serveHistory([X, Y], [{ content: ROW.content }]);
    memoryFindMany.mockResolvedValue([memory('mx')]);
    pendingFindMany.mockResolvedValue([pending('px')]);

    expect(await plan()).toEqual([nothing({ ambiguous: true }), nothing({ ambiguous: true })]);
  });

  it('drops a group but keeps an unchunked row beside a start twin', async () => {
    serveHistory([X, Y], [{ content: `${LONG} another tail` }]);
    memoryFindMany.mockResolvedValue([memory('exact', { content: text(LONG) }), chunk('c1', LONG)]);

    expect((await plan(LONG))[0]).toEqual(nothing({ ids: ['exact'], ambiguous: true }));
  });

  it('leaves the replies forgotten in the same pass out of the twin read', async () => {
    memoryFindMany.mockResolvedValue([memory('mx')]);

    await planSiblingReplyMemories(prisma, ROW, ['t1'], ['reply-2']);

    expect(twinReads()[0][0].where.id).toEqual({ notIn: ['reply-1', 'reply-2'] });
  });

  describe('a full candidate page', () => {
    const full = Array.from({ length: 50 }, () => X);

    it('still takes what it matched, as ambiguous', async () => {
      serveHistory(full);
      memoryFindMany.mockResolvedValue([memory('mx')]);

      expect(await plan()).toEqual([
        nothing({ ids: ['mx'], ambiguous: true }),
        nothing({ ambiguous: true }),
      ]);
    });

    it('is ambiguous without a match', async () => {
      serveHistory(full);

      expect(await plan()).toEqual([nothing({ ambiguous: true }), nothing({ ambiguous: true })]);
    });

    it('is ambiguous without a candidate', async () => {
      serveHistory(Array.from({ length: 50 }, () => ({ ...X, discordMessageId: [] })));

      expect(await plan()).toEqual([nothing({ ambiguous: true }), nothing({ ambiguous: true })]);
      expect(memoryFindMany).not.toHaveBeenCalled();
    });

    it('is not ambiguous one row short of it', async () => {
      serveHistory(full.slice(1));
      memoryFindMany.mockResolvedValue([memory('mx')]);

      expect(await plan()).toEqual([nothing({ ids: ['mx'] }), nothing()]);
    });
  });
});
