/**
 * Tests for POST /api/internal/feedback/:feedbackId/owner-message
 * and POST /api/internal/feedback/delete-owner-messages.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import type { Queue } from 'bullmq';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { JobType } from '@tzurot/common-types/constants/queue';

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  };
});

import {
  handleRecordFeedbackOwnerMessage,
  handleDeleteFeedbackOwnerMessages,
} from './feedbackOwnerMessages.js';
import { stubRouteResolvers } from '../../test/shared-route-test-utils.js';

const FEEDBACK_ID = '550e8400-e29b-41d4-a716-446655440001';
const MESSAGE_ID = '830000000000000099';

function buildApp(opts: {
  updateMany?: ReturnType<typeof vi.fn>;
  ownerChannelDeleteQueue?: Queue;
}): express.Express {
  const app = express();
  app.use(express.json());
  const deps = {
    prisma: {
      userFeedback: { updateMany: opts.updateMany ?? vi.fn().mockResolvedValue({ count: 1 }) },
    } as unknown as PrismaClient,
    ...stubRouteResolvers(),
    ownerChannelDeleteQueue: opts.ownerChannelDeleteQueue,
  };
  app.post('/internal/feedback/:feedbackId/owner-message', handleRecordFeedbackOwnerMessage(deps));
  app.post('/internal/feedback/delete-owner-messages', handleDeleteFeedbackOwnerMessages(deps));
  return app;
}

describe('POST /api/internal/feedback/:feedbackId/owner-message', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sets ownerChannelMessageId only when currently null and returns updated: true', async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });

    const res = await request(buildApp({ updateMany }))
      .post(`/internal/feedback/${FEEDBACK_ID}/owner-message`)
      .send({ messageId: MESSAGE_ID });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ updated: true });
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: FEEDBACK_ID, ownerChannelMessageId: null },
      data: { ownerChannelMessageId: MESSAGE_ID },
    });
  });

  it('returns updated: false when the row already has a message ID or does not exist', async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 0 });

    const res = await request(buildApp({ updateMany }))
      .post(`/internal/feedback/${FEEDBACK_ID}/owner-message`)
      .send({ messageId: MESSAGE_ID });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ updated: false });
  });

  it('returns 400 when feedbackId is not a UUID', async () => {
    const updateMany = vi.fn();

    const res = await request(buildApp({ updateMany }))
      .post('/internal/feedback/not-a-uuid/owner-message')
      .send({ messageId: MESSAGE_ID });

    expect(res.status).toBe(400);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('returns 400 when messageId is not a Discord snowflake', async () => {
    const updateMany = vi.fn();

    const res = await request(buildApp({ updateMany }))
      .post(`/internal/feedback/${FEEDBACK_ID}/owner-message`)
      .send({ messageId: 'bad-snowflake' });

    expect(res.status).toBe(400);
    expect(updateMany).not.toHaveBeenCalled();
  });
});

describe('POST /api/internal/feedback/delete-owner-messages', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('enqueues OwnerChannelDelete job and returns enqueued: true with count', async () => {
    const add = vi.fn().mockResolvedValue({ id: 'job-1' });
    const queue = { add } as unknown as Queue;

    const res = await request(buildApp({ ownerChannelDeleteQueue: queue }))
      .post('/internal/feedback/delete-owner-messages')
      .send({ messageIds: [MESSAGE_ID] });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ enqueued: true, count: 1 });
    expect(add).toHaveBeenCalledTimes(1);
    expect(add.mock.calls[0]?.[0]).toBe(JobType.OwnerChannelDelete);
    expect(add.mock.calls[0]?.[1]).toMatchObject({
      jobType: JobType.OwnerChannelDelete,
      messageIds: [MESSAGE_ID],
    });
  });

  it('returns 200 with enqueued: false when queue is unavailable (never throws)', async () => {
    const res = await request(buildApp({ ownerChannelDeleteQueue: undefined }))
      .post('/internal/feedback/delete-owner-messages')
      .send({ messageIds: [MESSAGE_ID] });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ enqueued: false, count: 1 });
  });

  it('returns 400 on invalid messageIds payload', async () => {
    const res = await request(buildApp({}))
      .post('/internal/feedback/delete-owner-messages')
      .send({ messageIds: [] });

    expect(res.status).toBe(400);
  });
});
