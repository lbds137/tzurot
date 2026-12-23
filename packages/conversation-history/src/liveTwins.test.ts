/**
 * Unit tests for the live-twin check: the exact query, each verdict, and what a
 * table holds back for it.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { findLiveTwin, holdBackForTwin, LIVE_TWINS_TAKE } from './liveTwins.js';
import { HELD_MESSAGE_WINDOW_MS } from './siblingCandidates.js';
import { nothing } from './tableChoice.js';

const CREATED = new Date('2026-06-04T14:00:00.000Z');
/** 80 non-whitespace characters, the start two replies can share. */
const START = 'S'.repeat(80);
const ROW = {
  id: 'reply-1',
  content: `${START} the deleted tail`,
  channelId: 'channel-1',
  personaId: 'persona-own',
  personalityId: 'personality-1',
  createdAt: CREATED,
};
const UNRELATED = { content: 'something else entirely' };
const EXACT = { content: ROW.content };
const SAME_START = { content: `${START} another tail` };

describe('findLiveTwin', () => {
  const findMany = vi.fn();
  const prisma = { conversationHistory: { findMany } } as unknown as PrismaClient;

  const find = (content = ROW.content) => findLiveTwin(prisma, { ...ROW, content }, []);

  beforeEach(() => {
    vi.clearAllMocks();
    findMany.mockResolvedValue([]);
  });

  it('reads the live replies on both sides of the window, leaving out the forgotten ones', async () => {
    await findLiveTwin(prisma, ROW, ['reply-2', 'reply-1', 'reply-2']);

    expect(findMany).toHaveBeenCalledWith({
      where: {
        channelId: 'channel-1',
        personalityId: 'personality-1',
        role: 'assistant',
        deletedAt: null,
        id: { notIn: ['reply-1', 'reply-2'] },
        createdAt: {
          gte: new Date(CREATED.getTime() - HELD_MESSAGE_WINDOW_MS),
          lte: new Date(CREATED.getTime() + HELD_MESSAGE_WINDOW_MS),
        },
      },
      select: { content: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: LIVE_TWINS_TAKE,
    });
  });

  it('finds none without a reply that shares the text or its start', async () => {
    expect(await find()).toBe('none');

    findMany.mockResolvedValue([UNRELATED]);
    expect(await find()).toBe('none');
  });

  it('finds an exact twin, also one differing only in whitespace', async () => {
    findMany.mockResolvedValue([EXACT]);
    expect(await find()).toBe('exact');

    findMany.mockResolvedValue([{ content: `${START}\nthe  deleted\ttail` }]);
    expect(await find()).toBe('exact');
  });

  it('finds a start twin with a different tail', async () => {
    findMany.mockResolvedValue([SAME_START]);

    expect(await find()).toBe('start');
  });

  it('counts a short reply’s start too', async () => {
    findMany.mockResolvedValue([{ content: 'Short reply and more' }]);

    expect(await find('Short reply')).toBe('start');
  });

  it('prefers an exact twin over a start twin in either order', async () => {
    findMany.mockResolvedValue([SAME_START, EXACT]);
    expect(await find()).toBe('exact');

    findMany.mockResolvedValue([EXACT, SAME_START]);
    expect(await find()).toBe('exact');
  });

  it('cannot rule a twin out from a full page', async () => {
    const rows = (count: number) => Array.from({ length: count }, () => UNRELATED);
    expect(LIVE_TWINS_TAKE).toBe(200);

    findMany.mockResolvedValue(rows(199));
    expect(await find()).toBe('none');

    findMany.mockResolvedValue(rows(200));
    expect(await find()).toBe('exact');
  });
});

describe('holdBackForTwin', () => {
  const full = nothing({ ids: ['a'], groupIds: ['g'], pinned: true });

  it('gives up nothing beside an exact twin', () => {
    expect(holdBackForTwin(full, 'exact')).toEqual(nothing({ ambiguous: true }));
  });

  it('keeps ids and a pin but drops the groups beside a start twin', () => {
    expect(holdBackForTwin(full, 'start')).toEqual(
      nothing({ ids: ['a'], pinned: true, ambiguous: true })
    );
  });

  it('leaves a choice with no group unchanged beside a start twin', () => {
    const choice = nothing({ ids: ['a'] });

    expect(holdBackForTwin(choice, 'start')).toEqual(nothing({ ids: ['a'] }));
  });

  it('leaves a choice unchanged with no twin', () => {
    expect(holdBackForTwin(full, 'none')).toEqual(full);
  });
});
