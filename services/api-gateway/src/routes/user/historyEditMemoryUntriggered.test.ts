/**
 * Unit tests for template/block checks and untriggered exchange memory planning.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';

const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => mockLogger,
  };
});

import {
  planUntriggeredExchange,
  primaryBlockReason,
  templateBlock,
} from './historyEditMemoryUntriggered.js';

const ROW = {
  id: 'row-w',
  content: 'WEIGH-IN',
  channelId: '123456789012345678',
  personaId: 'persona-1',
  personalityId: 'personality-1',
  createdAt: new Date('2026-06-04T12:00:00.000Z'),
};

describe('templateBlock', () => {
  it('returns off-template for stored text outside the template', () => {
    expect(templateBlock('free-form text', 'NEW')).toBe('off-template');
    expect(templateBlock('free-form text', undefined)).toBe('off-template');
  });

  it('returns reply-off-template when newReply makes the template unparseable', () => {
    expect(templateBlock('{user}: hi\n{assistant}: OLD', 'a\n{assistant}: b')).toBe(
      'reply-off-template'
    );
  });

  it('returns null when stored text parses and newReply is absent or safe', () => {
    expect(templateBlock('{user}: hi\n{assistant}: OLD', undefined)).toBeNull();
    expect(templateBlock('{user}: hi\n{assistant}: OLD', 'NEW')).toBeNull();
  });
});

describe('primaryBlockReason', () => {
  const cleanMemory = {
    isLocked: false,
    chunkGroupId: null,
    content: '{user}: hi\n{assistant}: OLD',
  };
  const cleanPending = { text: '{user}: hi\n{assistant}: OLD' };

  it('ranks locked ahead of chunked, off-template, and reply-off-template', () => {
    expect(
      primaryBlockReason(
        { isLocked: true, chunkGroupId: 'g', content: 'free-form' },
        cleanPending,
        'a\n{assistant}: b'
      )
    ).toBe('locked');
  });

  it('ranks chunked ahead of off-template and reply-off-template', () => {
    expect(
      primaryBlockReason(
        { isLocked: false, chunkGroupId: 'g', content: 'free-form' },
        cleanPending,
        'a\n{assistant}: b'
      )
    ).toBe('chunked');
  });

  it('ranks stored off-template ahead of reply-off-template across memory and pending', () => {
    expect(primaryBlockReason(cleanMemory, { text: 'free-form' }, 'a\n{assistant}: b')).toBe(
      'off-template'
    );
  });

  it('returns reply-off-template when stored rows parse but newReply does not', () => {
    expect(primaryBlockReason(cleanMemory, cleanPending, 'a\n{assistant}: b')).toBe(
      'reply-off-template'
    );
  });

  it('returns null when rows are absent or clean', () => {
    expect(primaryBlockReason(undefined, undefined, 'NEW')).toBeNull();
    expect(primaryBlockReason(cleanMemory, cleanPending, 'NEW')).toBeNull();
  });
});

describe('planUntriggeredExchange', () => {
  const memoryFindMany = vi.fn();
  const pendingFindMany = vi.fn();
  const prisma = {
    memory: { findMany: memoryFindMany },
    pendingMemory: { findMany: pendingFindMany },
  } as unknown as PrismaClient;

  beforeEach(() => {
    vi.clearAllMocks();
    memoryFindMany.mockResolvedValue([]);
    pendingFindMany.mockResolvedValue([]);
  });

  it('warns with edit label and blocks ambiguous on empty reply without querying by default', async () => {
    expect(await planUntriggeredExchange(prisma, { ...ROW, content: '  ' }, 'NEW')).toEqual({
      kind: 'blocked',
      reason: 'ambiguous',
    });
    expect(memoryFindMany).not.toHaveBeenCalled();
    expect(pendingFindMany).not.toHaveBeenCalled();
    expect(mockLogger.warn).toHaveBeenCalledWith(
      { rowId: ROW.id },
      'Untriggered memory plan for an empty reply; edit blocked'
    );
  });

  it('warns with reroll label on empty reply when caller is reroll', async () => {
    expect(
      await planUntriggeredExchange(prisma, { ...ROW, content: '' }, undefined, {
        caller: 'reroll',
      })
    ).toEqual({
      kind: 'blocked',
      reason: 'ambiguous',
    });
    expect(mockLogger.warn).toHaveBeenCalledWith(
      { rowId: ROW.id },
      'Untriggered memory plan for an empty reply; reroll blocked'
    );
  });

  it.each([
    ['default edit', undefined, 'edit'],
    ['explicit reroll', 'reroll', 'reroll'],
  ] as const)(
    'warns with %s caller label on ambiguous untriggered matches',
    async (_case, caller, label) => {
      memoryFindMany.mockResolvedValue([
        {
          id: 'mem-1',
          content: '{user}: nudge\n{assistant}: WEIGH-IN',
          isLocked: false,
          chunkGroupId: null,
        },
        {
          id: 'mem-2',
          content: '{user}: second\n{assistant}: WEIGH-IN',
          isLocked: false,
          chunkGroupId: null,
        },
      ]);

      expect(
        await planUntriggeredExchange(
          prisma,
          ROW,
          caller === 'reroll' ? undefined : 'NEW',
          caller === undefined ? {} : { caller }
        )
      ).toEqual({
        kind: 'blocked',
        reason: 'ambiguous',
      });
      expect(mockLogger.warn).toHaveBeenCalledWith(
        { rowId: ROW.id, memoryMatches: 2, pendingMatches: 0 },
        `Ambiguous untriggered memory match; ${label} blocked`
      );
    }
  );

  it('forwards maxCreatedAt to findUntriggeredMemoryCandidates', async () => {
    const cap = new Date('2026-06-04T12:01:00.000Z');

    await planUntriggeredExchange(prisma, ROW, 'NEW', { maxCreatedAt: cap });

    expect(memoryFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ createdAt: { gte: ROW.createdAt, lte: cap } }),
      })
    );
    expect(pendingFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ createdAt: { gte: ROW.createdAt, lte: cap } }),
      })
    );
  });

  it('returns sync with matching untriggered memory and pending ids', async () => {
    memoryFindMany.mockResolvedValue([
      {
        id: 'mem-1',
        content: '{user}: nudge\n{assistant}: WEIGH-IN',
        isLocked: false,
        chunkGroupId: null,
      },
    ]);
    pendingFindMany.mockResolvedValue([
      {
        id: 'pend-1',
        text: '{user}: nudge\n{assistant}: WEIGH-IN',
        metadata: { messageIds: [] },
      },
    ]);

    expect(await planUntriggeredExchange(prisma, ROW, 'NEW')).toEqual({
      kind: 'sync',
      memoryIds: ['mem-1'],
      pendingIds: ['pend-1'],
    });
  });

  it.each([
    ['default edit', undefined, 'edit'],
    ['explicit reroll', 'reroll', 'reroll'],
  ] as const)(
    'warns with %s caller label and blocks reply-off-template when newReply breaks the template',
    async (_case, caller, label) => {
      memoryFindMany.mockResolvedValue([
        {
          id: 'mem-1',
          content: '{user}: nudge\n{assistant}: WEIGH-IN',
          isLocked: false,
          chunkGroupId: null,
        },
      ]);

      expect(
        await planUntriggeredExchange(
          prisma,
          ROW,
          'x\n{assistant}: y',
          caller === undefined ? {} : { caller }
        )
      ).toEqual({
        kind: 'blocked',
        reason: 'reply-off-template',
      });
      expect(mockLogger.warn).toHaveBeenCalledWith(
        { rowId: ROW.id, memoryId: 'mem-1', pendingId: undefined, reason: 'reply-off-template' },
        `Untriggered exchange memory cannot follow the ${label}; ${label} blocked`
      );
    }
  );

  it('returns none when no untriggered rows match', async () => {
    expect(await planUntriggeredExchange(prisma, ROW, 'NEW')).toEqual({ kind: 'none' });
  });
});
