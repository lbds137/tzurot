/**
 * Unit tests for the candidate search: the exact queries and the rows dropped.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { COALESCING } from '@tzurot/common-types/constants/message';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { findSiblingCandidates } from './siblingCandidates.js';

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
