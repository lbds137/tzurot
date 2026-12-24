/**
 * Denylist Route Tests
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';
import {
  handleAddDenylistEntry,
  handleGetDenylistCache,
  handleListDenylistEntries,
  handleRemoveDenylistEntry,
} from './denylist.js';
import { stubRouteResolvers } from '../../test/shared-route-test-utils.js';
import {
  DENYLIST_LIST_MAX_ENTRIES,
  ListDenylistResponseSchema,
} from '@tzurot/common-types/schemas/api/denylist';
import type { RouteDeps } from '../routeDeps.js';

// Mock AuthMiddleware
vi.mock('../../services/AuthMiddleware.js', () => ({
  extractOwnerId: () => '999999999999999999',
}));

// Mock isBotOwner
vi.mock('@tzurot/common-types/utils/ownerMiddleware', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/ownerMiddleware')>(
    '@tzurot/common-types/utils/ownerMiddleware'
  );
  return {
    ...actual,
    isBotOwner: (id: string) => id === '999999999999999999',
  };
});

const createMockPrisma = () => ({
  denylistedEntity: {
    findMany: vi.fn().mockResolvedValue([]),
    findUnique: vi.fn().mockResolvedValue(null),
    upsert: vi.fn().mockResolvedValue({
      id: 'test-uuid',
      type: 'USER',
      discordId: '123456789012345678',
      scope: 'BOT',
      scopeId: '*',
      mode: 'BLOCK',
      reason: null,
      addedBy: '999999999999999999',
      addedAt: new Date(),
    }),
    delete: vi.fn().mockResolvedValue({}),
  },
});

const createMockDenylistInvalidation = () => ({
  publishAdd: vi.fn().mockResolvedValue(undefined),
  publishRemove: vi.fn().mockResolvedValue(undefined),
  publishReloadAll: vi.fn().mockResolvedValue(undefined),
  subscribe: vi.fn().mockResolvedValue(undefined),
  unsubscribe: vi.fn().mockResolvedValue(undefined),
});

/**
 * Register the four denylist handlers on the paths
 * `routes/_generated/mounts.ts` mounts them at. Auth composition
 * (`requireUserAuth` + `requireOwnerAuth` on the three admin routes, none on
 * the service-only `/cache` hydration endpoint) is owned by the generated
 * mounts and pinned by `mounts.component.test.ts` plus the conformance
 * fixtures, so these suites exercise the handlers themselves.
 */
function mountDenylistRoutes(app: Express, deps: RouteDeps): void {
  app.get('/api/admin/denylist', handleListDenylistEntries(deps));
  app.get('/api/internal/denylist/cache', handleGetDenylistCache(deps));
  app.post('/api/admin/denylist', handleAddDenylistEntry(deps));
  app.delete(
    '/api/admin/denylist/:type/:discordId/:scope/:scopeId',
    handleRemoveDenylistEntry(deps)
  );
}

describe('Denylist Admin Routes', () => {
  let app: Express;
  let mockPrisma: ReturnType<typeof createMockPrisma>;
  let mockInvalidation: ReturnType<typeof createMockDenylistInvalidation>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma = createMockPrisma();
    mockInvalidation = createMockDenylistInvalidation();

    app = express();
    app.use(express.json());
    mountDenylistRoutes(app, {
      ...stubRouteResolvers(),
      prisma: mockPrisma as never,
      denylistInvalidation: mockInvalidation as never,
    });
  });

  describe('GET /api/admin/denylist', () => {
    it('should list all entries', async () => {
      const response = await request(app).get('/api/admin/denylist');

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(response.body.entries).toEqual([]);
      expect(mockPrisma.denylistedEntity.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: {} })
      );
    });

    it('should filter by type', async () => {
      await request(app).get('/api/admin/denylist?type=USER');

      expect(mockPrisma.denylistedEntity.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { type: 'USER' } })
      );
    });

    it('should reject invalid type filter', async () => {
      const response = await request(app).get('/api/admin/denylist?type=INVALID');

      expect(response.status).toBe(400);
      expect(response.body.message).toContain('type');
      expect(mockPrisma.denylistedEntity.findMany).not.toHaveBeenCalled();
    });

    it('rejects an empty ?type= (manifest schema treats absence, not blank, as no filter)', async () => {
      const response = await request(app).get('/api/admin/denylist?type=');

      expect(response.status).toBe(400);
      expect(mockPrisma.denylistedEntity.findMany).not.toHaveBeenCalled();
    });

    it('fetches CAP + 1 rows and reports truncated: true with exactly CAP entries when the list overflows the cap', async () => {
      const overCap = Array.from({ length: DENYLIST_LIST_MAX_ENTRIES + 1 }, (_, i) => ({
        id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
        type: 'USER',
        discordId: `${100000000000000000n + BigInt(i)}`,
        scope: 'BOT',
        scopeId: '*',
        mode: 'BLOCK',
        reason: null,
        addedBy: '999999999999999999',
        addedAt: new Date('2026-01-15T00:00:00.000Z'),
      }));
      mockPrisma.denylistedEntity.findMany.mockResolvedValue(overCap);

      const response = await request(app).get('/api/admin/denylist');

      expect(response.status).toBe(200);
      expect(mockPrisma.denylistedEntity.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ take: DENYLIST_LIST_MAX_ENTRIES + 1 })
      );
      expect(response.body.truncated).toBe(true);
      expect(response.body.entries).toHaveLength(DENYLIST_LIST_MAX_ENTRIES);
      expect(response.body.count).toBe(DENYLIST_LIST_MAX_ENTRIES);
      expect(ListDenylistResponseSchema.safeParse(response.body).success).toBe(true);
    });

    it('reports truncated: false and returns all CAP entries when the list sits exactly at the cap', async () => {
      const atCap = Array.from({ length: DENYLIST_LIST_MAX_ENTRIES }, (_, i) => ({
        id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
        type: 'USER',
        discordId: `${100000000000000000n + BigInt(i)}`,
        scope: 'BOT',
        scopeId: '*',
        mode: 'BLOCK',
        reason: null,
        addedBy: '999999999999999999',
        addedAt: new Date('2026-01-15T00:00:00.000Z'),
      }));
      mockPrisma.denylistedEntity.findMany.mockResolvedValue(atCap);

      const response = await request(app).get('/api/admin/denylist');

      expect(response.status).toBe(200);
      expect(response.body.truncated).toBe(false);
      expect(response.body.entries).toHaveLength(DENYLIST_LIST_MAX_ENTRIES);
      expect(response.body.count).toBe(DENYLIST_LIST_MAX_ENTRIES);
      expect(ListDenylistResponseSchema.safeParse(response.body).success).toBe(true);
    });

    it('returns 500 when a stored row carries an out-of-enum type (schema.parse throws at the source)', async () => {
      mockPrisma.denylistedEntity.findMany.mockResolvedValue([
        {
          id: '00000000-0000-4000-8000-000000000001',
          type: 'BOGUS',
          discordId: '123456789012345678',
          scope: 'BOT',
          scopeId: '*',
          mode: 'BLOCK',
          reason: null,
          addedBy: '999999999999999999',
          addedAt: new Date('2026-01-15T00:00:00.000Z'),
        },
      ]);

      const response = await request(app).get('/api/admin/denylist');

      expect(response.status).toBe(500);
    });
  });

  describe('GET /api/internal/denylist/cache', () => {
    it('should return all entries for hydration', async () => {
      const response = await request(app).get('/api/internal/denylist/cache');

      expect(response.status).toBe(200);
      expect(response.body.entries).toEqual([]);
      expect(mockPrisma.denylistedEntity.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ orderBy: { id: 'asc' }, take: expect.any(Number) })
      );
    });

    describe('paging through the full denylist', () => {
      type CacheRow = { id: string; type: string; discordId: string };
      type FindManyArgs = {
        where?: { id?: { gt?: string } };
        orderBy: { id: 'asc' };
        take: number;
      };

      /** Makes rows with ids in deliberately shuffled order (the fake must sort them) */
      function makeRows(count: number): CacheRow[] {
        const rows = Array.from({ length: count }, (_, i) => ({
          id: `row-${String(i).padStart(5, '0')}`,
          type: 'USER',
          discordId: String(100_000 + i),
        }));
        return rows.reverse();
      }

      /** In-memory findMany that really applies where.id.gt, orderBy id asc and take */
      function serveFrom(getRows: () => CacheRow[]) {
        return (args: FindManyArgs): Promise<CacheRow[]> => {
          const gt = args.where?.id?.gt;
          const matching = getRows()
            .filter(row => gt === undefined || row.id > gt)
            .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
          return Promise.resolve(matching.slice(0, args.take));
        };
      }

      /** Learns the page size from the first query's `take`, so no test copies the number */
      async function learnPageSize(): Promise<number> {
        mockPrisma.denylistedEntity.findMany.mockResolvedValue([]);
        await request(app).get('/api/internal/denylist/cache');
        const take = (mockPrisma.denylistedEntity.findMany.mock.calls[0]?.[0] as FindManyArgs).take;
        mockPrisma.denylistedEntity.findMany.mockReset();
        return take;
      }

      it('returns every row, each once, when there are more rows than one page', async () => {
        const pageSize = await learnPageSize();
        const rows = makeRows(pageSize + 3);
        mockPrisma.denylistedEntity.findMany.mockImplementation(serveFrom(() => rows));

        const response = await request(app).get('/api/internal/denylist/cache');

        expect(response.status).toBe(200);
        const ids = (response.body.entries as CacheRow[]).map(row => row.id);
        expect(ids).toHaveLength(pageSize + 3);
        expect(new Set(ids).size).toBe(pageSize + 3);
        expect([...ids].sort()).toEqual(rows.map(row => row.id).sort());
      });

      it('ends the loop on the empty page after exactly one full page', async () => {
        const pageSize = await learnPageSize();
        const rows = makeRows(pageSize);
        mockPrisma.denylistedEntity.findMany.mockImplementation(serveFrom(() => rows));

        const response = await request(app).get('/api/internal/denylist/cache');

        expect(response.body.entries).toHaveLength(pageSize);
        expect(mockPrisma.denylistedEntity.findMany).toHaveBeenCalledTimes(2);
        const secondCall = mockPrisma.denylistedEntity.findMany.mock.calls[1]?.[0] as FindManyArgs;
        // The rows are exactly one page, so the last id of page one is the largest id
        const sortedIds = rows.map(row => row.id).sort();
        expect(secondCall.where).toEqual({ id: { gt: sortedIds.at(-1) } });
      });

      it('keeps the rows after a row removed between two pages', async () => {
        const pageSize = await learnPageSize();
        let rows = makeRows(pageSize + 3);
        const serve = serveFrom(() => rows);
        // After page one is served, delete the row that ended it before page two runs
        mockPrisma.denylistedEntity.findMany
          .mockImplementationOnce(async (args: FindManyArgs) => {
            const page = await serve(args);
            const lastId = page.at(-1)?.id;
            rows = rows.filter(row => row.id !== lastId);
            return page;
          })
          .mockImplementation(serve);

        const response = await request(app).get('/api/internal/denylist/cache');

        const ids = (response.body.entries as CacheRow[]).map(row => row.id);
        expect(new Set(ids).size).toBe(ids.length);
        // The removed row was already delivered on page one, so every original row still arrives once
        const originalIds = makeRows(pageSize + 3).map(row => row.id);
        expect(rows).toHaveLength(pageSize + 2);
        expect([...ids].sort()).toEqual(originalIds.sort());
      });

      it('sends orderBy id asc on every query', async () => {
        const pageSize = await learnPageSize();
        const rows = makeRows(pageSize + 3);
        mockPrisma.denylistedEntity.findMany.mockImplementation(serveFrom(() => rows));

        await request(app).get('/api/internal/denylist/cache');

        const calls = mockPrisma.denylistedEntity.findMany.mock.calls;
        expect(calls.length).toBeGreaterThan(1);
        for (const [args] of calls) {
          expect((args as FindManyArgs).orderBy).toEqual({ id: 'asc' });
        }
      });
    });
  });

  describe('POST /api/admin/denylist', () => {
    it('should add a USER + BOT entry', async () => {
      const response = await request(app).post('/api/admin/denylist').send({
        type: 'USER',
        discordId: '123456789012345678',
      });

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(response.body.entry).toBeDefined();
      expect(mockPrisma.denylistedEntity.upsert).toHaveBeenCalled();
      expect(mockInvalidation.publishAdd).toHaveBeenCalled();
    });

    it('should add a USER + CHANNEL entry', async () => {
      mockPrisma.denylistedEntity.upsert.mockResolvedValue({
        id: 'test-uuid',
        type: 'USER',
        discordId: '123456789012345678',
        scope: 'CHANNEL',
        scopeId: '987654321',
        mode: 'BLOCK',
        reason: null,
        addedBy: '999999999999999999',
        addedAt: new Date(),
      });

      const response = await request(app).post('/api/admin/denylist').send({
        type: 'USER',
        discordId: '123456789012345678',
        scope: 'CHANNEL',
        scopeId: '987654321',
      });

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
    });

    it('should add a GUILD + BOT entry', async () => {
      mockPrisma.denylistedEntity.upsert.mockResolvedValue({
        id: 'test-uuid',
        type: 'GUILD',
        discordId: '123456789012345678',
        scope: 'BOT',
        scopeId: '*',
        mode: 'BLOCK',
        reason: null,
        addedBy: '999999999999999999',
        addedAt: new Date(),
      });

      const response = await request(app).post('/api/admin/denylist').send({
        type: 'GUILD',
        discordId: '123456789012345678',
      });

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
    });

    it('should pass mode through to upsert and publish', async () => {
      mockPrisma.denylistedEntity.upsert.mockResolvedValue({
        id: 'test-uuid',
        type: 'USER',
        discordId: '123456789012345678',
        scope: 'BOT',
        scopeId: '*',
        mode: 'MUTE',
        reason: null,
        addedBy: '999999999999999999',
        addedAt: new Date(),
      });

      const response = await request(app).post('/api/admin/denylist').send({
        type: 'USER',
        discordId: '123456789012345678',
        mode: 'MUTE',
      });

      expect(response.status).toBe(200);
      expect(mockPrisma.denylistedEntity.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({ mode: 'MUTE' }),
          update: expect.objectContaining({ mode: 'MUTE' }),
        })
      );
      expect(mockInvalidation.publishAdd).toHaveBeenCalledWith(
        expect.objectContaining({ mode: 'MUTE' })
      );
    });

    it('should default mode to BLOCK', async () => {
      const response = await request(app).post('/api/admin/denylist').send({
        type: 'USER',
        discordId: '123456789012345678',
      });

      expect(response.status).toBe(200);
      expect(mockPrisma.denylistedEntity.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({ mode: 'BLOCK' }),
        })
      );
    });

    it('should reject denying the bot owner', async () => {
      const response = await request(app).post('/api/admin/denylist').send({
        type: 'USER',
        discordId: '999999999999999999',
      });

      expect(response.status).toBe(400);
      expect(response.body.message).toContain('bot owner');
      expect(mockPrisma.denylistedEntity.upsert).not.toHaveBeenCalled();
    });

    it('should reject GUILD with CHANNEL scope', async () => {
      const response = await request(app).post('/api/admin/denylist').send({
        type: 'GUILD',
        discordId: '123456789012345678',
        scope: 'CHANNEL',
        scopeId: '987654321',
      });

      expect(response.status).toBe(400);
      expect(response.body.message).toContain('GUILD type only supports BOT scope');
    });

    it('should reject GUILD with PERSONALITY scope', async () => {
      const response = await request(app).post('/api/admin/denylist').send({
        type: 'GUILD',
        discordId: '123456789012345678',
        scope: 'PERSONALITY',
        scopeId: 'some-id',
      });

      expect(response.status).toBe(400);
      expect(response.body.message).toContain('GUILD type only supports BOT scope');
    });

    it('should reject BOT scope with non-wildcard scopeId', async () => {
      const response = await request(app).post('/api/admin/denylist').send({
        type: 'USER',
        discordId: '123456789012345678',
        scope: 'BOT',
        scopeId: 'not-wildcard',
      });

      expect(response.status).toBe(400);
      expect(response.body.message).toContain('scopeId to be "*"');
    });

    it('should reject CHANNEL scope with wildcard scopeId', async () => {
      const response = await request(app).post('/api/admin/denylist').send({
        type: 'USER',
        discordId: '123456789012345678',
        scope: 'CHANNEL',
        scopeId: '*',
      });

      expect(response.status).toBe(400);
      expect(response.body.message).toContain('requires a specific scopeId');
    });

    it('should reject invalid input', async () => {
      const response = await request(app).post('/api/admin/denylist').send({
        type: 'INVALID',
        discordId: '',
      });

      expect(response.status).toBe(400);
    });
  });

  describe('DELETE /api/admin/denylist/:type/:discordId/:scope/:scopeId', () => {
    it('should remove an existing entry', async () => {
      mockPrisma.denylistedEntity.findUnique.mockResolvedValue({
        id: 'test-uuid',
        type: 'USER',
        discordId: '123456789012345678',
        scope: 'BOT',
        scopeId: '*',
        mode: 'BLOCK',
      });

      const response = await request(app).delete(
        '/api/admin/denylist/USER/123456789012345678/BOT/*'
      );

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(response.body.removed).toBe(true);
      expect(mockPrisma.denylistedEntity.delete).toHaveBeenCalledWith({
        where: { id: 'test-uuid' },
      });
      expect(mockInvalidation.publishRemove).toHaveBeenCalled();
    });

    it('should return 404 for non-existent entry', async () => {
      mockPrisma.denylistedEntity.findUnique.mockResolvedValue(null);

      const response = await request(app).delete(
        '/api/admin/denylist/USER/123456789012345678/BOT/*'
      );

      expect(response.status).toBe(404);
      expect(mockPrisma.denylistedEntity.delete).not.toHaveBeenCalled();
    });

    it('should reject invalid type param', async () => {
      const response = await request(app).delete(
        '/api/admin/denylist/INVALID/123456789012345678/BOT/*'
      );

      expect(response.status).toBe(400);
      expect(response.body.message).toContain('Invalid type');
      expect(mockPrisma.denylistedEntity.findUnique).not.toHaveBeenCalled();
    });

    it('should reject invalid scope param', async () => {
      const response = await request(app).delete(
        '/api/admin/denylist/USER/123456789012345678/INVALID/*'
      );

      expect(response.status).toBe(400);
      expect(response.body.message).toContain('Invalid scope');
      expect(mockPrisma.denylistedEntity.findUnique).not.toHaveBeenCalled();
    });
  });
});
