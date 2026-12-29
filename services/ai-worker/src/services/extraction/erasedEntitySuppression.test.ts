import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { hashErasedEntityName } from '@tzurot/common-types/utils/erasedEntityNames';
import {
  ACTIVE_SUPPRESSION_QUERY_CAP,
  cleanupExpiredErasedEntitySuppressions,
  loadSuppressionContextForGroup,
  matchSuppressedTagKind,
  type ActiveErasedEntitySuppression,
} from './erasedEntitySuppression.js';

const mockLoggerWarn = vi.hoisted(() => vi.fn());
const mockLoggerInfo = vi.hoisted(() => vi.fn());
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      info: mockLoggerInfo,
      warn: mockLoggerWarn,
      error: vi.fn(),
      debug: vi.fn(),
    }),
  };
});

const SALT = '0123456789abcdef0123456789abcdef';
const ERASED_AT = new Date('2026-12-20T00:00:00Z');
const NOW = new Date('2026-12-29T00:00:00Z');

function makeEntry(
  overrides: Partial<ActiveErasedEntitySuppression> = {}
): ActiveErasedEntitySuppression {
  return {
    salt: SALT,
    nameHashes: [hashErasedEntityName(SALT, 'alice')],
    talkedPersonalityIds: ['char-talked'],
    erasedAt: ERASED_AT,
    ...overrides,
  };
}

describe('loadSuppressionContextForGroup', () => {
  beforeEach(() => {
    mockLoggerWarn.mockReset();
  });

  it('short-circuits before loading holder names when no unexpired rows predate oldestSourceAt', async () => {
    const findMany = vi
      .fn()
      .mockResolvedValue([makeEntry({ erasedAt: new Date('2026-12-10T00:00:00Z') })]);
    const findUnique = vi.fn();
    const prisma = {
      erasedEntitySuppression: { findMany },
      persona: { findUnique },
    } as unknown as PrismaClient;

    const ctx = await loadSuppressionContextForGroup(
      prisma,
      'persona-1',
      new Date('2026-12-15T00:00:00Z'),
      NOW
    );

    expect(findMany).toHaveBeenCalledWith({
      where: { expiresAt: { gt: NOW } },
      select: { salt: true, nameHashes: true, talkedPersonalityIds: true, erasedAt: true },
      orderBy: { erasedAt: 'desc' },
      take: ACTIVE_SUPPRESSION_QUERY_CAP,
    });
    expect(findUnique).not.toHaveBeenCalled();
    expect(ctx.suppressions).toEqual([]);
    expect(ctx.holderNames.size).toBe(0);
  });

  it('loads holder owner names when at least one row covers oldestSourceAt (inclusive)', async () => {
    const entry = makeEntry({ erasedAt: ERASED_AT });
    const findMany = vi.fn().mockResolvedValue([entry]);
    const findUnique = vi.fn().mockResolvedValue({
      owner: {
        username: 'HolderUser',
        ownedPersonas: [{ name: 'AltName', preferredName: 'PrefName' }],
      },
    });
    const prisma = {
      erasedEntitySuppression: { findMany },
      persona: { findUnique },
    } as unknown as PrismaClient;

    const ctx = await loadSuppressionContextForGroup(prisma, 'persona-1', ERASED_AT, NOW);

    expect(ctx.suppressions).toEqual([entry]);
    expect([...ctx.holderNames]).toEqual(['holderuser', 'altname', 'prefname']);
  });

  it('returns empty holderNames when personaId is null', async () => {
    const entry = makeEntry();
    const findUnique = vi.fn();
    const prisma = {
      erasedEntitySuppression: { findMany: vi.fn().mockResolvedValue([entry]) },
      persona: { findUnique },
    } as unknown as PrismaClient;

    const ctx = await loadSuppressionContextForGroup(
      prisma,
      null,
      new Date('2026-12-01T00:00:00Z'),
      NOW
    );

    expect(findUnique).not.toHaveBeenCalled();
    expect(ctx.suppressions).toEqual([entry]);
    expect(ctx.holderNames.size).toBe(0);
  });

  it('warns when the query hits ACTIVE_SUPPRESSION_QUERY_CAP', async () => {
    const rows = Array.from({ length: ACTIVE_SUPPRESSION_QUERY_CAP }, (_, i) =>
      makeEntry({ salt: String(i).padStart(32, '0'), erasedAt: ERASED_AT })
    );
    const prisma = {
      erasedEntitySuppression: { findMany: vi.fn().mockResolvedValue(rows) },
      persona: { findUnique: vi.fn().mockResolvedValue(null) },
    } as unknown as PrismaClient;

    await loadSuppressionContextForGroup(
      prisma,
      'persona-1',
      new Date('2026-12-01T00:00:00Z'),
      NOW
    );

    expect(mockLoggerWarn).toHaveBeenCalledWith(
      { cap: ACTIVE_SUPPRESSION_QUERY_CAP },
      'Active erased-entity suppression query hit row cap'
    );
  });
});

describe('matchSuppressedTagKind', () => {
  it('returns null when suppressions list is empty', () => {
    expect(
      matchSuppressedTagKind(['user:alice'], 'char-talked', {
        suppressions: [],
        holderNames: new Set(),
      })
    ).toBeNull();
  });

  it('matches user: on any character and person: only on talked-to characters', () => {
    const ctx = { suppressions: [makeEntry()], holderNames: new Set<string>() };

    expect(matchSuppressedTagKind(['User:ALICE'], 'char-other', ctx)).toBe('user');
    expect(matchSuppressedTagKind(['person:alice'], 'char-talked', ctx)).toBe('person');
    expect(matchSuppressedTagKind(['person:alice'], 'char-other', ctx)).toBeNull();
  });

  it('respects the namesake guard and ignores non-user/non-person prefixes', () => {
    const ctx = { suppressions: [makeEntry()], holderNames: new Set(['alice']) };

    expect(matchSuppressedTagKind(['user:alice', 'person:alice'], 'char-talked', ctx)).toBeNull();
    expect(
      matchSuppressedTagKind(['character:alice', 'friend:alice', 'user'], 'char-talked', {
        suppressions: [makeEntry()],
        holderNames: new Set(),
      })
    ).toBeNull();
  });
});

describe('cleanupExpiredErasedEntitySuppressions', () => {
  beforeEach(() => {
    mockLoggerInfo.mockReset();
  });

  it('deletes rows with expiresAt < now and logs when count > 0', async () => {
    const deleteMany = vi.fn().mockResolvedValue({ count: 3 });
    const prisma = { erasedEntitySuppression: { deleteMany } } as unknown as PrismaClient;

    await expect(cleanupExpiredErasedEntitySuppressions(prisma, NOW)).resolves.toEqual({
      deletedCount: 3,
    });
    expect(deleteMany).toHaveBeenCalledWith({ where: { expiresAt: { lt: NOW } } });
    expect(mockLoggerInfo).toHaveBeenCalledTimes(1);
  });
});
