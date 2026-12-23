/**
 * Unit tests for the pure helpers of the reroll attempt module: metadata
 * merging and the abort tombstone list. The lock and the abort transaction are
 * pinned against real rows in `historyReroll.component.test.ts`.
 */

import { describe, it, expect, vi } from 'vitest';

vi.mock('@tzurot/conversation-history', () => ({
  propagateDeletionToFacts: vi.fn(),
  mergeMessageMetadata: vi.fn().mockResolvedValue('updated'),
}));

import {
  abortRerollAttempt,
  committedMode,
  committedRowMetadata,
  isTombstoned,
  metadataRecord,
  storedIncognito,
  storedIncognitoKind,
  nextTombstones,
} from './rerollAttempt.js';

describe('metadata reads', () => {
  it('treats absent, array and non-object metadata as empty', () => {
    expect(metadataRecord(null)).toEqual({});
    expect(metadataRecord([1])).toEqual({});
    expect(metadataRecord('x')).toEqual({});
  });

  it('reads the stored flag only when it is exactly true', () => {
    expect(storedIncognito({ messageMetadata: { incognito: true } })).toBe(true);
    expect(storedIncognito({ messageMetadata: { incognito: false } })).toBe(false);
    expect(storedIncognito({ messageMetadata: {} })).toBe(false);
  });

  it('reads a recognised kind and ignores anything else', () => {
    expect(storedIncognitoKind({ messageMetadata: { incognitoKind: 'session' } })).toBe('session');
    expect(storedIncognitoKind({ messageMetadata: { incognitoKind: 'bogus' } })).toBeUndefined();
    expect(storedIncognitoKind({ messageMetadata: null })).toBeUndefined();
  });
});

describe('metadata reads with a stored turnMode', () => {
  const allOn = { usesPast: true, leavesTrace: true, knowsYou: true };

  it.each([
    ['all on', { turnMode: allOn }, false, undefined],
    [
      'all on beside a session mark',
      { turnMode: allOn, incognito: true, incognitoKind: 'session' },
      true,
      'session',
    ],
    [
      'all on beside a summon mark',
      { turnMode: allOn, incognito: true, incognitoKind: 'summon' },
      true,
      'summon',
    ],
    [
      'no trace beside incognito false',
      { turnMode: { ...allOn, leavesTrace: false }, incognito: false },
      true,
      'session',
    ],
    ['a malformed turnMode', { turnMode: 'x' }, true, 'summon'],
  ])('reads %s', (_name, messageMetadata, incognito, kind) => {
    expect(storedIncognito({ messageMetadata })).toBe(incognito);
    expect(storedIncognitoKind({ messageMetadata })).toBe(kind);
  });

  it('still reads a committed incognito reply as incognito over an old leavesTrace turnMode', () => {
    const messageMetadata = committedRowMetadata({ turnMode: allOn }, true, 'session');

    expect(storedIncognito({ messageMetadata })).toBe(true);
    expect(storedIncognitoKind({ messageMetadata })).toBe('session');
  });
});

describe('committedRowMetadata', () => {
  it('always carries an explicit incognito boolean', () => {
    expect(committedRowMetadata({}, false, undefined)).toEqual({ incognito: false });
    expect(committedRowMetadata(null, true, undefined)).toEqual({ incognito: true });
  });

  it('keeps other keys, drops the old tombstones and the old kind', () => {
    expect(
      committedRowMetadata(
        { custom: 1, abortedRerollAttempts: ['a'], incognito: true, incognitoKind: 'session' },
        false,
        'summon'
      )
    ).toEqual({ custom: 1, incognito: false });
  });

  it('writes the kind only beside incognito: true', () => {
    expect(committedRowMetadata({}, true, 'summon')).toEqual({
      incognito: true,
      incognitoKind: 'summon',
    });
  });
});

describe('committedMode', () => {
  const on = { usesPast: true, leavesTrace: true, knowsYou: true };
  const off = { usesPast: false, leavesTrace: false, knowsYou: false };
  const fresh = { usesPast: false, leavesTrace: true, knowsYou: true };
  const session = { usesPast: true, leavesTrace: false, knowsYou: true };

  it('takes the stricter of the row and the body, in either order', () => {
    expect(committedMode({ turnMode: off }, { turnMode: on }).turnMode).toEqual(off);
    expect(committedMode({ turnMode: on }, { turnMode: off }).turnMode).toEqual(off);
    expect(committedMode({ turnMode: fresh }, { turnMode: session }).turnMode).toEqual({
      usesPast: false,
      leavesTrace: false,
      knowsYou: true,
    });
  });

  it('counts what the body incognito flag and kind imply', () => {
    expect(committedMode({ turnMode: on }, { incognito: true, incognitoKind: 'session' })).toEqual({
      incognito: true,
      incognitoKind: 'session',
      turnMode: session,
    });
    expect(committedMode({ turnMode: on }, { incognito: true })).toEqual({
      incognito: true,
      incognitoKind: 'summon',
      turnMode: off,
    });
  });

  it('never loosens a no-trace row for a body that says incognito: false', () => {
    expect(
      committedMode({ incognito: true, incognitoKind: 'summon' }, { incognito: false })
    ).toEqual({ incognito: true, incognitoKind: 'summon', turnMode: undefined });
    expect(committedMode({ turnMode: off }, { incognito: false }).incognito).toBe(true);
  });

  it('writes no turnMode when neither side carried one', () => {
    expect(committedMode({ incognito: true }, { incognito: true })).toEqual({
      incognito: true,
      incognitoKind: undefined,
      turnMode: undefined,
    });
    expect(committedMode({}, {})).toEqual({
      incognito: false,
      incognitoKind: undefined,
      turnMode: undefined,
    });
  });

  it('records a no-past mode an old bot cannot speak to', () => {
    expect(committedMode({ turnMode: fresh }, { incognito: false })).toEqual({
      incognito: false,
      incognitoKind: undefined,
      turnMode: fresh,
    });
  });
});

describe('abortRerollAttempt', () => {
  it('deletes the pending rows before it updates the memories', async () => {
    const memoryUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    const pendingDeleteMany = vi.fn().mockResolvedValue({ count: 1 });
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      conversationHistory: {
        findFirst: vi.fn().mockResolvedValue(null),
        findUnique: vi
          .fn()
          .mockResolvedValue({ messageMetadata: {}, content: 'OLD', deletedAt: null }),
      },
      jobResult: { findUnique: vi.fn().mockResolvedValue(null) },
      memory: { updateMany: memoryUpdateMany },
      pendingMemory: { deleteMany: pendingDeleteMany },
      persona: { findMany: vi.fn().mockResolvedValue([{ id: 'persona-1' }]) },
    };
    const prisma = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      $transaction: vi.fn((fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
    } as unknown as Parameters<typeof abortRerollAttempt>[0]['prisma'];

    await abortRerollAttempt({
      prisma,
      rowId: '7c1e9b55-0000-4000-8000-00000000a102',
      attemptId: 'attempt-1',
      jobId: 'job-1',
      ownerScope: {},
      row: { personaId: 'persona-1', personalityId: 'personality-1', ownerId: 'owner-1' },
      newMemoryIds: ['m1'],
      newPendingIds: ['p1'],
      keepMemoryIds: [],
    });

    expect(pendingDeleteMany.mock.invocationCallOrder[0]).toBeLessThan(
      memoryUpdateMany.mock.invocationCallOrder[0]
    );
  });
});

describe('abort tombstones', () => {
  it('appends an attempt id once', () => {
    const once = nextTombstones({ incognito: true }, 'a1');
    const twice = nextTombstones({ abortedRerollAttempts: once }, 'a1');

    expect(once).toEqual(['a1']);
    expect(twice).toEqual(['a1']);
    expect(isTombstoned({ abortedRerollAttempts: twice }, 'a1')).toBe(true);
    expect(isTombstoned({ abortedRerollAttempts: twice }, 'a2')).toBe(false);
  });

  it('keeps only the newest 10', () => {
    let list: string[] = [];
    for (let i = 0; i < 12; i++) {
      list = nextTombstones({ abortedRerollAttempts: list }, `a${i}`);
    }

    expect(list).toHaveLength(10);
    expect(list[0]).toBe('a2');
    expect(list.at(-1)).toBe('a11');
  });

  it('is not tombstoned when metadata has no list or a malformed one', () => {
    expect(isTombstoned(null, 'a')).toBe(false);
    expect(isTombstoned({ abortedRerollAttempts: 'a' }, 'a')).toBe(false);
  });
});
