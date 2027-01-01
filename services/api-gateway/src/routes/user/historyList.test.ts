/**
 * Tests for the history browse routes
 *
 * GET /user/history/list  — server-paged listing (clamp math, hasMore, epoch)
 * GET /user/history/rows/:rowId — single-row detail (existence-hiding 404)
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Response } from 'express';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { ProvisionedRequest } from '../../types.js';
import type { RouteDeps } from '../routeDeps.js';

// Mock common-types logger
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

// Mock ConversationHistoryService instance methods
const mockListChannelHistory = vi.fn();
const mockGetHistoryRow = vi.fn();

vi.mock('@tzurot/conversation-history', () => {
  return {
    ConversationHistoryService: class {
      listChannelHistory = mockListChannelHistory;
      getHistoryRow = mockGetHistoryRow;
    },
  };
});

// Mock the persona context resolver
const mockResolveHistoryContext = vi.fn();
vi.mock('../../utils/historyContextResolver.js', () => ({
  resolveHistoryContext: (...args: unknown[]) => mockResolveHistoryContext(...args),
}));

import { handleGetHistoryRow, handleListHistory } from './historyList.js';
import { stubRouteResolvers } from '../../test/shared-route-test-utils.js';

// Mock Prisma — only the epoch config read is hit by these handlers.
// Plain vi.fn()s (cast at the deps() boundary) so mockResolvedValue stays
// callable under the spec-project typecheck.
const mockPrisma = {
  userPersonaHistoryConfig: {
    findUnique: vi.fn(),
  },
};

function deps(): RouteDeps {
  return { prisma: mockPrisma as unknown as PrismaClient, ...stubRouteResolvers() };
}

function createMockReqRes(query: Record<string, string> = {}, params: Record<string, string> = {}) {
  const req = {
    query,
    params,
    userId: 'discord-user-123',
    provisionedUserId: 'user-uuid-123',
    provisionedDefaultPersonaId: 'persona-uuid-default',
  } as unknown as ProvisionedRequest;

  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  } as unknown as Response;

  return { req, res };
}

const RESOLVED_CONTEXT = {
  userId: 'user-uuid-123',
  personalityId: 'personality-uuid-456',
  personaId: 'persona-uuid-789',
  personaName: 'Test Persona',
  personalityName: 'Lilith',
};

const EPOCH = new Date('2026-01-01T00:00:00Z');

/**
 * A row as the (mocked) service returns it — already speaker-mapped. The
 * persona/personality → speakerName resolution lives in the service, whose
 * tests pin it; this suite's service mock hands the handler mapped rows.
 */
function rawRow(
  overrides: Partial<{
    id: string;
    role: 'user' | 'assistant';
    content: string;
    speakerName: string;
    incognito: boolean;
  }> = {}
) {
  return {
    id: overrides.id ?? 'row-1',
    role: overrides.role ?? 'user',
    content: overrides.content ?? 'Hello there',
    createdAt: new Date('2026-01-15T10:00:00Z'),
    speakerName: overrides.speakerName ?? 'Lila',
    incognito: overrides.incognito ?? false,
  };
}

describe('handleListHistory', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveHistoryContext.mockResolvedValue(RESOLVED_CONTEXT);
    mockPrisma.userPersonaHistoryConfig.findUnique.mockResolvedValue(null);
    mockListChannelHistory.mockResolvedValue({ rows: [], total: 0 });
  });

  it('returns the empty envelope for an empty channel (personalityName present even when empty)', async () => {
    const { req, res } = createMockReqRes({
      personalitySlug: 'lilith',
      channelId: '123456789012345678',
    });

    await handleListHistory(deps())(req, res, () => undefined);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      messages: [],
      total: 0,
      limit: 10,
      offset: 0,
      hasMore: false,
      personalitySlug: 'lilith',
      personalityName: 'Lilith',
      channelId: '123456789012345678',
      personaId: RESOLVED_CONTEXT.personaId,
      contextEpoch: null,
    });
  });

  it('maps rows (incognito flag included) and labels the view with slug/name/channel/persona/epoch', async () => {
    mockListChannelHistory.mockResolvedValue({
      rows: [rawRow({ role: 'assistant', content: 'Hi!', incognito: true })],
      total: 1,
    });
    mockPrisma.userPersonaHistoryConfig.findUnique.mockResolvedValue({
      lastContextReset: EPOCH,
    });

    const { req, res } = createMockReqRes({
      personalitySlug: 'lilith',
      channelId: '123456789012345678',
    });

    await handleListHistory(deps())(req, res, () => undefined);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      messages: [
        {
          id: 'row-1',
          role: 'assistant',
          content: 'Hi!',
          createdAt: '2026-01-15T10:00:00.000Z',
          speakerName: 'Lila',
          incognito: true,
        },
      ],
      total: 1,
      limit: 10,
      offset: 0,
      hasMore: false,
      personalitySlug: 'lilith',
      personalityName: 'Lilith',
      channelId: '123456789012345678',
      personaId: RESOLVED_CONTEXT.personaId,
      contextEpoch: EPOCH.toISOString(),
    });
    // The epoch reaches the service as a Date with `gt` semantics (the stats
    // boundary), and the caller's personaId scopes the read to their rows.
    expect(mockListChannelHistory).toHaveBeenCalledWith(
      '123456789012345678',
      RESOLVED_CONTEXT.personalityId,
      {
        limit: 10,
        offset: 0,
        contextEpoch: EPOCH,
        personaId: RESOLVED_CONTEXT.personaId,
      }
    );
  });

  it('counts only the caller-scoped rows: total is whatever the scoped read returns', async () => {
    // The service mock stands in for the persona-scoped DB read: a page of
    // 5 rows out of a caller-scoped total of 7 (the channel's unscoped total
    // would be higher). The envelope must report the SCOPED total and hasMore
    // math against it, never a channel-wide count.
    mockListChannelHistory.mockResolvedValue({
      rows: Array.from({ length: 5 }, (_, i) => rawRow({ id: `row-${i}` })),
      total: 7,
    });

    const { req, res } = createMockReqRes({
      personalitySlug: 'lilith',
      channelId: '123456789012345678',
      limit: '10',
      offset: '0',
    });

    await handleListHistory(deps())(req, res, () => undefined);

    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ total: 7, hasMore: true }));
    expect(mockListChannelHistory).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ personaId: RESOLVED_CONTEXT.personaId })
    );
  });

  it('parses STRING limit/offset query params (the wire format)', async () => {
    const { req, res } = createMockReqRes({
      personalitySlug: 'lilith',
      channelId: '123456789012345678',
      limit: '5',
      offset: '10',
    });

    await handleListHistory(deps())(req, res, () => undefined);

    expect(mockListChannelHistory).toHaveBeenCalledWith(
      '123456789012345678',
      RESOLVED_CONTEXT.personalityId,
      { limit: 5, offset: 10, contextEpoch: undefined, personaId: RESOLVED_CONTEXT.personaId }
    );
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('clamps limit to the 10 default when absent or unparseable, and to max 50', async () => {
    const { req: reqDefault } = createMockReqRes({
      personalitySlug: 'lilith',
      channelId: '123456789012345678',
    });
    await handleListHistory(deps())(reqDefault, createMockReqRes().res, () => undefined);
    expect(mockListChannelHistory).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ limit: 10, offset: 0 })
    );

    const { req: reqGarbage, res: resGarbage } = createMockReqRes({
      personalitySlug: 'lilith',
      channelId: '123456789012345678',
      limit: 'abc',
    });
    await handleListHistory(deps())(reqGarbage, resGarbage, () => undefined);
    expect(mockListChannelHistory).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ limit: 10 })
    );

    const { req: reqMax, res: resMax } = createMockReqRes({
      personalitySlug: 'lilith',
      channelId: '123456789012345678',
      limit: '100',
    });
    await handleListHistory(deps())(reqMax, resMax, () => undefined);
    expect(mockListChannelHistory).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ limit: 50 })
    );
  });

  it('computes hasMore from offset + returned < total (case where they differ)', async () => {
    // offset 20, five rows returned, total 30 → 25 < 30 → hasMore TRUE even
    // though this is a full page.
    mockListChannelHistory.mockResolvedValue({
      rows: Array.from({ length: 5 }, (_, i) => rawRow({ id: `row-${i}` })),
      total: 30,
    });

    const { req, res } = createMockReqRes({
      personalitySlug: 'lilith',
      channelId: '123456789012345678',
      limit: '10',
      offset: '20',
    });

    await handleListHistory(deps())(req, res, () => undefined);

    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ hasMore: true, total: 30 }));
  });

  it('flips hasMore false exactly when the page reaches the end', async () => {
    mockListChannelHistory.mockResolvedValue({
      rows: Array.from({ length: 5 }, (_, i) => rawRow({ id: `row-${i}` })),
      total: 25,
    });

    const { req, res } = createMockReqRes({
      personalitySlug: 'lilith',
      channelId: '123456789012345678',
      limit: '10',
      offset: '20',
    });

    await handleListHistory(deps())(req, res, () => undefined);

    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ hasMore: false, total: 25 }));
  });

  it('404s when the persona context does not resolve', async () => {
    mockResolveHistoryContext.mockResolvedValue(null);
    const { req, res } = createMockReqRes({
      personalitySlug: 'no-such-character',
      channelId: '123456789012345678',
    });

    await handleListHistory(deps())(req, res, () => undefined);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(mockListChannelHistory).not.toHaveBeenCalled();
  });

  it('rejects a repeated query key with a 400', async () => {
    const { req, res } = createMockReqRes();
    (req.query as Record<string, unknown>).personalitySlug = ['a', 'b'];

    await handleListHistory(deps())(req, res, () => undefined);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockListChannelHistory).not.toHaveBeenCalled();
  });
});

describe('handleGetHistoryRow', () => {
  const PARAMS = { rowId: 'row-1' };
  const QUERY = { personalitySlug: 'lilith', channelId: '123456789012345678' };

  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveHistoryContext.mockResolvedValue(RESOLVED_CONTEXT);
    mockPrisma.userPersonaHistoryConfig.findUnique.mockResolvedValue(null);
    mockGetHistoryRow.mockResolvedValue(null);
  });

  it('returns the mapped row payload on a match', async () => {
    mockGetHistoryRow.mockResolvedValue(rawRow({ role: 'assistant', content: 'Detail text' }));
    const { req, res } = createMockReqRes(QUERY, PARAMS);

    await handleGetHistoryRow(deps())(req, res, () => undefined);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      id: 'row-1',
      role: 'assistant',
      content: 'Detail text',
      createdAt: '2026-01-15T10:00:00.000Z',
      speakerName: 'Lila',
      incognito: false,
    });
    expect(mockGetHistoryRow).toHaveBeenCalledWith('row-1', {
      channelId: QUERY.channelId,
      personalityId: RESOLVED_CONTEXT.personalityId,
      personaId: RESOLVED_CONTEXT.personaId,
      contextEpoch: undefined,
    });
  });

  it('passes the resolved epoch to the service', async () => {
    mockPrisma.userPersonaHistoryConfig.findUnique.mockResolvedValue({
      lastContextReset: EPOCH,
    });
    mockGetHistoryRow.mockResolvedValue(rawRow());
    const { req, res } = createMockReqRes(QUERY, PARAMS);

    await handleGetHistoryRow(deps())(req, res, () => undefined);

    expect(mockGetHistoryRow).toHaveBeenCalledWith('row-1', {
      channelId: QUERY.channelId,
      personalityId: RESOLVED_CONTEXT.personalityId,
      personaId: RESOLVED_CONTEXT.personaId,
      contextEpoch: EPOCH,
    });
  });

  it("another user's row id collapses into the same 404 (persona-scoped existence-hiding)", async () => {
    // B's row id under A's persona scope: the service's scoped lookup returns
    // null (the personaId in its where filters B's row out), and the route
    // maps null to the same 404 as any other miss — B's rows never reveal
    // themselves through a different status.
    mockGetHistoryRow.mockResolvedValue(null);
    const { req, res } = createMockReqRes(QUERY, { rowId: 'row-owned-by-B' });

    await handleGetHistoryRow(deps())(req, res, () => undefined);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(mockGetHistoryRow).toHaveBeenCalledWith(
      'row-owned-by-B',
      expect.objectContaining({ personaId: RESOLVED_CONTEXT.personaId })
    );
  });

  it.each([
    ['not found', 'no row matched'],
    ['deleted', 'row was soft-deleted'],
    ['wrong channelId', 'row belongs to another channel'],
    ['hidden by epoch', 'row sits at/before the context epoch'],
  ])('404s when the row is invisible: %s (%s)', async (_dimension, _why) => {
    // Every invisibility dimension collapses at this seam: the service's
    // scoped lookup returns null, and the route maps null → 404 (existence
    // hiding). The per-dimension where-object pins live in the service tests.
    mockGetHistoryRow.mockResolvedValue(null);
    const { req, res } = createMockReqRes(QUERY, PARAMS);

    await handleGetHistoryRow(deps())(req, res, () => undefined);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).not.toHaveBeenCalledWith(expect.objectContaining({ id: 'row-1' }));
  });

  it('404s when the persona context does not resolve', async () => {
    mockResolveHistoryContext.mockResolvedValue(null);
    const { req, res } = createMockReqRes(QUERY, PARAMS);

    await handleGetHistoryRow(deps())(req, res, () => undefined);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(mockGetHistoryRow).not.toHaveBeenCalled();
  });
});
