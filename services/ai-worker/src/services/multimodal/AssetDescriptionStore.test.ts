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

/** A prisma stub whose every operation rejects — the DB-hiccup fixture. */
function makeRejectingPrismaStub(method: 'findUnique' | 'create', error: unknown) {
  const prisma = {
    discordAssetDescription: {
      findUnique: vi.fn().mockRejectedValue(error),
      create: vi.fn().mockRejectedValue(error),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
  };
  // Keep only the named method rejecting; the other resolves harmlessly.
  if (method === 'findUnique') {
    prisma.discordAssetDescription.create.mockResolvedValue({});
  } else {
    prisma.discordAssetDescription.findUnique.mockResolvedValue(null);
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
    mockLogger.warn.mockClear();
    mockLogger.debug.mockClear();
  });

  afterEach(() => {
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
