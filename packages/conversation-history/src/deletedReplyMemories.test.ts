/**
 * Unit tests for the deleted-reply plan: which rows each rule takes and holds.
 * Real-row behavior is pinned in `forgetDeletedMessages.component.test.ts`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { planDeletedReplyMemories } from './deletedReplyMemories.js';
import { UNTRIGGERED_MEMORY_WINDOW_MS } from './replyMemoryMatch.js';
import { CHUNK_PREFIX_LENGTH, UNTRIGGERED_CANDIDATES } from './untriggeredMemoryCandidates.js';

const NOW = new Date('2026-06-04T14:00:00.000Z');
const AT_WINDOW = new Date(NOW.getTime() - UNTRIGGERED_MEMORY_WINDOW_MS);
const STALE = new Date(AT_WINDOW.getTime() - 1);
const YOUNG = new Date(NOW.getTime() - 60_000);
const PAGE = 50;

const ROW = {
  id: 'reply-1',
  content: 'OLD',
  channelId: 'channel-1',
  personaId: 'persona-1',
  personalityId: 'personality-1',
  createdAt: YOUNG,
};
const SCOPE = { personaId: 'persona-1', personalityId: 'personality-1' };

const text = (reply: string) => `{user}: hi\n{assistant}: ${reply}`;

function memory(id: string, reply: string, extra = {}) {
  return {
    id,
    content: text(reply),
    isLocked: false,
    chunkGroupId: null as string | null,
    createdAt: YOUNG,
    ...extra,
  };
}

function pending(id: string, reply: string, extra = {}) {
  return { id, text: text(reply), metadata: {}, createdAt: YOUNG, ...extra };
}

const EMPTY = { memoryIds: [], chunkGroupIds: [], pendingIds: [] };

describe('planDeletedReplyMemories', () => {
  const findFirstTrigger = vi.fn();
  const candidateFindMany = vi.fn();
  const memoryFindMany = vi.fn();
  const memoryFindFirst = vi.fn();
  const pendingFindMany = vi.fn();
  const prisma = {
    conversationHistory: { findFirst: findFirstTrigger, findMany: candidateFindMany },
    memory: { findMany: memoryFindMany, findFirst: memoryFindFirst },
    pendingMemory: { findMany: pendingFindMany },
  } as unknown as PrismaClient;

  const plan = (row = ROW) => planDeletedReplyMemories(prisma, row);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.clearAllMocks();
    candidateFindMany.mockResolvedValue([]);
    memoryFindMany.mockResolvedValue([]);
    memoryFindFirst.mockResolvedValue(null);
    pendingFindMany.mockResolvedValue([]);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('triggered', () => {
    beforeEach(() => {
      findFirstTrigger.mockResolvedValue({ role: 'user', discordMessageId: ['t1', 't2'] });
    });

    it('reads bounded, scoped rows keyed to the trigger of the same persona', async () => {
      await plan();

      expect(findFirstTrigger.mock.calls[0][0].where.personaId).toBe('persona-1');
      expect(memoryFindMany).toHaveBeenCalledWith({
        where: {
          ...SCOPE,
          messageIds: { hasSome: ['t1', 't2'] },
          visibility: 'normal',
          type: 'memory',
          isSummarized: false,
        },
        select: { id: true, content: true, isLocked: true, chunkGroupId: true },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: PAGE,
      });
      expect(pendingFindMany).toHaveBeenCalledWith({
        where: {
          ...SCOPE,
          OR: [
            { metadata: { path: ['messageIds'], array_contains: ['t1'] } },
            { metadata: { path: ['messageIds'], array_contains: ['t2'] } },
          ],
        },
        select: { id: true, text: true },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: PAGE,
      });
    });

    it('reads the pending rows before the memories', async () => {
      await plan();

      expect(pendingFindMany.mock.invocationCallOrder[0]).toBeLessThan(
        memoryFindMany.mock.invocationCallOrder[0]
      );
    });

    it('propagates a database error', async () => {
      memoryFindMany.mockRejectedValue(new Error('db down'));

      await expect(plan()).rejects.toThrow('db down');
    });

    it('takes only the exact matches, whatever the other rows’ age', async () => {
      memoryFindMany.mockResolvedValue([
        memory('exact', 'OLD'),
        memory('stale', 'OTHER', { createdAt: STALE }),
        memory('edge', 'OTHER', { createdAt: AT_WINDOW }),
        memory('young', 'OTHER'),
        memory('chunk', 'OTHER', { chunkGroupId: 'g1', createdAt: STALE }),
      ]);

      expect(await plan()).toEqual({ ...EMPTY, memoryIds: ['exact'], kept: 'ambiguous' });
    });

    it('keeps an old row of another reply, or an old chunk group, beside an exact match', async () => {
      memoryFindMany.mockResolvedValue([
        memory('exact', 'OLD'),
        memory('old', 'OTHER', { createdAt: STALE }),
      ]);
      expect(await plan()).toEqual({ ...EMPTY, memoryIds: ['exact'], kept: 'ambiguous' });

      memoryFindMany.mockResolvedValue([
        memory('exact', 'OLD'),
        memory('c1', 'x', { chunkGroupId: 'g1', createdAt: STALE }),
      ]);
      expect(await plan()).toEqual({ ...EMPTY, memoryIds: ['exact'], kept: 'ambiguous' });
    });

    it('says what an exact match left behind: a young row, or a chunk group', async () => {
      memoryFindMany.mockResolvedValue([memory('exact', 'OLD')]);
      expect(await plan()).toEqual({ ...EMPTY, memoryIds: ['exact'], kept: 'none' });

      memoryFindMany.mockResolvedValue([memory('exact', 'OLD'), memory('young', 'OTHER')]);
      expect(await plan()).toEqual({ ...EMPTY, memoryIds: ['exact'], kept: 'ambiguous' });

      memoryFindMany.mockResolvedValue([
        memory('exact', 'OLD'),
        memory('chunk', 'OTHER', { chunkGroupId: 'g1', createdAt: STALE }),
      ]);
      expect(await plan()).toEqual({ ...EMPTY, memoryIds: ['exact'], kept: 'ambiguous' });
    });

    it('reports ambiguous over a pinned exact match', async () => {
      memoryFindMany.mockResolvedValue([
        memory('exact', 'OLD', { isLocked: true }),
        memory('young', 'OTHER'),
      ]);

      expect(await plan()).toEqual({ ...EMPTY, kept: 'ambiguous' });
    });

    it('reports pinned, not unmatched, when the only row found is locked', async () => {
      memoryFindMany.mockResolvedValue([memory('exact', 'OLD', { isLocked: true })]);

      expect(await plan()).toEqual({ ...EMPTY, kept: 'pinned' });
    });

    it('calls a reply with text unmatched when nothing of it was found', async () => {
      expect(await plan()).toEqual({ ...EMPTY, kept: 'unmatched' });
      expect(await plan({ ...ROW, content: ' \n' })).toEqual({ ...EMPTY, kept: 'none' });

      pendingFindMany.mockResolvedValue([pending('p-own', 'OLD')]);
      expect(await plan()).toEqual({ ...EMPTY, pendingIds: ['p-own'], kept: 'none' });
    });

    it('keeps a lone chunk group for a reply under 80 non-whitespace characters', async () => {
      const spaced = 'ab '.repeat(30);
      memoryFindMany.mockResolvedValue([memory('c1', spaced, { chunkGroupId: 'g1' })]);

      expect(await plan({ ...ROW, content: spaced })).toEqual({ ...EMPTY, kept: 'ambiguous' });
    });

    it('keeps a locked exact match and the stale row beside it', async () => {
      memoryFindMany.mockResolvedValue([
        memory('exact', 'OLD', { isLocked: true }),
        memory('stale', 'OTHER', { createdAt: STALE }),
      ]);

      expect(await plan()).toEqual({ ...EMPTY, kept: 'ambiguous' });
    });

    it('leaves a locked stale row of another reply, as ambiguous', async () => {
      memoryFindMany.mockResolvedValue([
        memory('exact', 'OLD'),
        memory('stale', 'OTHER', { createdAt: STALE, isLocked: true }),
      ]);

      expect(await plan()).toEqual({ ...EMPTY, memoryIds: ['exact'], kept: 'ambiguous' });
    });

    it('takes the row whose reply differs only in whitespace, in both tables', async () => {
      // The other wording keeps the lone-row rule out of it.
      memoryFindMany.mockResolvedValue([memory('own', 'one.\ntwo'), memory('young', 'OTHER')]);
      pendingFindMany.mockResolvedValue([pending('p-own', 'one.\ntwo'), pending('p2', 'OTHER')]);

      expect(await plan({ ...ROW, content: 'one.two' })).toEqual({
        ...EMPTY,
        memoryIds: ['own'],
        pendingIds: ['p-own'],
        kept: 'ambiguous',
      });
    });

    it('takes a lone row the reply extends, unless it is locked', async () => {
      const stored = 'O'.repeat(80);
      const longer = { ...ROW, content: `${stored} and a tail` };
      memoryFindMany.mockResolvedValue([memory('lone', stored)]);
      expect(await plan(longer)).toEqual({ ...EMPTY, memoryIds: ['lone'], kept: 'none' });

      memoryFindMany.mockResolvedValue([memory('lone', stored, { isLocked: true })]);
      expect(await plan(longer)).toEqual({ ...EMPTY, kept: 'pinned' });

      memoryFindMany.mockResolvedValue([memory('lone', 'OLD')]);
      expect(await plan({ ...ROW, content: 'OLD and a tail' })).toEqual({
        ...EMPTY,
        kept: 'ambiguous',
      });
    });

    it('keeps a lone row of another reply, or of none', async () => {
      memoryFindMany.mockResolvedValue([memory('lone', 'UNRELATED')]);
      expect(await plan()).toEqual({ ...EMPTY, kept: 'ambiguous' });

      memoryFindMany.mockResolvedValue([{ ...memory('lone', ''), content: 'OLD' }]);
      expect(await plan()).toEqual({ ...EMPTY, kept: 'ambiguous' });
    });

    it('judges a lone pending row by the same resemblance', async () => {
      const stored = 'O'.repeat(80);
      pendingFindMany.mockResolvedValue([pending('lone', stored)]);
      expect((await plan({ ...ROW, content: `${stored} and a tail` })).pendingIds).toEqual([
        'lone',
      ]);

      pendingFindMany.mockResolvedValue([pending('lone', 'UNRELATED')]);
      expect(await plan()).toEqual({ ...EMPTY, kept: 'ambiguous' });
    });

    it('keeps a lone chunk group that does not hold the reply’s start', async () => {
      memoryFindMany.mockResolvedValue([
        memory('c1', 'UNRELATED', { chunkGroupId: 'g1' }),
        memory('c2', 'x', { chunkGroupId: 'g1' }),
      ]);

      expect(await plan()).toEqual({ ...EMPTY, kept: 'ambiguous' });
      expect(await plan({ ...ROW, content: ' \n' })).toEqual({ ...EMPTY, kept: 'ambiguous' });
    });

    it('takes a whole lone chunk group, after checking it for a pin', async () => {
      memoryFindMany.mockResolvedValue([
        memory('c1', 'x', { chunkGroupId: 'g1' }),
        memory('c2', `${'O'.repeat(40)}\n${'O'.repeat(60)}`, { chunkGroupId: 'g1' }),
      ]);
      const long = { ...ROW, content: 'O'.repeat(100) };

      expect(await plan(long)).toEqual({ ...EMPTY, chunkGroupIds: ['g1'], kept: 'none' });
      expect(memoryFindFirst).toHaveBeenCalledWith({
        where: { chunkGroupId: 'g1', visibility: 'normal', isLocked: true },
        select: { id: true },
      });

      memoryFindFirst.mockResolvedValue({ id: 'c3' });
      expect(await plan(long)).toEqual({ ...EMPTY, kept: 'pinned' });
    });

    it('keeps everything when several candidates have no exact match', async () => {
      memoryFindMany.mockResolvedValue([
        memory('a', 'X'),
        memory('c1', 'x', { chunkGroupId: 'g1' }),
      ]);

      expect(await plan()).toEqual({ ...EMPTY, kept: 'ambiguous' });
    });

    it('keeps two long unchunked rows that share the reply’s start but not its text', async () => {
      const start = 'S'.repeat(80);
      const longer = { ...ROW, content: `${start} and a tail` };
      memoryFindMany.mockResolvedValue([
        memory('first', `${start} first tail`),
        memory('second', `${start} second tail`),
      ]);

      expect(await plan(longer)).toEqual({ ...EMPTY, kept: 'ambiguous' });
    });

    it('keeps a long unchunked row beside a chunk group, when neither is exact', async () => {
      const start = 'S'.repeat(80);
      const longer = { ...ROW, content: `${start} and a tail` };
      memoryFindMany.mockResolvedValue([
        memory('unchunked', `${start} first tail`),
        memory('c1', start, { chunkGroupId: 'g1' }),
        memory('c2', 'x', { chunkGroupId: 'g1' }),
      ]);

      expect(await plan(longer)).toEqual({ ...EMPTY, kept: 'ambiguous' });
    });

    it('treats a full page as ambiguous, one row short as readable', async () => {
      const rows = (count: number) =>
        Array.from({ length: count }, (_, i) => memory(`m${i}`, 'OLD'));

      memoryFindMany.mockResolvedValue(rows(PAGE));
      expect(await plan()).toEqual({ ...EMPTY, kept: 'ambiguous' });

      memoryFindMany.mockResolvedValue(rows(PAGE - 1));
      expect((await plan()).memoryIds).toHaveLength(PAGE - 1);
    });

    it('treats a full pending page as ambiguous, one row short as readable', async () => {
      const rows = (count: number) =>
        Array.from({ length: count }, (_, i) => pending(`p${i}`, 'OLD'));

      pendingFindMany.mockResolvedValue(rows(PAGE));
      expect(await plan()).toEqual({ ...EMPTY, kept: 'ambiguous' });

      pendingFindMany.mockResolvedValue(rows(PAGE - 1));
      expect((await plan()).pendingIds).toHaveLength(PAGE - 1);
    });

    it('judges the pending table by the same rules, on its own', async () => {
      memoryFindMany.mockResolvedValue([memory('a', 'X'), memory('b', 'Y')]);
      pendingFindMany.mockResolvedValue([
        pending('p-exact', 'OLD'),
        pending('p-stale', 'OTHER', { createdAt: STALE }),
        pending('p-young', 'OTHER'),
      ]);

      expect(await plan()).toEqual({
        ...EMPTY,
        pendingIds: ['p-exact'],
        kept: 'ambiguous',
      });
    });

    it('reports ambiguous over pinned', async () => {
      memoryFindMany.mockResolvedValue([memory('a', 'OLD', { isLocked: true })]);
      pendingFindMany.mockResolvedValue([pending('p1', 'X'), pending('p2', 'Y')]);

      expect((await plan()).kept).toBe('ambiguous');
    });
  });

  describe('untriggered', () => {
    const LONG = 'L'.repeat(CHUNK_PREFIX_LENGTH);
    const chunk = (id: string, content: string, chunkGroupId = 'g1') => ({
      id,
      content,
      isLocked: false,
      chunkGroupId,
    });
    const longRow = (content = LONG) => ({ ...ROW, content });

    beforeEach(() => {
      findFirstTrigger.mockResolvedValue(null);
    });

    it('reads nothing for an empty or whitespace reply', async () => {
      expect(await plan({ ...ROW, content: '  \n' })).toEqual({ ...EMPTY, kept: 'none' });
      expect(memoryFindMany).not.toHaveBeenCalled();
      expect(pendingFindMany).not.toHaveBeenCalled();
    });

    it('takes exactly one exact match, not a prefilter-only hit', async () => {
      memoryFindMany.mockResolvedValue([memory('exact', 'OLD'), memory('longer', 'OLD and more')]);

      expect(await plan()).toEqual({ ...EMPTY, memoryIds: ['exact'], kept: 'none' });
    });

    it('looks rows up by the reply’s start, not the whole reply', async () => {
      await plan(longRow(`${LONG}tail`));

      expect(memoryFindMany.mock.calls[0][0].where.OR[0]).toEqual({ content: { contains: LONG } });
      expect(pendingFindMany.mock.calls[0][0].where.text).toEqual({ contains: LONG });
    });

    it('takes the row whose reply differs only in whitespace, in both tables', async () => {
      memoryFindMany.mockResolvedValue([memory('own', `${LONG}\ntail`)]);
      pendingFindMany.mockResolvedValue([pending('p-own', `${LONG}\ntail`)]);

      expect(await plan(longRow(`${LONG}tail`))).toEqual({
        ...EMPTY,
        memoryIds: ['own'],
        pendingIds: ['p-own'],
        kept: 'none',
      });
    });

    it('keeps a locked exact match', async () => {
      memoryFindMany.mockResolvedValue([memory('exact', 'OLD', { isLocked: true })]);

      expect(await plan()).toEqual({ ...EMPTY, kept: 'pinned' });
    });

    it('finds a chunk group’s start through whitespace', async () => {
      memoryFindMany.mockResolvedValue([chunk('c1', `${LONG.slice(0, 40)}\n${LONG.slice(40)}`)]);

      expect((await plan(longRow())).chunkGroupIds).toEqual(['g1']);
    });

    it('keeps two twins', async () => {
      memoryFindMany.mockResolvedValue([memory('a', 'OLD'), memory('b', 'OLD')]);

      expect(await plan()).toEqual({ ...EMPTY, kept: 'ambiguous' });
    });

    it('treats a full candidate page as ambiguous, one short as readable', async () => {
      const page = (count: number) => [
        memory('exact', 'OLD'),
        ...Array.from({ length: count - 1 }, (_, i) => memory(`n${i}`, 'OLD no')),
      ];

      memoryFindMany.mockResolvedValue(page(UNTRIGGERED_CANDIDATES));
      expect(await plan()).toEqual({ ...EMPTY, kept: 'ambiguous' });

      memoryFindMany.mockResolvedValue(page(UNTRIGGERED_CANDIDATES - 1));
      expect((await plan()).memoryIds).toEqual(['exact']);
    });

    it('takes the one chunk group holding a long reply’s start', async () => {
      memoryFindMany.mockResolvedValue([chunk('c1', `{user}: hi\n{assistant}: ${LONG}`)]);

      expect(await plan(longRow())).toEqual({ ...EMPTY, chunkGroupIds: ['g1'], kept: 'none' });
    });

    it('keeps a pinned chunk group whole', async () => {
      memoryFindMany.mockResolvedValue([chunk('c1', LONG)]);
      memoryFindFirst.mockResolvedValue({ id: 'c2' });

      expect(await plan(longRow())).toEqual({ ...EMPTY, kept: 'pinned' });
    });

    it('cannot decide a chunk group for a reply shorter than the prefix', async () => {
      const short = 'L'.repeat(CHUNK_PREFIX_LENGTH - 1);
      memoryFindMany.mockResolvedValue([chunk('c1', short)]);

      expect(await plan(longRow(short))).toEqual({ ...EMPTY, kept: 'ambiguous' });
    });

    it('cannot decide between two chunk groups', async () => {
      memoryFindMany.mockResolvedValue([chunk('c1', LONG), chunk('c2', LONG, 'g2')]);

      expect(await plan(longRow())).toEqual({ ...EMPTY, kept: 'ambiguous' });
    });

    it('ignores a chunk the prefilter returned that lacks the start', async () => {
      memoryFindMany.mockResolvedValue([chunk('c1', 'something else')]);

      expect(await plan(longRow())).toEqual({ ...EMPTY, kept: 'unmatched' });
    });

    it('calls a reply with text unmatched when nothing of it was found', async () => {
      expect(await plan()).toEqual({ ...EMPTY, kept: 'unmatched' });

      pendingFindMany.mockResolvedValue([pending('p-own', 'OLD')]);
      expect(await plan()).toEqual({ ...EMPTY, pendingIds: ['p-own'], kept: 'none' });
    });

    it('cannot decide a chunk group for a long raw reply with under 80 characters', async () => {
      const spaced = 'ab '.repeat(30);
      memoryFindMany.mockResolvedValue([chunk('c1', spaced)]);

      expect(await plan(longRow(spaced))).toEqual({ ...EMPTY, kept: 'ambiguous' });
    });

    it('takes exactly one exact pending row that carries no message ids', async () => {
      pendingFindMany.mockResolvedValue([
        pending('p1', 'OLD'),
        pending('p-keyed', 'OLD', { metadata: { messageIds: ['1'] } }),
      ]);

      expect(await plan()).toEqual({ ...EMPTY, pendingIds: ['p1'], kept: 'none' });
    });

    it('keeps two pending twins, and a full pending page', async () => {
      pendingFindMany.mockResolvedValue([pending('p1', 'OLD'), pending('p2', 'OLD')]);
      expect(await plan()).toEqual({ ...EMPTY, kept: 'ambiguous' });

      pendingFindMany.mockResolvedValue([
        pending('p1', 'OLD'),
        pending('p2', 'no'),
        pending('p3', 'no'),
      ]);
      expect(await plan()).toEqual({ ...EMPTY, kept: 'ambiguous' });
    });
  });

  // The real sibling module runs through the same prisma mock; its reads are
  // told apart from the primary ones by the `in` persona filter.
  describe('other answered messages', () => {
    type Where = { personaId: string | { in: string[] } };
    const isSibling = (args: { where: Where }) => typeof args.where.personaId !== 'string';

    const LONG = 'L'.repeat(CHUNK_PREFIX_LENGTH);
    const sibling = (id: string, reply = 'OLD', extra = {}) =>
      memory(id, reply, { personaId: 'persona-2', messageIds: ['s1'], ...extra });
    const siblingPending = (id: string) =>
      pending(id, 'OLD', { personaId: 'persona-2', metadata: { messageIds: ['s1'] } });

    function reads(tables: {
      primary?: object[];
      siblings?: object[];
      primaryPending?: object[];
      siblingPending?: object[];
    }) {
      memoryFindMany.mockImplementation(async (args: { where: Where }) =>
        isSibling(args) ? (tables.siblings ?? []) : (tables.primary ?? [])
      );
      pendingFindMany.mockImplementation(async (args: { where: Where }) =>
        isSibling(args) ? (tables.siblingPending ?? []) : (tables.primaryPending ?? [])
      );
    }

    /** The history read serves the candidate search and the live-twin check. */
    const serveCandidates = (personaId: string) =>
      candidateFindMany.mockImplementation(async ({ where }: { where: { role: string } }) =>
        where.role === 'user' ? [{ personaId, discordMessageId: ['s1'] }] : []
      );

    beforeEach(() => {
      findFirstTrigger.mockResolvedValue({ role: 'user', discordMessageId: ['t1'] });
      serveCandidates('persona-2');
    });

    it('leaves the replies forgotten in the same pass out of the twin read', async () => {
      reads({ siblings: [sibling('theirs')] });

      await planDeletedReplyMemories(prisma, ROW, ['reply-2']);

      const twinReads = candidateFindMany.mock.calls.filter(
        ([args]) => args.where.role === 'assistant'
      );
      expect(twinReads).toHaveLength(1);
      expect(twinReads[0][0].where.id).toEqual({ notIn: ['reply-1', 'reply-2'] });
    });

    it('plans a sibling memory and pending row beside the primary’s', async () => {
      reads({
        primary: [memory('own', 'OLD')],
        siblings: [sibling('theirs')],
        primaryPending: [pending('p-own', 'OLD')],
        siblingPending: [siblingPending('p-theirs')],
      });

      expect(await plan()).toEqual({
        memoryIds: ['own', 'theirs'],
        chunkGroupIds: [],
        pendingIds: ['p-own', 'p-theirs'],
        siblingIds: ['theirs', 'p-theirs'],
        kept: 'none',
      });
    });

    it('leaves the primary trigger out of the candidate search', async () => {
      await plan();

      expect(candidateFindMany.mock.calls[0][0].where.NOT).toEqual({
        discordMessageId: { hasSome: ['t1'] },
      });
    });

    it('runs without a trigger, leaving nothing out', async () => {
      findFirstTrigger.mockResolvedValue(null);
      reads({ siblings: [sibling('theirs')] });

      expect(await plan()).toEqual({
        ...EMPTY,
        memoryIds: ['theirs'],
        siblingIds: ['theirs'],
        kept: 'none',
      });
      expect(candidateFindMany.mock.calls[0][0].where).not.toHaveProperty('NOT');
    });

    it('does not hold back an exact sibling for an ambiguous primary', async () => {
      reads({ primary: [memory('young', 'OTHER')], siblings: [sibling('theirs')] });

      expect(await plan()).toMatchObject({ memoryIds: ['theirs'], kept: 'ambiguous' });
    });

    it('does not hold back an exact primary for an ambiguous sibling', async () => {
      // A chunk group under a short reply cannot be decided.
      reads({
        primary: [memory('own', 'OLD')],
        siblings: [sibling('c1', 'OLD', { chunkGroupId: 'g1' })],
      });

      expect(await plan()).toEqual({ ...EMPTY, memoryIds: ['own'], kept: 'ambiguous' });
    });

    it('lists an id both sides hold once, and not as a sibling’s', async () => {
      serveCandidates('persona-1');
      reads({
        primary: [memory('both', 'OLD')],
        siblings: [sibling('both', 'OLD', { personaId: 'persona-1', messageIds: ['t1', 's1'] })],
      });

      expect(await plan()).toEqual({ ...EMPTY, memoryIds: ['both'], kept: 'none' });
    });

    it('drops a pinned sibling group and reports it pinned', async () => {
      reads({ siblings: [sibling('c1', LONG, { chunkGroupId: 'g2' })] });
      memoryFindFirst.mockResolvedValue({ id: 'c2' });

      expect(await plan({ ...ROW, content: LONG })).toEqual({ ...EMPTY, kept: 'pinned' });
    });

    it('checks a group both sides plan for a pin once', async () => {
      serveCandidates('persona-1');
      const chunk = memory('c1', LONG, { chunkGroupId: 'g1' });
      reads({
        primary: [chunk],
        siblings: [{ ...chunk, personaId: 'persona-1', messageIds: ['t1', 's1'] }],
      });

      expect(await plan({ ...ROW, content: LONG })).toEqual({
        ...EMPTY,
        chunkGroupIds: ['g1'],
        kept: 'none',
      });
      expect(memoryFindFirst).toHaveBeenCalledTimes(1);
    });
  });
});
