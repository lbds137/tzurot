/**
 * Tests for Memory Search Handler
 *
 * Tests handleSearch and the private validateDateFilters helper (via mirrored copy).
 */

import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { Response } from 'express';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { ProvisionedRequest } from '../../types.js';
import type { RouteDeps } from '../routeDeps.js';

// Mock logger
const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return { ...actual, createLogger: () => mockLogger };
});

const { mockConfig } = vi.hoisted(() => ({
  mockConfig: { NODE_ENV: 'test' as string, LOG_CONTENT_PREVIEWS: false },
}));
vi.mock('@tzurot/common-types/config/config', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/config/config')>(
    '@tzurot/common-types/config/config'
  );
  return { ...actual, getConfig: () => mockConfig };
});

// Mock memory helpers
vi.mock('./memoryHelpers.js', () => ({
  getOwnedPersonaIds: vi.fn(),
}));

// Mock resolveProvisionedUserId
vi.mock('../../utils/resolveProvisionedUserId.js', () => ({
  resolveProvisionedUserId: vi.fn(),
}));

// Mock embedding service
vi.mock('../../services/EmbeddingService.js', () => ({
  isEmbeddingServiceAvailable: vi.fn(),
  generateEmbedding: vi.fn(),
  formatAsVector: vi.fn(),
}));

import { handleSearch } from './memorySearch.js';
import { getOwnedPersonaIds } from './memoryHelpers.js';
import { resolveProvisionedUserId } from '../../utils/resolveProvisionedUserId.js';
import { stubRouteResolvers } from '../../test/shared-route-test-utils.js';
import {
  isEmbeddingServiceAvailable,
  generateEmbedding,
  formatAsVector,
} from '../../services/EmbeddingService.js';

const mockResolveProvisionedUserId = vi.mocked(resolveProvisionedUserId);
const mockGetOwnedPersonaIds = vi.mocked(getOwnedPersonaIds);

const mockIsEmbeddingAvailable = vi.mocked(isEmbeddingServiceAvailable);
const mockGenerateEmbedding = vi.mocked(generateEmbedding);
const mockFormatAsVector = vi.mocked(formatAsVector);

const TEST_USER_ID = '00000000-0000-0000-0000-000000000001';
const TEST_PERSONA_ID = '00000000-0000-0000-0000-000000000002';
const TEST_PERSONALITY_ID = '00000000-0000-0000-0000-000000000003';
const TEST_DISCORD_USER_ID = 'discord-user-123';

const mockPrisma = {
  $queryRaw: vi.fn(),
  $executeRaw: vi.fn().mockResolvedValue(1),
  $transaction: vi.fn((ops: unknown[]) => Promise.all(ops)),
} as unknown as PrismaClient;

function deps(): RouteDeps {
  return { prisma: mockPrisma, ...stubRouteResolvers() };
}

function createMockReq(body: Record<string, unknown> = {}): ProvisionedRequest {
  return {
    userId: TEST_DISCORD_USER_ID,
    body,
  } as unknown as ProvisionedRequest;
}

function createMockRes() {
  return {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  } as unknown as Response;
}

describe('memorySearch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIsEmbeddingAvailable.mockReturnValue(true);
    mockConfig.NODE_ENV = 'test';
    mockConfig.LOG_CONTENT_PREVIEWS = false;
  });

  describe('handleSearch', () => {
    it('should return 503 when embedding service is unavailable', async () => {
      mockIsEmbeddingAvailable.mockReturnValue(false);
      const res = createMockRes();

      await handleSearch(deps())(createMockReq({ query: 'test' }), res, () => undefined);

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'SERVICE_UNAVAILABLE' })
      );
    });

    it('should return validation error for missing query', async () => {
      const res = createMockRes();

      await handleSearch(deps())(createMockReq({}), res, () => undefined);

      expect(res.status).toHaveBeenCalledWith(400);
    });

    it('should return empty results when user has no default persona', async () => {
      mockResolveProvisionedUserId.mockReturnValue(TEST_USER_ID);
      mockGetOwnedPersonaIds.mockResolvedValue([]);
      const res = createMockRes();

      await handleSearch(deps())(createMockReq({ query: 'test' }), res, () => undefined);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ results: [], count: 0, hasMore: false })
      );
    });

    it('should return validation error for invalid date filters', async () => {
      mockResolveProvisionedUserId.mockReturnValue(TEST_USER_ID);
      mockGetOwnedPersonaIds.mockResolvedValue([TEST_PERSONA_ID]);
      const res = createMockRes();

      await handleSearch(deps())(
        createMockReq({ query: 'test', dateFrom: 'not-a-date' }),
        res,
        () => undefined
      );

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'VALIDATION_ERROR',
        })
      );
    });

    it('should perform text search when preferTextSearch is true', async () => {
      mockResolveProvisionedUserId.mockReturnValue(TEST_USER_ID);
      mockGetOwnedPersonaIds.mockResolvedValue([TEST_PERSONA_ID]);
      (mockPrisma.$queryRaw as ReturnType<typeof vi.fn>).mockResolvedValue([
        {
          id: 'mem-1',
          content: 'test memory',
          created_at: new Date('2026-01-01'),
          updated_at: new Date('2026-01-01'),
          personality_name: 'Test Bot',
          personality_id: TEST_PERSONALITY_ID,
          is_locked: false,
        },
      ]);
      const res = createMockRes();

      await handleSearch(deps())(
        createMockReq({ query: 'test', preferTextSearch: true }),
        res,
        () => undefined
      );

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          searchType: 'text',
          count: 1,
          results: expect.arrayContaining([
            expect.objectContaining({ id: 'mem-1', content: 'test memory', similarity: null }),
          ]),
        })
      );
      expect(mockGenerateEmbedding).not.toHaveBeenCalled();
    });

    it('text search covers every owned persona via persona_id = ANY', async () => {
      mockResolveProvisionedUserId.mockReturnValue(TEST_USER_ID);
      mockGetOwnedPersonaIds.mockResolvedValue([TEST_PERSONA_ID, 'sibling-persona-uuid']);
      (mockPrisma.$queryRaw as ReturnType<typeof vi.fn>).mockResolvedValue([]);
      const res = createMockRes();

      await handleSearch(deps())(
        createMockReq({ query: 'test', preferTextSearch: true }),
        res,
        () => undefined
      );

      const sqlArg = (mockPrisma.$queryRaw as ReturnType<typeof vi.fn>).mock.calls[0][0] as {
        sql: string;
        values: unknown[];
      };
      expect(sqlArg.sql).toContain('m.persona_id = ANY(');
      expect(sqlArg.values).toContainEqual([TEST_PERSONA_ID, 'sibling-persona-uuid']);
    });

    it('runs the semantic query with exact-recall ivfflat.probes in one transaction', async () => {
      mockResolveProvisionedUserId.mockReturnValue(TEST_USER_ID);
      mockGetOwnedPersonaIds.mockResolvedValue([TEST_PERSONA_ID]);
      mockGenerateEmbedding.mockResolvedValue([0.1, 0.2, 0.3]);
      mockFormatAsVector.mockReturnValue('[0.1,0.2,0.3]');
      const queryRawMock = mockPrisma.$queryRaw as ReturnType<typeof vi.fn>;
      const executeRawMock = mockPrisma.$executeRaw as ReturnType<typeof vi.fn>;
      const transactionMock = mockPrisma.$transaction as ReturnType<typeof vi.fn>;
      queryRawMock.mockResolvedValueOnce([
        {
          id: 'mem-1',
          content: 'semantic hit',
          created_at: new Date('2026-01-01'),
          updated_at: new Date('2026-01-01'),
          personality_name: 'Test Bot',
          personality_id: TEST_PERSONALITY_ID,
          is_locked: false,
          distance: 0.1,
        },
      ]);

      await handleSearch(deps())(
        createMockReq({ query: 'test' }),
        createMockRes(),
        () => undefined
      );

      expect(executeRawMock).toHaveBeenCalledTimes(1);
      const [strings] = executeRawMock.mock.calls[0] as [string[]];
      expect(strings.join('')).toContain("set_config('ivfflat.probes'");
      expect(transactionMock).toHaveBeenCalledTimes(1);
      expect(transactionMock.mock.calls[0][0]).toHaveLength(2);
      expect(executeRawMock.mock.invocationCallOrder[0]).toBeLessThan(
        queryRawMock.mock.invocationCallOrder[0]
      );
    });

    it('should perform semantic search and fall back to text on empty results', async () => {
      mockResolveProvisionedUserId.mockReturnValue(TEST_USER_ID);
      mockGetOwnedPersonaIds.mockResolvedValue([TEST_PERSONA_ID]);
      mockGenerateEmbedding.mockResolvedValue([0.1, 0.2, 0.3]);
      mockFormatAsVector.mockReturnValue('[0.1,0.2,0.3]');
      (mockPrisma.$queryRaw as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce([]) // Semantic search returns empty
        .mockResolvedValueOnce([
          {
            id: 'mem-2',
            content: 'fallback result',
            created_at: new Date('2026-01-01'),
            updated_at: new Date('2026-01-01'),
            personality_name: 'Test Bot',
            personality_id: TEST_PERSONALITY_ID,
            is_locked: false,
          },
        ]); // Text fallback returns results
      const res = createMockRes();

      await handleSearch(deps())(createMockReq({ query: 'test' }), res, () => undefined);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ searchType: 'text', count: 1 })
      );
    });

    it('should return error when embedding generation fails', async () => {
      mockResolveProvisionedUserId.mockReturnValue(TEST_USER_ID);
      mockGetOwnedPersonaIds.mockResolvedValue([TEST_PERSONA_ID]);
      mockGenerateEmbedding.mockRejectedValue(new Error('embedding error'));
      const res = createMockRes();

      await handleSearch(deps())(createMockReq({ query: 'test' }), res, () => undefined);

      expect(res.status).toHaveBeenCalledWith(500);
    });

    describe('Embedding generation failed logging', () => {
      const failingQuery = 'a distinctive query for the log-preview pin';

      beforeEach(() => {
        mockResolveProvisionedUserId.mockReturnValue(TEST_USER_ID);
        mockGetOwnedPersonaIds.mockResolvedValue([TEST_PERSONA_ID]);
        mockGenerateEmbedding.mockRejectedValue(new Error('embedding error'));
      });

      function embeddingFailedFields(): Record<string, unknown> {
        const call = mockLogger.error.mock.calls.find(
          call => call[1] === 'Embedding generation failed'
        );
        expect(call).toBeDefined();
        return call?.[0] as Record<string, unknown>;
      }

      it('omits the query preview by default, keeping the always-on length', async () => {
        const res = createMockRes();

        await handleSearch(deps())(createMockReq({ query: failingQuery }), res, () => undefined);

        const fields = embeddingFailedFields();
        expect(fields.queryPreview).toBeUndefined();
        expect(fields.queryLength).toBe(failingQuery.length);
        expect(JSON.stringify(mockLogger.error.mock.calls)).not.toContain(failingQuery);
      });

      it('includes the query preview when content previews are enabled', async () => {
        mockConfig.NODE_ENV = 'development';
        mockConfig.LOG_CONTENT_PREVIEWS = true;
        const res = createMockRes();

        await handleSearch(deps())(createMockReq({ query: failingQuery }), res, () => undefined);

        const fields = embeddingFailedFields();
        expect(fields.queryPreview).toBe(failingQuery);
      });
    });

    it('should return error when embedding returns null', async () => {
      mockResolveProvisionedUserId.mockReturnValue(TEST_USER_ID);
      mockGetOwnedPersonaIds.mockResolvedValue([TEST_PERSONA_ID]);
      mockGenerateEmbedding.mockResolvedValue(null);
      const res = createMockRes();

      await handleSearch(deps())(createMockReq({ query: 'test' }), res, () => undefined);

      expect(res.status).toHaveBeenCalledWith(503);
    });

    it('should return semantic results with similarity scores', async () => {
      mockResolveProvisionedUserId.mockReturnValue(TEST_USER_ID);
      mockGetOwnedPersonaIds.mockResolvedValue([TEST_PERSONA_ID]);
      mockGenerateEmbedding.mockResolvedValue([0.1, 0.2, 0.3]);
      mockFormatAsVector.mockReturnValue('[0.1,0.2,0.3]');
      (mockPrisma.$queryRaw as ReturnType<typeof vi.fn>).mockResolvedValue([
        {
          id: 'mem-3',
          content: 'semantic hit',
          distance: 0.15,
          created_at: new Date('2026-01-01'),
          updated_at: new Date('2026-01-01'),
          personality_name: 'Test Bot',
          personality_id: TEST_PERSONALITY_ID,
          is_locked: true,
        },
      ]);
      const res = createMockRes();

      await handleSearch(deps())(createMockReq({ query: 'test' }), res, () => undefined);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          searchType: 'semantic',
          results: expect.arrayContaining([
            expect.objectContaining({
              id: 'mem-3',
              similarity: 0.85,
              isLocked: true,
            }),
          ]),
        })
      );
    });

    it('should set hasMore when results exceed limit', async () => {
      mockResolveProvisionedUserId.mockReturnValue(TEST_USER_ID);
      mockGetOwnedPersonaIds.mockResolvedValue([TEST_PERSONA_ID]);
      // Generate limit + 1 results to trigger hasMore
      const results = Array.from({ length: 11 }, (_, i) => ({
        id: `mem-${i}`,
        content: `memory ${i}`,
        created_at: new Date('2026-01-01'),
        updated_at: new Date('2026-01-01'),
        personality_name: 'Test Bot',
        personality_id: TEST_PERSONALITY_ID,
        is_locked: false,
      }));
      (mockPrisma.$queryRaw as ReturnType<typeof vi.fn>).mockResolvedValue(results);
      const res = createMockRes();

      await handleSearch(deps())(
        createMockReq({ query: 'test', preferTextSearch: true }),
        res,
        () => undefined
      );

      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ hasMore: true, count: 10 }));
    });
  });

  // Mirror-based tests for the private validateDateFilters helper
  describe('validateDateFilters (mirrored)', () => {
    // Mirror the validateDateFilters logic for testing
    // (it's a private helper in the module)
    function validateDateFilters(
      dateFrom: string | undefined,
      dateTo: string | undefined
    ): { dateFrom?: string; dateTo?: string } | { error: string } {
      const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})?)?$/;

      const isValidDate = (str: string): boolean => {
        if (!ISO_DATE_REGEX.test(str)) {
          return false;
        }
        const date = new Date(str);
        if (Number.isNaN(date.getTime())) {
          return false;
        }
        const year = date.getUTCFullYear();
        return year >= 1900 && year <= 2200;
      };

      const hasValue = (str: string | undefined): str is string =>
        str !== undefined && str.length > 0;

      if (hasValue(dateFrom) && !isValidDate(dateFrom)) {
        return {
          error: 'dateFrom must be a valid ISO 8601 date (YYYY-MM-DD or YYYY-MM-DDTHH:MM:SSZ)',
        };
      }
      if (hasValue(dateTo) && !isValidDate(dateTo)) {
        return {
          error: 'dateTo must be a valid ISO 8601 date (YYYY-MM-DD or YYYY-MM-DDTHH:MM:SSZ)',
        };
      }

      return {
        dateFrom: hasValue(dateFrom) ? dateFrom : undefined,
        dateTo: hasValue(dateTo) ? dateTo : undefined,
      };
    }

    it('returns undefined for both when inputs are undefined', () => {
      const result = validateDateFilters(undefined, undefined);
      expect(result).toEqual({ dateFrom: undefined, dateTo: undefined });
    });

    it('returns undefined for empty strings', () => {
      const result = validateDateFilters('', '');
      expect(result).toEqual({ dateFrom: undefined, dateTo: undefined });
    });

    it('accepts valid ISO 8601 dates', () => {
      const result = validateDateFilters('2024-01-15', '2024-02-15');
      expect(result).toEqual({ dateFrom: '2024-01-15', dateTo: '2024-02-15' });
    });

    it('accepts valid ISO 8601 datetime', () => {
      const result = validateDateFilters('2024-01-15T10:30:00Z', undefined);
      expect(result).toEqual({ dateFrom: '2024-01-15T10:30:00Z', dateTo: undefined });
    });

    it('accepts valid ISO 8601 datetime with timezone offset', () => {
      const result = validateDateFilters(undefined, '2024-01-15T10:30:00+05:00');
      expect(result).toEqual({ dateFrom: undefined, dateTo: '2024-01-15T10:30:00+05:00' });
    });

    it('returns error for invalid dateFrom', () => {
      const result = validateDateFilters('not-a-date', '2024-01-15');
      expect(result).toEqual({
        error: 'dateFrom must be a valid ISO 8601 date (YYYY-MM-DD or YYYY-MM-DDTHH:MM:SSZ)',
      });
    });

    it('returns error for invalid dateTo', () => {
      const result = validateDateFilters('2024-01-15', 'not-a-date');
      expect(result).toEqual({
        error: 'dateTo must be a valid ISO 8601 date (YYYY-MM-DD or YYYY-MM-DDTHH:MM:SSZ)',
      });
    });

    it('returns error for malformed dateFrom', () => {
      const result = validateDateFilters('2024-13-45', undefined);
      expect(result).toEqual({
        error: 'dateFrom must be a valid ISO 8601 date (YYYY-MM-DD or YYYY-MM-DDTHH:MM:SSZ)',
      });
    });

    it('returns error for SQL injection attempts', () => {
      const result = validateDateFilters("'; DROP TABLE memories; --", undefined);
      expect(result).toEqual({
        error: 'dateFrom must be a valid ISO 8601 date (YYYY-MM-DD or YYYY-MM-DDTHH:MM:SSZ)',
      });
    });

    it('rejects partial dates (requires full YYYY-MM-DD)', () => {
      const result = validateDateFilters('2024-01', undefined);
      expect(result).toEqual({
        error: 'dateFrom must be a valid ISO 8601 date (YYYY-MM-DD or YYYY-MM-DDTHH:MM:SSZ)',
      });
    });

    it('rejects dates with years outside PostgreSQL-safe range', () => {
      const pastResult = validateDateFilters('1800-01-01', undefined);
      expect(pastResult).toEqual({
        error: 'dateFrom must be a valid ISO 8601 date (YYYY-MM-DD or YYYY-MM-DDTHH:MM:SSZ)',
      });

      const futureResult = validateDateFilters('2300-01-01', undefined);
      expect(futureResult).toEqual({
        error: 'dateFrom must be a valid ISO 8601 date (YYYY-MM-DD or YYYY-MM-DDTHH:MM:SSZ)',
      });
    });

    it('accepts dates within reasonable year range', () => {
      const result = validateDateFilters('1900-01-01', '2200-12-31');
      expect(result).toEqual({ dateFrom: '1900-01-01', dateTo: '2200-12-31' });
    });
  });
});
