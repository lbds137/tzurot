/**
 * Unit tests for the candidate search: the exact queries and the rows dropped.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { COALESCING } from '@tzurot/common-types/constants/message';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import {
  findHeldMessageCandidates,
  findSiblingCandidates,
  HELD_MESSAGE_WINDOW_MS,
} from './siblingCandidates.js';

const CREATED = new Date('2026-06-04T14:00:00.000Z');
const PREVIOUS = new Date('2026-06-04T13:50:00.000Z');
const ROW = { channelId: 'channel-1', personalityId: 'personality-1', createdAt: CREATED };
const SCOPE = { channelId: 'channel-1', personalityId: 'personality-1' };

describe('findSiblingCandidates', () => {
  const findFirst = vi.fn();
  const findMany = vi.fn();
  const prisma = {
    conversationHistory: { findFirst, findMany },
  } as unknown as PrismaClient;

  const userQuery = (after: Date, not?: string[]) => ({
    where: {
      ...SCOPE,
      role: 'user',
      createdAt: { lt: CREATED, gt: after },
      ...(not !== undefined && { NOT: { discordMessageId: { hasSome: not } } }),
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { personaId: true, discordMessageId: true },
    take: COALESCING.MAX_SKIPPED_MESSAGES,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    findFirst.mockResolvedValue(null);
    findMany.mockResolvedValue([]);
  });

  it('reads the user rows after the previous reply, leaving out the primary trigger', async () => {
    findFirst.mockResolvedValue({ createdAt: PREVIOUS });

    await findSiblingCandidates(prisma, ROW, ['t1']);

    expect(findFirst).toHaveBeenCalledWith({
      where: { ...SCOPE, role: 'assistant', createdAt: { lt: CREATED } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { createdAt: true },
    });
    expect(findMany).toHaveBeenCalledWith(userQuery(PREVIOUS, ['t1']));
  });

  it('falls back to the hold deadline with no previous reply, with no primary to leave out', async () => {
    await findSiblingCandidates(prisma, ROW, []);

    const after = new Date(CREATED.getTime() - COALESCING.HOLD_DEADLINE_MS);
    expect(findMany).toHaveBeenCalledWith(userQuery(after));
    expect(findMany.mock.calls[0][0].where).not.toHaveProperty('NOT');
  });

  it('drops rows that carry no Discord message id', async () => {
    const kept = { personaId: 'persona-2', discordMessageId: ['d2'] };
    findMany.mockResolvedValue([{ personaId: 'persona-1', discordMessageId: [] }, kept]);

    expect(await findSiblingCandidates(prisma, ROW, [])).toEqual([kept]);
  });
});

describe('findHeldMessageCandidates', () => {
  const findFirst = vi.fn();
  const findMany = vi.fn();
  const prisma = {
    conversationHistory: { findFirst, findMany },
  } as unknown as PrismaClient;

  const heldQuery = (not?: string[]) => ({
    where: {
      ...SCOPE,
      role: 'user',
      createdAt: { lt: CREATED, gt: new Date(CREATED.getTime() - HELD_MESSAGE_WINDOW_MS) },
      ...(not !== undefined && { NOT: { discordMessageId: { hasSome: not } } }),
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { personaId: true, discordMessageId: true },
    take: 50,
  });

  const rows = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      personaId: 'persona-1',
      discordMessageId: [`d${i}`],
    }));

  beforeEach(() => {
    vi.clearAllMocks();
    findMany.mockResolvedValue([]);
  });

  it('reads the user rows of the whole window, leaving out the primary trigger', async () => {
    await findHeldMessageCandidates(prisma, ROW, ['t1']);

    expect(findMany).toHaveBeenCalledWith(heldQuery(['t1']));
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('has no NOT clause with no primary to leave out', async () => {
    await findHeldMessageCandidates(prisma, ROW, []);

    expect(findMany).toHaveBeenCalledWith(heldQuery());
    expect(findMany.mock.calls[0][0].where).not.toHaveProperty('NOT');
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('reaches back one hold deadline and a minute', () => {
    expect(HELD_MESSAGE_WINDOW_MS).toBe(660_000);
  });

  it('is truncated at a full page and not one row short of it', async () => {
    findMany.mockResolvedValue(rows(49));
    expect((await findHeldMessageCandidates(prisma, ROW, [])).truncated).toBe(false);

    findMany.mockResolvedValue(rows(50));
    expect((await findHeldMessageCandidates(prisma, ROW, [])).truncated).toBe(true);
  });

  it('counts a row without a Discord id toward the page but not as a candidate', async () => {
    findMany.mockResolvedValue([...rows(49), { personaId: 'persona-2', discordMessageId: [] }]);

    const found = await findHeldMessageCandidates(prisma, ROW, []);

    expect(found.candidates).toEqual(rows(49));
    expect(found.truncated).toBe(true);
  });
});
