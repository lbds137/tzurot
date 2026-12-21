/**
 * Tests for /user/fact/* memory-fact correction handlers.
 *
 * Unit-tier: prisma + embedding are mocked, so these cover the branch logic
 * (ownership 404s, the identical-statement guard, the embedding-required 503,
 * the lock idempotency short-circuit). The real SQL — the corrected-fact
 * INSERT/supersede transaction — is exercised against PGLite in
 * memoryFacts.component.test.ts.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Response } from 'express';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { ProvisionedRequest } from '../../types.js';
import type { RouteDeps } from '../routeDeps.js';

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  };
});

vi.mock('./memoryHelpers.js', () => ({ getOwnedPersonaIds: vi.fn() }));
vi.mock('../../utils/resolveProvisionedUserId.js', () => ({ resolveProvisionedUserId: vi.fn() }));
vi.mock('../../services/EmbeddingService.js', () => ({
  isEmbeddingServiceAvailable: vi.fn(),
  generateEmbedding: vi.fn(),
  formatAsVector: (embedding: number[]) => `[${embedding.join(',')}]`,
}));

import {
  handleListFacts,
  handleGetFact,
  handleCorrectFact,
  handleForgetFact,
  handleSetFactLock,
} from './memoryFacts.js';
import { getOwnedPersonaIds } from './memoryHelpers.js';
import { resolveProvisionedUserId } from '../../utils/resolveProvisionedUserId.js';
import { isEmbeddingServiceAvailable, generateEmbedding } from '../../services/EmbeddingService.js';
import { stubRouteResolvers } from '../../test/shared-route-test-utils.js';

const USER = '00000000-0000-0000-0000-000000000001';
const PERSONA = '00000000-0000-0000-0000-000000000002';
const PERSONALITY = '00000000-0000-0000-0000-000000000003';
const FACT_ID = '00000000-0000-0000-0000-000000000004';

const mockPrisma = {
  memoryFact: {
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    findMany: vi.fn(),
    count: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  $executeRaw: vi.fn(),
  $transaction: vi.fn(),
};

const mockResolve = vi.mocked(resolveProvisionedUserId);
const mockPersona = vi.mocked(getOwnedPersonaIds);
const mockEmbedAvailable = vi.mocked(isEmbeddingServiceAvailable);
const mockGenerateEmbedding = vi.mocked(generateEmbedding);

function deps(): RouteDeps {
  return { prisma: mockPrisma as unknown as PrismaClient, ...stubRouteResolvers() };
}

function reqRes(
  params: Record<string, string> = {},
  body: Record<string, unknown> = {},
  query: Record<string, unknown> = {}
) {
  const req = {
    userId: 'discord-1',
    provisionedUserId: USER,
    params,
    body,
    query,
  } as unknown as ProvisionedRequest;
  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  } as unknown as Response;
  return { req, res };
}

const activeFact = {
  id: FACT_ID,
  personalityId: PERSONALITY,
  personaId: PERSONA,
  statement: 'The user lives in Seattle',
  entityTags: ['user'],
  salience: 0.7,
  tier: 'observed',
  isLocked: false,
  isFiction: false,
  validFrom: new Date('2026-01-01'),
  supersededAt: null,
  supersededById: null,
  forgotten: false,
  sourceMemoryIds: ['mem-1'],
  createdAt: new Date('2026-01-01'),
};

describe('memoryFacts handlers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockResolve.mockReturnValue(USER);
    mockPersona.mockResolvedValue([PERSONA]);
    mockPrisma.memoryFact.findFirst.mockResolvedValue(activeFact);
    mockPrisma.memoryFact.findUnique.mockResolvedValue({
      ...activeFact,
      tier: 'corrected',
    });
    mockPrisma.memoryFact.findMany.mockResolvedValue([activeFact]);
    mockPrisma.memoryFact.count.mockResolvedValue(1);
    mockPrisma.memoryFact.update.mockResolvedValue({ ...activeFact, isLocked: true });
    mockPrisma.memoryFact.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.$executeRaw.mockResolvedValue(1);
    mockPrisma.$transaction.mockImplementation(async (ops: Promise<unknown>[]) => Promise.all(ops));
    mockEmbedAvailable.mockReturnValue(true);
    mockGenerateEmbedding.mockResolvedValue([0.1, 0.2, 0.3]);
  });

  describe('handleListFacts', () => {
    it('requires personalityId', async () => {
      const { req, res } = reqRes({}, {}, {});
      await handleListFacts(deps())(req, res, () => undefined);
      expect(res.status).toHaveBeenCalledWith(400);
    });

    it('returns an empty list when the user has no persona (no 404)', async () => {
      mockPersona.mockResolvedValue([]);
      const { req, res } = reqRes({}, {}, { personalityId: PERSONALITY });
      await handleListFacts(deps())(req, res, () => undefined);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ facts: [], total: 0 }));
    });

    it('scopes the query to active facts for the persona + personality', async () => {
      const { req, res } = reqRes({}, {}, { personalityId: PERSONALITY });
      await handleListFacts(deps())(req, res, () => undefined);
      expect(mockPrisma.memoryFact.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            personalityId: PERSONALITY,
            personaId: { in: [PERSONA] },
            supersededAt: null,
            forgotten: false,
            visibility: 'normal',
          },
        })
      );
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ total: 1, hasMore: false }));
    });

    it('lists facts across every owned persona', async () => {
      mockPersona.mockResolvedValue([PERSONA, '00000000-0000-0000-0000-000000000009']);
      const { req, res } = reqRes({}, {}, { personalityId: PERSONALITY });
      await handleListFacts(deps())(req, res, () => undefined);
      expect(mockPrisma.memoryFact.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            personaId: { in: [PERSONA, '00000000-0000-0000-0000-000000000009'] },
          }),
        })
      );
    });

    const TAGLESS_WHERE = {
      personalityId: PERSONALITY,
      personaId: { in: [PERSONA] },
      supersededAt: null,
      forgotten: false,
      visibility: 'normal',
    };

    it('adds an entityTags filter when tag is present', async () => {
      const { req, res } = reqRes(
        {},
        {},
        { personalityId: PERSONALITY, tag: 'commitment:promise' }
      );
      await handleListFacts(deps())(req, res, () => undefined);

      const expectedWhere = { ...TAGLESS_WHERE, entityTags: { has: 'commitment:promise' } };
      expect(mockPrisma.memoryFact.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expectedWhere })
      );
      expect(mockPrisma.memoryFact.count).toHaveBeenCalledWith({ where: expectedWhere });
    });

    it('adds no entityTags key when tag is absent', async () => {
      const { req, res } = reqRes({}, {}, { personalityId: PERSONALITY });
      await handleListFacts(deps())(req, res, () => undefined);

      expect(mockPrisma.memoryFact.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: TAGLESS_WHERE })
      );
      expect(mockPrisma.memoryFact.count).toHaveBeenCalledWith({ where: TAGLESS_WHERE });
    });

    it('treats an empty tag as absent', async () => {
      const { req, res } = reqRes({}, {}, { personalityId: PERSONALITY, tag: '' });
      await handleListFacts(deps())(req, res, () => undefined);

      expect(mockPrisma.memoryFact.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: TAGLESS_WHERE })
      );
      expect(mockPrisma.memoryFact.count).toHaveBeenCalledWith({ where: TAGLESS_WHERE });
    });

    it('treats a whitespace-only tag as absent', async () => {
      const { req, res } = reqRes({}, {}, { personalityId: PERSONALITY, tag: '   ' });
      await handleListFacts(deps())(req, res, () => undefined);

      expect(mockPrisma.memoryFact.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: TAGLESS_WHERE })
      );
      expect(mockPrisma.memoryFact.count).toHaveBeenCalledWith({ where: TAGLESS_WHERE });
    });

    it('trims a tag with surrounding whitespace before filtering', async () => {
      const { req, res } = reqRes(
        {},
        {},
        { personalityId: PERSONALITY, tag: '  commitment:promise ' }
      );
      await handleListFacts(deps())(req, res, () => undefined);

      const expectedWhere = { ...TAGLESS_WHERE, entityTags: { has: 'commitment:promise' } };
      expect(mockPrisma.memoryFact.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expectedWhere })
      );
      expect(mockPrisma.memoryFact.count).toHaveBeenCalledWith({ where: expectedWhere });
    });

    it('rejects a tag longer than the autocomplete-choice max length', async () => {
      const longTag = 'a'.repeat(101);
      const { req, res } = reqRes({}, {}, { personalityId: PERSONALITY, tag: longTag });
      await handleListFacts(deps())(req, res, () => undefined);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(mockPrisma.memoryFact.findMany).not.toHaveBeenCalled();
      expect(mockPrisma.memoryFact.count).not.toHaveBeenCalled();
    });

    it('adds a statement filter when query is present', async () => {
      const { req, res } = reqRes({}, {}, { personalityId: PERSONALITY, query: 'monster' });
      await handleListFacts(deps())(req, res, () => undefined);

      const expectedWhere = {
        ...TAGLESS_WHERE,
        statement: { contains: 'monster', mode: 'insensitive' },
      };
      expect(mockPrisma.memoryFact.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expectedWhere })
      );
      expect(mockPrisma.memoryFact.count).toHaveBeenCalledWith({ where: expectedWhere });
    });

    it('combines query and tag filters when both are present', async () => {
      const { req, res } = reqRes(
        {},
        {},
        { personalityId: PERSONALITY, tag: 'commitment:promise', query: 'monster' }
      );
      await handleListFacts(deps())(req, res, () => undefined);

      const expectedWhere = {
        ...TAGLESS_WHERE,
        entityTags: { has: 'commitment:promise' },
        statement: { contains: 'monster', mode: 'insensitive' },
      };
      expect(mockPrisma.memoryFact.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expectedWhere })
      );
      expect(mockPrisma.memoryFact.count).toHaveBeenCalledWith({ where: expectedWhere });
    });

    it('adds no statement key when query is absent', async () => {
      const { req, res } = reqRes({}, {}, { personalityId: PERSONALITY });
      await handleListFacts(deps())(req, res, () => undefined);

      expect(mockPrisma.memoryFact.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: TAGLESS_WHERE })
      );
      expect(mockPrisma.memoryFact.count).toHaveBeenCalledWith({ where: TAGLESS_WHERE });
    });

    it('treats an empty query as absent', async () => {
      const { req, res } = reqRes({}, {}, { personalityId: PERSONALITY, query: '' });
      await handleListFacts(deps())(req, res, () => undefined);

      expect(mockPrisma.memoryFact.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: TAGLESS_WHERE })
      );
      expect(mockPrisma.memoryFact.count).toHaveBeenCalledWith({ where: TAGLESS_WHERE });
    });

    it('treats a whitespace-only query as absent', async () => {
      const { req, res } = reqRes({}, {}, { personalityId: PERSONALITY, query: '   ' });
      await handleListFacts(deps())(req, res, () => undefined);

      expect(mockPrisma.memoryFact.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: TAGLESS_WHERE })
      );
      expect(mockPrisma.memoryFact.count).toHaveBeenCalledWith({ where: TAGLESS_WHERE });
    });

    it('trims a query with surrounding whitespace before filtering', async () => {
      const { req, res } = reqRes({}, {}, { personalityId: PERSONALITY, query: '  monster  ' });
      await handleListFacts(deps())(req, res, () => undefined);

      const expectedWhere = {
        ...TAGLESS_WHERE,
        statement: { contains: 'monster', mode: 'insensitive' },
      };
      expect(mockPrisma.memoryFact.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expectedWhere })
      );
      expect(mockPrisma.memoryFact.count).toHaveBeenCalledWith({ where: expectedWhere });
    });

    it('escapes LIKE wildcards in query so %, _, and \\ match literally', async () => {
      const { req, res } = reqRes({}, {}, { personalityId: PERSONALITY, query: '100%_done\\here' });
      await handleListFacts(deps())(req, res, () => undefined);

      const expectedWhere = {
        ...TAGLESS_WHERE,
        statement: { contains: '100\\%\\_done\\\\here', mode: 'insensitive' },
      };
      expect(mockPrisma.memoryFact.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expectedWhere })
      );
      expect(mockPrisma.memoryFact.count).toHaveBeenCalledWith({ where: expectedWhere });
    });

    it('rejects a query longer than max length', async () => {
      const longQuery = 'a'.repeat(101);
      const { req, res } = reqRes({}, {}, { personalityId: PERSONALITY, query: longQuery });
      await handleListFacts(deps())(req, res, () => undefined);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(mockPrisma.memoryFact.findMany).not.toHaveBeenCalled();
      expect(mockPrisma.memoryFact.count).not.toHaveBeenCalled();
    });

    it('accepts a tag at exactly the autocomplete-choice max length', async () => {
      const maxTag = 'a'.repeat(100);
      const { req, res } = reqRes({}, {}, { personalityId: PERSONALITY, tag: maxTag });
      await handleListFacts(deps())(req, res, () => undefined);

      const expectedWhere = { ...TAGLESS_WHERE, entityTags: { has: maxTag } };
      expect(mockPrisma.memoryFact.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expectedWhere })
      );
      expect(mockPrisma.memoryFact.count).toHaveBeenCalledWith({ where: expectedWhere });
      expect(res.status).not.toHaveBeenCalledWith(400);
    });

    it('rejects a repeated tag query param (array) with a 400', async () => {
      const { req, res } = reqRes({}, {}, { personalityId: PERSONALITY, tag: ['a', 'b'] });
      await handleListFacts(deps())(req, res, () => undefined);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(mockPrisma.memoryFact.findMany).not.toHaveBeenCalled();
      expect(mockPrisma.memoryFact.count).not.toHaveBeenCalled();
    });

    it('rejects an empty personalityId', async () => {
      const { req, res } = reqRes({}, {}, { personalityId: '' });
      await handleListFacts(deps())(req, res, () => undefined);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(mockPrisma.memoryFact.findMany).not.toHaveBeenCalled();
    });
  });

  describe('handleGetFact', () => {
    it('404s when the fact is not owned/active', async () => {
      mockPrisma.memoryFact.findFirst.mockResolvedValue(null);
      const { req, res } = reqRes({ id: FACT_ID });
      await handleGetFact(deps())(req, res, () => undefined);
      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('returns the wrapped fact', async () => {
      const { req, res } = reqRes({ id: FACT_ID });
      await handleGetFact(deps())(req, res, () => undefined);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ fact: expect.objectContaining({ id: FACT_ID }) })
      );
    });
  });

  describe('handleCorrectFact', () => {
    it('rejects an identical statement (nothing to correct)', async () => {
      const { req, res } = reqRes({ id: FACT_ID }, { statement: 'The user lives in Seattle' });
      await handleCorrectFact(deps())(req, res, () => undefined);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });

    it('503s when the embedding service is unavailable', async () => {
      mockEmbedAvailable.mockReturnValue(false);
      const { req, res } = reqRes({ id: FACT_ID }, { statement: 'The user lives in Denver' });
      await handleCorrectFact(deps())(req, res, () => undefined);
      expect(res.status).toHaveBeenCalledWith(503);
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });

    it('503s when embedding generation returns null', async () => {
      mockGenerateEmbedding.mockResolvedValue(null);
      const { req, res } = reqRes({ id: FACT_ID }, { statement: 'The user lives in Denver' });
      await handleCorrectFact(deps())(req, res, () => undefined);
      expect(res.status).toHaveBeenCalledWith(503);
    });

    it('supersedes the old fact and returns the corrected fact + supersededFactId', async () => {
      const { req, res } = reqRes({ id: FACT_ID }, { statement: 'The user lives in Denver' });
      await handleCorrectFact(deps())(req, res, () => undefined);
      expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
      // The supersede arm points the old fact at some new id; the
      // supersededAt: null predicate is the racing-write no-op guard.
      expect(mockPrisma.memoryFact.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: FACT_ID, supersededAt: null },
          data: expect.objectContaining({ supersededById: expect.any(String) }),
        })
      );
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          fact: expect.objectContaining({ tier: 'corrected' }),
          supersededFactId: FACT_ID,
        })
      );
    });

    it('403s on a locked fact (hard freeze, same contract as episode locks)', async () => {
      mockPrisma.memoryFact.findFirst.mockResolvedValue({ ...activeFact, isLocked: true });
      const { req, res } = reqRes({ id: FACT_ID }, { statement: 'The user lives in Denver' });
      await handleCorrectFact(deps())(req, res, () => undefined);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });
  });

  describe('handleForgetFact', () => {
    it('404s when not owned/active', async () => {
      mockPrisma.memoryFact.findFirst.mockResolvedValue(null);
      const { req, res } = reqRes({ id: FACT_ID });
      await handleForgetFact(deps())(req, res, () => undefined);
      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('sets forgotten + superseded_at with the racing-write predicate', async () => {
      const { req, res } = reqRes({ id: FACT_ID });
      await handleForgetFact(deps())(req, res, () => undefined);
      expect(mockPrisma.memoryFact.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          // supersededAt: null — a racing supersession makes this a no-op
          // instead of stomping the successor pointer.
          where: { id: FACT_ID, supersededAt: null },
          data: expect.objectContaining({ forgotten: true, supersededById: null }),
        })
      );
      expect(res.json).toHaveBeenCalledWith({ id: FACT_ID, forgotten: true });
    });

    it('raced forget still sets forgotten (revival shield) without touching the successor pointer', async () => {
      mockPrisma.memoryFact.updateMany
        .mockResolvedValueOnce({ count: 0 }) // predicate missed — extraction won the race
        .mockResolvedValueOnce({ count: 1 }); // the forgotten-only follow-up
      const { req, res } = reqRes({ id: FACT_ID });
      await handleForgetFact(deps())(req, res, () => undefined);

      // The follow-up write sets ONLY forgotten — supersededAt/supersededById
      // (the extraction's successor pointer) are preserved.
      expect(mockPrisma.memoryFact.updateMany).toHaveBeenNthCalledWith(2, {
        where: { id: FACT_ID },
        data: { forgotten: true },
      });
      expect(res.json).toHaveBeenCalledWith({ id: FACT_ID, forgotten: true });
    });

    it('403s on a locked fact (hard freeze, same contract as episode locks)', async () => {
      mockPrisma.memoryFact.findFirst.mockResolvedValue({ ...activeFact, isLocked: true });
      const { req, res } = reqRes({ id: FACT_ID });
      await handleForgetFact(deps())(req, res, () => undefined);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(mockPrisma.memoryFact.update).not.toHaveBeenCalled();
    });
  });

  describe('handleSetFactLock', () => {
    it('short-circuits (no write) when the requested state already holds', async () => {
      const { req, res } = reqRes({ id: FACT_ID }, { locked: false }); // fact is unlocked
      await handleSetFactLock(deps())(req, res, () => undefined);
      expect(mockPrisma.memoryFact.update).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('toggles the lock when the state differs', async () => {
      const { req, res } = reqRes({ id: FACT_ID }, { locked: true });
      await handleSetFactLock(deps())(req, res, () => undefined);
      expect(mockPrisma.memoryFact.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ isLocked: true }) })
      );
    });

    it('rejects a non-boolean lock body', async () => {
      const { req, res } = reqRes({ id: FACT_ID }, { locked: 'yes' });
      await handleSetFactLock(deps())(req, res, () => undefined);
      expect(res.status).toHaveBeenCalledWith(400);
    });
  });
});
