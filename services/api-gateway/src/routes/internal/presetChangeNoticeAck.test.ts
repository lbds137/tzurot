/**
 * Tests for POST /internal/preset-change-notices/ack
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { handleAckPresetChangeNotices } from './presetChangeNoticeAck.js';
import { stubRouteResolvers } from '../../test/shared-route-test-utils.js';

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      info: vi.fn(),
      debug: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

const FIRST_ID = '550e8400-e29b-41d4-a716-446655440000';
const SECOND_ID = '550e8400-e29b-41d4-a716-446655440001';

describe('POST /api/internal/preset-change-notices/ack', () => {
  let mockDeleteMany: ReturnType<typeof vi.fn>;
  let app: express.Express;

  beforeEach(() => {
    vi.clearAllMocks();
    mockDeleteMany = vi.fn();
    const mockPrisma = { presetChangeNotice: { deleteMany: mockDeleteMany } };
    app = express();
    app.use(express.json());
    app.post(
      '/internal/preset-change-notices/ack',
      handleAckPresetChangeNotices({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      })
    );
  });

  const ack = (body: object): request.Test =>
    request(app).post('/internal/preset-change-notices/ack').send(body);

  it('deletes exactly the named rows and reports the count', async () => {
    mockDeleteMany.mockResolvedValue({ count: 2 });

    const response = await ack({ ids: [FIRST_ID, SECOND_ID] });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ deleted: 2 });
    expect(mockDeleteMany).toHaveBeenCalledWith({
      where: { id: { in: [FIRST_ID, SECOND_ID] } },
    });
  });

  it('succeeds with deleted: 0 when the rows are already gone', async () => {
    mockDeleteMany.mockResolvedValue({ count: 0 });

    const response = await ack({ ids: [FIRST_ID] });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ deleted: 0 });
  });

  it('rejects an empty id list with 400 and deletes nothing', async () => {
    const response = await ack({ ids: [] });

    expect(response.status).toBe(400);
    expect(mockDeleteMany).not.toHaveBeenCalled();
  });

  it('rejects a non-uuid id with 400 and deletes nothing', async () => {
    const response = await ack({ ids: ['not-a-uuid'] });

    expect(response.status).toBe(400);
    expect(mockDeleteMany).not.toHaveBeenCalled();
  });

  it('returns 500 when the delete throws', async () => {
    mockDeleteMany.mockRejectedValue(new Error('connection refused'));

    const response = await ack({ ids: [FIRST_ID] });

    expect(response.status).toBe(500);
    expect(mockDeleteMany).toHaveBeenCalled();
  });
});
