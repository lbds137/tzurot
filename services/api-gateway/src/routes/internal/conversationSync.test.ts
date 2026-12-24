/**
 * Tests for POST /internal/conversation/sync
 *
 * The diff algorithm is tested in common-types (ConversationSyncService).
 * These tests cover the endpoint contract: validation, snapshot mapping,
 * and result pass-through.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { ConversationSyncService } from '@tzurot/conversation-history';
import { handleSyncConversation } from './conversationSync.js';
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

const VALID_BODY = {
  channelId: '123456789012345678',
  personalityId: '550e8400-e29b-41d4-a716-446655440000',
  observedMessages: [
    {
      discordMessageId: '111111111111111111',
      content: 'observed content',
      createdAt: '2026-06-04T12:00:00.000Z',
    },
  ],
};

describe('POST /api/internal/conversation/sync', () => {
  let app: express.Express;
  let runSyncSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    runSyncSpy = vi
      .spyOn(ConversationSyncService.prototype, 'runSync')
      .mockResolvedValue({ updated: 0, deleted: 0 });
    app = express();
    app.use(express.json());
    app.post(
      '/internal/conversation/sync',
      handleSyncConversation({
        prisma: {} as unknown as PrismaClient,
        ...stubRouteResolvers(),
      })
    );
  });

  it('delegates to runSync with Date-mapped observed messages', async () => {
    const response = await request(app).post('/internal/conversation/sync').send(VALID_BODY);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ updated: 0, deleted: 0 });
    expect(runSyncSpy).toHaveBeenCalledWith(
      VALID_BODY.channelId,
      VALID_BODY.personalityId,
      [
        {
          id: '111111111111111111',
          content: 'observed content',
          createdAt: new Date('2026-06-04T12:00:00.000Z'),
        },
      ],
      undefined
    );
  });

  it('forwards observedBefore to runSync as the fourth argument', async () => {
    const response = await request(app)
      .post('/internal/conversation/sync')
      .send({ ...VALID_BODY, observedBefore: '222222222222222222' });

    expect(response.status).toBe(200);
    expect(runSyncSpy).toHaveBeenCalledWith(
      VALID_BODY.channelId,
      VALID_BODY.personalityId,
      expect.any(Array),
      '222222222222222222'
    );
  });

  it('forwards the foreign-webhook marker of an observed message', async () => {
    const [message] = VALID_BODY.observedMessages;
    const response = await request(app)
      .post('/internal/conversation/sync')
      .send({
        ...VALID_BODY,
        observedMessages: [
          { ...message, foreignWebhook: { applicationId: '466378653216014359' } },
          { ...message, discordMessageId: '111111111111111112', foreignWebhook: {} },
        ],
      });

    expect(response.status).toBe(200);
    const observed = runSyncSpy.mock.calls[0]?.[2];
    expect(observed).toEqual([
      expect.objectContaining({
        id: '111111111111111111',
        foreignWebhook: { applicationId: '466378653216014359' },
      }),
      expect.objectContaining({ id: '111111111111111112', foreignWebhook: {} }),
    ]);
  });

  it('rejects a non-snowflake observedBefore with 400', async () => {
    const response = await request(app)
      .post('/internal/conversation/sync')
      .send({ ...VALID_BODY, observedBefore: 'abc' });

    expect(response.status).toBe(400);
    expect(runSyncSpy).not.toHaveBeenCalled();
  });

  it('passes through nonzero sync results', async () => {
    runSyncSpy.mockResolvedValue({ updated: 2, deleted: 1 });

    const response = await request(app).post('/internal/conversation/sync').send(VALID_BODY);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ updated: 2, deleted: 1 });
  });

  it('rejects an empty observedMessages array with 400', async () => {
    const response = await request(app)
      .post('/internal/conversation/sync')
      .send({ ...VALID_BODY, observedMessages: [] });

    expect(response.status).toBe(400);
    expect(runSyncSpy).not.toHaveBeenCalled();
  });

  it('rejects a non-snowflake discordMessageId with 400', async () => {
    const response = await request(app)
      .post('/internal/conversation/sync')
      .send({
        ...VALID_BODY,
        observedMessages: [
          { discordMessageId: 'nope', content: 'x', createdAt: '2026-06-04T12:00:00.000Z' },
        ],
      });

    expect(response.status).toBe(400);
    expect(runSyncSpy).not.toHaveBeenCalled();
  });
});
