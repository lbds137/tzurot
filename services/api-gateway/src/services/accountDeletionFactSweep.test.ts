import { describe, it, expect, vi } from 'vitest';
import type { Prisma } from '@tzurot/common-types/services/prisma';
import { hashErasedEntityName } from '@tzurot/common-types/utils/erasedEntityNames';
import {
  findTalkedPersonalityIds,
  recordErasedEntitySuppression,
  sweepFactsByEntityTags,
} from './accountDeletionFactSweep.js';

describe('findTalkedPersonalityIds', () => {
  it('returns [] without querying when personaIds is empty', async () => {
    const queryRaw = vi.fn();
    const tx = { $queryRaw: queryRaw } as unknown as Prisma.TransactionClient;

    await expect(findTalkedPersonalityIds(tx, [], ['del-1'])).resolves.toEqual([]);
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('queries surviving talked-to characters and maps personalityId values', async () => {
    const queryRaw = vi.fn().mockResolvedValue([{ personalityId: 'char-a' }]);
    const tx = { $queryRaw: queryRaw } as unknown as Prisma.TransactionClient;

    await expect(findTalkedPersonalityIds(tx, ['p-1'], ['del-1'])).resolves.toEqual(['char-a']);
    expect(queryRaw).toHaveBeenCalledTimes(1);
    const call = queryRaw.mock.calls[0];
    expect(call[1]).toEqual(['p-1']);
    expect(call[2]).toEqual(['p-1']);
    expect(call[3]).toEqual(['p-1']);
    expect(call[4]).toEqual(['del-1']);
  });
});

describe('sweepFactsByEntityTags', () => {
  it('returns 0 without querying when normalizedNames is empty', async () => {
    const executeRaw = vi.fn();
    const tx = { $executeRaw: executeRaw } as unknown as Prisma.TransactionClient;

    await expect(
      sweepFactsByEntityTags(tx, {
        userId: 'u-1',
        normalizedNames: [],
        talkedPersonalityIds: ['char-a'],
      })
    ).resolves.toBe(0);
    expect(executeRaw).not.toHaveBeenCalled();
  });

  it('passes user: tags, talkedPersonalityIds, person: tags, and userId to SQL', async () => {
    const executeRaw = vi.fn().mockResolvedValue(4);
    const tx = { $executeRaw: executeRaw } as unknown as Prisma.TransactionClient;

    const deleted = await sweepFactsByEntityTags(tx, {
      userId: 'u-1',
      normalizedNames: ['alice', 'vee'],
      talkedPersonalityIds: ['char-a'],
    });

    expect(deleted).toBe(4);
    expect(executeRaw).toHaveBeenCalledTimes(1);
    const call = executeRaw.mock.calls[0];
    expect(call[1]).toEqual(['user:alice', 'user:vee']);
    expect(call[2]).toEqual(['char-a']);
    expect(call[3]).toEqual(['person:alice', 'person:vee']);
    expect(call[4]).toBe('u-1');
  });
});

describe('recordErasedEntitySuppression', () => {
  it('skips creating a row when normalizedNames is empty', async () => {
    const create = vi.fn();
    const tx = { erasedEntitySuppression: { create } } as unknown as Prisma.TransactionClient;

    await recordErasedEntitySuppression(tx, { normalizedNames: [], talkedPersonalityIds: [] });
    expect(create).not.toHaveBeenCalled();
  });

  it('stores per-erasure salted SHA-256 hashes (no plaintext) with a 90-day expiry', async () => {
    const create = vi.fn().mockResolvedValue({ id: 'supp-1' });
    const tx = { erasedEntitySuppression: { create } } as unknown as Prisma.TransactionClient;
    const erasedAt = new Date('2026-12-29T12:00:00Z');

    await recordErasedEntitySuppression(tx, {
      normalizedNames: ['alice', 'vee'],
      talkedPersonalityIds: ['char-a'],
      erasedAt,
    });

    expect(create).toHaveBeenCalledTimes(1);
    const data = create.mock.calls[0][0].data as {
      salt: string;
      nameHashes: string[];
      talkedPersonalityIds: string[];
      erasedAt: Date;
      expiresAt: Date;
    };
    expect(data.salt).toMatch(/^[0-9a-f]{32}$/);
    expect(data.nameHashes).toEqual([
      hashErasedEntityName(data.salt, 'alice'),
      hashErasedEntityName(data.salt, 'vee'),
    ]);
    expect(data.nameHashes.join(',')).not.toContain('alice');
    expect(data.nameHashes.join(',')).not.toContain('vee');
    expect(data.talkedPersonalityIds).toEqual(['char-a']);
    expect(data.erasedAt).toEqual(erasedAt);
    expect(data.expiresAt).toEqual(new Date('2027-03-29T12:00:00Z'));
  });
});
