/**
 * Tests for AssetDescriptionStore — the tier-3 durable home for sticker/emoji
 * vision descriptions (`discord_asset_descriptions`).
 *
 * The load-bearing properties pinned here:
 * - tier-aware writes: `store` creates the row, replaces it on an equal or
 *   higher tier, and never downgrades it (the schema doc's contract);
 * - failure tolerance: a Prisma failure degrades to null / a skipped write and
 *   NEVER propagates — a DB hiccup must not fail a vision turn — and the WARN
 *   carries the snowflake and kind, never the name or the description text.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Prisma, type PrismaClient } from '@tzurot/common-types/services/prisma';
import {
  AssetDescriptionStore,
  assetKind,
  getAssetDescriptionStore,
  registerAssetDescriptionStore,
  resetAssetDescriptionStoreRegistration,
  type StoreAssetDescriptionInput,
} from './AssetDescriptionStore.js';

/** A valid 18-digit Discord snowflake for fixtures. */
const SNOWFLAKE = '123456789012345678';

/**
 * An in-memory stand-in for the `discord_asset_descriptions` table: `create`
 * rejects with P2002 on a duplicate snowflake (like the PK constraint),
 * `updateMany` applies the `snowflake` filter and the `tier.lte` / `tier.lt`
 * filters (an absent tier filter matches every tier, as in Prisma),
 * `findUnique` reads.
 */
function makeTablePrismaStub() {
  const rows = new Map<string, StoreAssetDescriptionInput & { createdAt: Date }>();
  const prisma = {
    discordAssetDescription: {
      findUnique: vi.fn(({ where }: { where: { snowflake: string } }) =>
        Promise.resolve(rows.get(where.snowflake) ?? null)
      ),
      findMany: vi.fn(({ where }: { where: { snowflake: { in: string[] } } }) =>
        Promise.resolve(
          where.snowflake.in
            .map(id => rows.get(id))
            .filter(
              (row): row is StoreAssetDescriptionInput & { createdAt: Date } => row !== undefined
            )
        )
      ),
      create: vi.fn(({ data }: { data: StoreAssetDescriptionInput }) => {
        if (rows.has(data.snowflake)) {
          return Promise.reject(
            new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
              code: 'P2002',
              clientVersion: 'test',
            })
          );
        }
        rows.set(data.snowflake, { ...data, createdAt: new Date(0) });
        return Promise.resolve(data);
      }),
      updateMany: vi.fn(
        ({
          where,
          data,
        }: {
          where: { snowflake: string; tier?: { lte?: number; lt?: number } };
          data: Partial<StoreAssetDescriptionInput>;
        }) => {
          const existing = rows.get(where.snowflake);
          if (
            existing === undefined ||
            existing.tier > (where.tier?.lte ?? Infinity) ||
            existing.tier >= (where.tier?.lt ?? Infinity)
          ) {
            return Promise.resolve({ count: 0 });
          }
          rows.set(where.snowflake, { ...existing, ...data });
          return Promise.resolve({ count: 1 });
        }
      ),
    },
  };
  return { prisma: prisma as unknown as PrismaClient, rows };
}

/**
 * A prisma stub whose ONE named method rejects — the DB-hiccup fixture. The
 * other discord_asset_description operations resolve harmlessly, so a failure
 * that leaks past the method under test is attributable to that method alone.
 */
function makeRejectingPrismaStub(method: 'findUnique' | 'create' | 'findMany', error: unknown) {
  const prisma = {
    discordAssetDescription: {
      findUnique: vi.fn().mockRejectedValue(error),
      create: vi.fn().mockRejectedValue(error),
      findMany: vi.fn().mockRejectedValue(error),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
  };
  // Keep only the named method rejecting; the others resolve harmlessly.
  if (method === 'findUnique') {
    prisma.discordAssetDescription.create.mockResolvedValue({});
    prisma.discordAssetDescription.findMany.mockResolvedValue([]);
  } else if (method === 'create') {
    prisma.discordAssetDescription.findUnique.mockResolvedValue(null);
    prisma.discordAssetDescription.findMany.mockResolvedValue([]);
  } else {
    prisma.discordAssetDescription.findUnique.mockResolvedValue(null);
    prisma.discordAssetDescription.create.mockResolvedValue({});
  }
  return prisma as unknown as PrismaClient;
}

function storeInput(
  overrides: Partial<StoreAssetDescriptionInput> = {}
): StoreAssetDescriptionInput {
  return {
    snowflake: SNOWFLAKE,
    kind: 'sticker',
    name: 'Cool Sticker',
    description: 'A green frog waving',
    model: 'paid-model',
    tier: 2,
    ...overrides,
  };
}

// The WARN must carry identity (snowflake, kind), never the sticker NAME or the
// description text — @tzurot/no-raw-log-content backs the lint half of that
// boundary; the assertions below pin the runtime half.
const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return { ...actual, createLogger: () => mockLogger };
});

describe('AssetDescriptionStore', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockLogger.warn.mockClear();
    mockLogger.debug.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetAssetDescriptionStoreRegistration();
  });

  describe('getBySnowflake', () => {
    it('returns the row for a known snowflake, via a bounded findUnique', async () => {
      const { prisma } = makeTablePrismaStub();
      const store = new AssetDescriptionStore(prisma);
      await store.store(storeInput());

      const row = await store.getBySnowflake(SNOWFLAKE);

      expect(row).toEqual(
        expect.objectContaining({ snowflake: SNOWFLAKE, description: 'A green frog waving' })
      );
    });

    it('returns null for an unknown snowflake', async () => {
      const { prisma } = makeTablePrismaStub();
      const store = new AssetDescriptionStore(prisma);

      expect(await store.getBySnowflake(SNOWFLAKE)).toBeNull();
    });

    it('degrades a Prisma failure to null instead of throwing', async () => {
      const prisma = makeRejectingPrismaStub('findUnique', new Error('database hiccup'));
      const store = new AssetDescriptionStore(prisma);

      await expect(store.getBySnowflake(SNOWFLAKE)).resolves.toBeNull();
    });
  });

  describe('getManyBySnowflakes', () => {
    it('returns the rows for the known snowflakes via one bounded findMany', async () => {
      const { prisma } = makeTablePrismaStub();
      const store = new AssetDescriptionStore(prisma);
      await store.store(storeInput());
      const other = '123456789012345679';
      await store.store(storeInput({ snowflake: other, name: 'Another Asset' }));

      const rows = await store.getManyBySnowflakes([SNOWFLAKE, other]);

      expect(rows).toHaveLength(2);
      expect(rows.map(r => r.snowflake).sort()).toEqual([SNOWFLAKE, other].sort());
      expect(prisma.discordAssetDescription.findMany).toHaveBeenCalledWith({
        where: { snowflake: { in: [SNOWFLAKE, other] } },
        take: 2,
      });
    });

    it('returns [] for an empty id list without querying', async () => {
      const { prisma } = makeTablePrismaStub();
      const store = new AssetDescriptionStore(prisma);

      await expect(store.getManyBySnowflakes([])).resolves.toEqual([]);
      expect(prisma.discordAssetDescription.findMany).not.toHaveBeenCalled();
    });

    it('returns only the rows that exist when some ids are unknown', async () => {
      const { prisma } = makeTablePrismaStub();
      const store = new AssetDescriptionStore(prisma);
      await store.store(storeInput());

      const rows = await store.getManyBySnowflakes([SNOWFLAKE, '123456789012345679']);

      expect(rows).toHaveLength(1);
      expect(rows[0]?.snowflake).toBe(SNOWFLAKE);
    });

    it('degrades a Prisma failure to [] instead of throwing', async () => {
      const prisma = makeRejectingPrismaStub('findMany', new Error('database hiccup'));
      const store = new AssetDescriptionStore(prisma);

      await expect(store.getManyBySnowflakes([SNOWFLAKE])).resolves.toEqual([]);
      expect(mockLogger.warn).toHaveBeenCalledTimes(1);
      const fields = mockLogger.warn.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(fields.snowflakeCount).toBe(1);
      expect(Object.keys(fields)).not.toContain('name');
      expect(Object.keys(fields)).not.toContain('description');
    });
  });

  describe('assetKind', () => {
    it('classifies an emoji attachment as emoji', () => {
      expect(assetKind({ isEmoji: true })).toBe('emoji');
    });

    it('classifies a sticker attachment as sticker', () => {
      expect(assetKind({ isSticker: true })).toBe('sticker');
    });

    it('isEmoji wins when both flags are set — the classification stays deterministic', () => {
      expect(assetKind({ isSticker: true, isEmoji: true })).toBe('emoji');
    });

    it('returns undefined for a plain attachment', () => {
      expect(assetKind({})).toBeUndefined();
    });
  });

  describe('store — tier-aware', () => {
    /** Seed one row at `tier`, then write a second description at `nextTier`. */
    async function storeTwice(tier: number, nextTier: number) {
      const { prisma, rows } = makeTablePrismaStub();
      const store = new AssetDescriptionStore(prisma);
      await store.store(storeInput({ tier }));
      const seeded = { ...rows.get(SNOWFLAKE) };
      await store.store(
        storeInput({
          name: 'Renamed Sticker',
          description: 'A blue frog sleeping',
          model: 'next-model',
          tier: nextTier,
        })
      );
      return { prisma, seeded, row: rows.get(SNOWFLAKE) };
    }

    const replaced = (tier: number) => ({
      name: 'Renamed Sticker',
      description: 'A blue frog sleeping',
      model: 'next-model',
      tier,
    });

    it('mints the row with every field on the first write', async () => {
      const { prisma } = makeTablePrismaStub();
      const store = new AssetDescriptionStore(prisma);

      await store.store(storeInput());

      expect(prisma.discordAssetDescription.updateMany).not.toHaveBeenCalled();
      expect(prisma.discordAssetDescription.create).toHaveBeenCalledWith({
        data: {
          snowflake: SNOWFLAKE,
          kind: 'sticker',
          name: 'Cool Sticker',
          description: 'A green frog waving',
          model: 'paid-model',
          tier: 2,
        },
      });
    });

    it('a higher-tier write replaces all four mutable fields', async () => {
      const { prisma, row } = await storeTwice(1, 3);

      expect(row).toEqual(expect.objectContaining(replaced(3)));
      expect(prisma.discordAssetDescription.updateMany).toHaveBeenCalledWith({
        where: { snowflake: SNOWFLAKE, tier: { lte: 3 } },
        data: replaced(3),
      });
      expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    it('an equal-tier write refreshes the row', async () => {
      const { row } = await storeTwice(2, 2);

      expect(row).toEqual(expect.objectContaining(replaced(2)));
      expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    it('a lower-tier write leaves every field of the row as it was', async () => {
      const { seeded, row } = await storeTwice(3, 1);

      expect(row).toEqual(seeded);
      expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    it('a kept row logs at debug with identifiers only', async () => {
      await storeTwice(3, 1);

      expect(mockLogger.warn).not.toHaveBeenCalled();
      expect(mockLogger.debug).toHaveBeenCalledTimes(1);
      expect(mockLogger.debug.mock.calls[0]?.[0]).toEqual({
        snowflake: SNOWFLAKE,
        kind: 'sticker',
      });
    });

    it('a non-P2002 create failure warns and never reaches updateMany', async () => {
      const prisma = makeRejectingPrismaStub('create', new Error('database hiccup'));
      const store = new AssetDescriptionStore(prisma);

      await expect(store.store(storeInput())).resolves.toBeUndefined();

      expect(mockLogger.warn).toHaveBeenCalledTimes(1);
      expect(prisma.discordAssetDescription.updateMany).not.toHaveBeenCalled();
    });

    it('a failed replacement after P2002 warns with identifiers only and does not throw', async () => {
      const { prisma } = makeTablePrismaStub();
      const store = new AssetDescriptionStore(prisma);
      await store.store(storeInput());
      vi.mocked(prisma.discordAssetDescription.updateMany).mockRejectedValueOnce(
        new Error('database hiccup')
      );

      await expect(store.store(storeInput())).resolves.toBeUndefined();

      expect(mockLogger.warn).toHaveBeenCalledTimes(1);
      const fields = mockLogger.warn.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(Object.keys(fields).sort()).toEqual(['err', 'kind', 'snowflake']);
    });
  });

  describe('failure-tolerance logging', () => {
    it('a failed read WARNs with the snowflake and no name/description fields', async () => {
      const prisma = makeRejectingPrismaStub('findUnique', new Error('database hiccup'));
      const store = new AssetDescriptionStore(prisma);

      await store.getBySnowflake(SNOWFLAKE);

      expect(mockLogger.warn).toHaveBeenCalledTimes(1);
      const fields = mockLogger.warn.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(fields.snowflake).toBe(SNOWFLAKE);
      expect(Object.keys(fields)).not.toContain('name');
      expect(Object.keys(fields)).not.toContain('description');
    });

    it('a failed (non-P2002) write WARNs with snowflake and kind, no name/description fields', async () => {
      const prisma = makeRejectingPrismaStub('create', new Error('database hiccup'));
      const store = new AssetDescriptionStore(prisma);

      await store.store(storeInput());

      expect(mockLogger.warn).toHaveBeenCalledTimes(1);
      const fields = mockLogger.warn.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(fields.snowflake).toBe(SNOWFLAKE);
      expect(fields.kind).toBe('sticker');
      expect(Object.keys(fields)).not.toContain('name');
      expect(Object.keys(fields)).not.toContain('description');
    });
  });
});

describe('asset-description-store registry', () => {
  afterEach(() => {
    resetAssetDescriptionStoreRegistration();
  });

  it('returns undefined while dormant', () => {
    expect(getAssetDescriptionStore()).toBeUndefined();
  });

  it('returns the registered store and clears on reset', () => {
    const { prisma } = makeTablePrismaStub();
    const store = new AssetDescriptionStore(prisma);

    registerAssetDescriptionStore(store);
    expect(getAssetDescriptionStore()).toBe(store);

    resetAssetDescriptionStoreRegistration();
    expect(getAssetDescriptionStore()).toBeUndefined();
  });
});
