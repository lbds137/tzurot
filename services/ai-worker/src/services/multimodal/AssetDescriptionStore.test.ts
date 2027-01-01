/**
 * Tests for AssetDescriptionStore — the tier-3 durable home for sticker/emoji
 * vision descriptions (`discord_asset_descriptions`).
 *
 * The load-bearing properties pinned here:
 * - write-once: `storeIfAbsent` is create-only; a P2002 is a benign no-op and
 *   an existing row is never rewritten (the schema doc's contract);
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
 * `upsert` writes through (so a hypothetical create→upsert mutation is caught
 * by the row's CONTENT, not by a missing-method TypeError), `findUnique`
 * reads.
 */
function makeTablePrismaStub() {
  const rows = new Map<string, { description: string; kind: string }>();
  const prisma = {
    discordAssetDescription: {
      findUnique: vi.fn(({ where }: { where: { snowflake: string } }) =>
        rows.has(where.snowflake)
          ? Promise.resolve({
              snowflake: where.snowflake,
              kind: rows.get(where.snowflake)?.kind,
              name: 'fixture-name',
              description: rows.get(where.snowflake)?.description,
              model: 'fixture-model',
              tier: 2,
              createdAt: new Date(),
            })
          : Promise.resolve(null)
      ),
      create: vi.fn(
        ({ data }: { data: { snowflake: string; description: string; kind: string } }) => {
          if (rows.has(data.snowflake)) {
            return Promise.reject(
              new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
                code: 'P2002',
                clientVersion: 'test',
              })
            );
          }
          rows.set(data.snowflake, { description: data.description, kind: data.kind });
          return Promise.resolve(data);
        }
      ),
      upsert: vi.fn(
        ({ where, update }: { where: { snowflake: string }; update: { description: string } }) => {
          const existing = rows.get(where.snowflake);
          rows.set(where.snowflake, {
            kind: existing?.kind ?? 'sticker',
            description: update.description,
          });
          return Promise.resolve({});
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
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetAssetDescriptionStoreRegistration();
  });

  describe('getBySnowflake', () => {
    it('returns the row for a known snowflake, via a bounded findUnique', async () => {
      const { prisma } = makeTablePrismaStub();
      const store = new AssetDescriptionStore(prisma);
      await store.storeIfAbsent(storeInput());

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

  describe('storeIfAbsent — write-once', () => {
    it('mints the row with every field on the first write', async () => {
      const { prisma } = makeTablePrismaStub();
      const store = new AssetDescriptionStore(prisma);

      await store.storeIfAbsent(storeInput());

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

    it('a second store with a different description is a benign no-op — the row keeps the first description', async () => {
      const { prisma, rows } = makeTablePrismaStub();
      const store = new AssetDescriptionStore(prisma);

      await store.storeIfAbsent(storeInput({ description: 'First description' }));
      await store.storeIfAbsent(storeInput({ description: 'Second, newer description' }));

      expect(rows.get(SNOWFLAKE)?.description).toBe('First description');
      const row = await store.getBySnowflake(SNOWFLAKE);
      expect(row?.description).toBe('First description');
    });

    it('a non-P2002 Prisma failure skips the write without throwing', async () => {
      const prisma = makeRejectingPrismaStub('create', new Error('database hiccup'));
      const store = new AssetDescriptionStore(prisma);

      await expect(store.storeIfAbsent(storeInput())).resolves.toBeUndefined();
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

      await store.storeIfAbsent(storeInput());

      expect(mockLogger.warn).toHaveBeenCalledTimes(1);
      const fields = mockLogger.warn.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(fields.snowflake).toBe(SNOWFLAKE);
      expect(fields.kind).toBe('sticker');
      expect(Object.keys(fields)).not.toContain('name');
      expect(Object.keys(fields)).not.toContain('description');
    });

    it('a P2002 on write stays a DEBUG no-op, not a WARN', async () => {
      const { prisma } = makeTablePrismaStub();
      const store = new AssetDescriptionStore(prisma);
      await store.storeIfAbsent(storeInput());
      mockLogger.warn.mockClear();
      mockLogger.debug.mockClear();

      await store.storeIfAbsent(storeInput({ description: 'Second, newer description' }));

      expect(mockLogger.warn).not.toHaveBeenCalled();
      expect(mockLogger.debug).toHaveBeenCalledTimes(1);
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
