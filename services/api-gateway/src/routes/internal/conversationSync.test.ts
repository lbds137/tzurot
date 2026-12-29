/**
 * Tests for POST /internal/conversation/sync
 *
 * The diff algorithm is tested in common-types (ConversationSyncService).
 * These tests cover the endpoint contract: validation, snapshot mapping,
 * and result pass-through.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Queue } from 'bullmq';
import express from 'express';
import request from 'supertest';
import { FACT_EXTRACTION_RETENTION, JobType } from '@tzurot/common-types/constants/queue';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import {
  SystemSettingsService,
  registerSystemSettings,
  resetSystemSettingsRegistration,
} from '@tzurot/common-types/services/SystemSettingsService';
import { ConversationSyncService } from '@tzurot/conversation-history';
import {
  createConversationSyncService,
  handleReportDeletedMessages,
  handleReportEditedMessages,
  handleSettleDeferredReposts,
  handleSyncConversation,
} from './conversationSync.js';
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
    const prisma = {} as unknown as PrismaClient;
    app = express();
    app.use(express.json());
    app.post(
      '/internal/conversation/sync',
      handleSyncConversation({
        ...stubRouteResolvers(),
        prisma,
        conversationSync: createConversationSyncService(prisma),
      })
    );
  });

  afterEach(() => {
    resetSystemSettingsRegistration();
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

  describe('user edit propagation hooks wiring', () => {
    const MEMORY_ID = '550e8400-e29b-41d4-a716-446655440099';

    function makeEditPrisma() {
      const memoryUpdate = vi.fn().mockResolvedValue({
        id: MEMORY_ID,
        content: '{user}: edited\n{assistant}: reply',
        createdAt: new Date(),
        updatedAt: new Date(),
        personalityId: VALID_BODY.personalityId,
        isLocked: false,
        assistantSummary: null,
        summaryStatus: null,
        thinkingContent: null,
        personality: { name: 'bot', displayName: 'Bot' },
      });
      const executeRaw = vi.fn().mockResolvedValue(1);
      const prisma = {
        adminSettings: {
          findUnique: vi.fn().mockResolvedValue({ systemSettings: { extractionEnabled: true } }),
        },
        conversationHistory: {
          findMany: vi.fn().mockImplementation((args: { where: { deletedAt?: unknown } }) =>
            Promise.resolve(
              args.where.deletedAt === null
                ? []
                : [
                    {
                      id: 'row-1',
                      role: 'user',
                      personaId: '550e8400-e29b-41d4-a716-446655440011',
                      content: 'original content',
                      discordMessageId: ['111111111111111111'],
                      deletedAt: null,
                      createdAt: new Date('2026-06-04T12:00:00.000Z'),
                    },
                  ]
            )
          ),
          update: vi.fn().mockResolvedValue({}),
        },
        personaPersonalityDigest: {
          updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        },
        pendingMemory: {
          updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        },
        memory: {
          findMany: vi.fn().mockResolvedValue([
            {
              id: MEMORY_ID,
              content: '{user}: original content\n{assistant}: reply',
              isLocked: false,
              chunkGroupId: null,
              factsExtractedAt: new Date('2026-06-01T00:00:00.000Z'),
            },
          ]),
          update: memoryUpdate,
        },
        $queryRaw: vi.fn().mockResolvedValue([]),
        $executeRaw: executeRaw,
        $transaction: vi.fn(async (ops: Promise<unknown>[]) => Promise.all(ops)),
      };
      return { prisma, memoryUpdate, executeRaw };
    }

    it('rewrites memory with clearFactsExtractedAt and enqueues validated FactExtraction when extractionEnabled is true', async () => {
      runSyncSpy.mockRestore();
      const { prisma, memoryUpdate } = makeEditPrisma();
      const settings = new SystemSettingsService(prisma as unknown as PrismaClient);
      await settings.prime();
      registerSystemSettings(settings);
      const queueAdd = vi.fn().mockResolvedValue({ id: 'job-1' });
      const typedPrisma = prisma as unknown as PrismaClient;
      const factQueue = { add: queueAdd } as unknown as Queue;
      const testApp = express();
      testApp.use(express.json());
      testApp.post(
        '/internal/conversation/sync',
        handleSyncConversation({
          ...stubRouteResolvers(),
          prisma: typedPrisma,
          factExtractionQueue: factQueue,
          conversationSync: createConversationSyncService(typedPrisma, factQueue),
        })
      );

      const response = await request(testApp).post('/internal/conversation/sync').send(VALID_BODY);

      expect(response.status).toBe(200);
      expect(memoryUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: MEMORY_ID, isLocked: false },
          data: expect.objectContaining({
            content: '{user}: observed content\n{assistant}: reply',
            factsExtractedAt: null,
          }),
        })
      );
      expect(queueAdd).toHaveBeenCalledTimes(1);
      const [jobType, jobData, jobOpts] = queueAdd.mock.calls[0] as [
        string,
        Record<string, unknown>,
        Record<string, unknown>,
      ];
      expect(jobType).toBe(JobType.FactExtraction);
      expect(jobOpts.jobId).toMatch(/^fact-extract-edit-[0-9a-f-]+$/);
      expect(jobOpts).toMatchObject({
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: FACT_EXTRACTION_RETENTION.COMPLETED,
        removeOnFail: FACT_EXTRACTION_RETENTION.FAILED,
      });
      expect(jobData).toEqual({
        requestId: jobOpts.jobId,
        jobType: JobType.FactExtraction,
        responseDestination: { type: 'api' },
        version: 1,
        channelId: VALID_BODY.channelId,
        personalityId: VALID_BODY.personalityId,
        sourceMemoryIds: [MEMORY_ID],
        windowStart: MEMORY_ID,
      });
    });

    it('skips enqueueing FactExtraction when extractionEnabled is false', async () => {
      runSyncSpy.mockRestore();
      const { prisma } = makeEditPrisma();
      prisma.adminSettings.findUnique.mockResolvedValue({
        systemSettings: { extractionEnabled: false },
      });
      const settings = new SystemSettingsService(prisma as unknown as PrismaClient);
      await settings.prime();
      registerSystemSettings(settings);
      const queueAdd = vi.fn().mockResolvedValue({ id: 'job-1' });
      const typedPrisma = prisma as unknown as PrismaClient;
      const factQueue = { add: queueAdd } as unknown as Queue;
      const testApp = express();
      testApp.use(express.json());
      testApp.post(
        '/internal/conversation/sync',
        handleSyncConversation({
          ...stubRouteResolvers(),
          prisma: typedPrisma,
          factExtractionQueue: factQueue,
          conversationSync: createConversationSyncService(typedPrisma, factQueue),
        })
      );

      const response = await request(testApp).post('/internal/conversation/sync').send(VALID_BODY);

      expect(response.status).toBe(200);
      expect(queueAdd).not.toHaveBeenCalled();
    });

    it('skips fact retirement and FactExtraction enqueue when memory became locked concurrently (P2025)', async () => {
      runSyncSpy.mockRestore();
      const { prisma, memoryUpdate, executeRaw } = makeEditPrisma();
      memoryUpdate.mockRejectedValueOnce(
        Object.assign(new Error('Record to update not found'), { code: 'P2025' })
      );
      const settings = new SystemSettingsService(prisma as unknown as PrismaClient);
      await settings.prime();
      registerSystemSettings(settings);
      const queueAdd = vi.fn().mockResolvedValue({ id: 'job-1' });
      const typedPrisma = prisma as unknown as PrismaClient;
      const factQueue = { add: queueAdd } as unknown as Queue;
      const testApp = express();
      testApp.use(express.json());
      testApp.post(
        '/internal/conversation/sync',
        handleSyncConversation({
          ...stubRouteResolvers(),
          prisma: typedPrisma,
          factExtractionQueue: factQueue,
          conversationSync: createConversationSyncService(typedPrisma, factQueue),
        })
      );

      const response = await request(testApp).post('/internal/conversation/sync').send(VALID_BODY);

      expect(response.status).toBe(200);
      expect(queueAdd).not.toHaveBeenCalled();
      // Only the embedding SQL inside the rolled-back $transaction was constructed;
      // no UPDATE memory_facts retirement query ran.
      for (const call of executeRaw.mock.calls) {
        const sql = (call[0] as TemplateStringsArray).join('?');
        expect(sql).not.toContain('UPDATE memory_facts');
      }
    });
  });
});

describe('POST /api/internal/conversation/messages-deleted', () => {
  const VALID_DELETE_BODY = {
    channelId: '123456789012345678',
    deletedMessageIds: ['111111111111111111'],
  };

  function buildApp(applyLiveDeletesMock: ReturnType<typeof vi.fn>) {
    const testApp = express();
    testApp.use(express.json());
    const stubs = stubRouteResolvers();
    testApp.post(
      '/internal/conversation/messages-deleted',
      handleReportDeletedMessages({
        ...stubs,
        prisma: {} as unknown as PrismaClient,
        conversationSync: {
          runSync: vi.fn(),
          applyLiveDeletes: applyLiveDeletesMock,
        } as unknown as ConversationSyncService,
      })
    );
    testApp.use(
      (err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
        res.status(500).json({ error: 'INTERNAL_ERROR', message: err.message });
      }
    );
    return testApp;
  }

  it('returns 200 and forwards valid body (including optional evidence) to conversationSync.applyLiveDeletes', async () => {
    const applyLiveDeletes = vi.fn().mockResolvedValue({
      forgotten: 1,
      needsEvidence: [],
      deferred: ['111111111111111112'],
      unmatched: [],
    });
    const testApp = buildApp(applyLiveDeletes);
    const body = {
      ...VALID_DELETE_BODY,
      evidence: {
        observedBefore: '222222222222222222',
        complete: true,
        messages: [
          {
            discordMessageId: '200000000000000001',
            foreignWebhook: { applicationId: '466378653216014359' },
          },
        ],
      },
    };

    const res = await request(testApp).post('/internal/conversation/messages-deleted').send(body);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      forgotten: 1,
      needsEvidence: [],
      deferred: ['111111111111111112'],
      unmatched: [],
    });
    expect(applyLiveDeletes).toHaveBeenCalledWith(body);
  });

  it('returns 400 on invalid request body without calling applyLiveDeletes', async () => {
    const applyLiveDeletes = vi.fn();
    const testApp = buildApp(applyLiveDeletes);

    const resEmpty = await request(testApp)
      .post('/internal/conversation/messages-deleted')
      .send({ channelId: VALID_DELETE_BODY.channelId, deletedMessageIds: [] });
    expect(resEmpty.status).toBe(400);

    const resBadChannel = await request(testApp)
      .post('/internal/conversation/messages-deleted')
      .send({ channelId: 'not-a-snowflake', deletedMessageIds: ['111111111111111111'] });
    expect(resBadChannel.status).toBe(400);
    expect(applyLiveDeletes).not.toHaveBeenCalled();
  });

  it('propagates service throws to Express error handling (500)', async () => {
    const applyLiveDeletes = vi.fn().mockRejectedValue(new Error('db transaction rolled back'));
    const testApp = buildApp(applyLiveDeletes);

    const res = await request(testApp)
      .post('/internal/conversation/messages-deleted')
      .send(VALID_DELETE_BODY);

    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ error: 'INTERNAL_ERROR' });
  });
});

describe('POST /api/internal/conversation/messages-edited', () => {
  const VALID_EDIT_BODY = {
    channelId: '123456789012345678',
    edits: [{ discordMessageId: '111111111111111111', content: 'edited text' }],
  };

  function buildApp(applyLiveEditsMock: ReturnType<typeof vi.fn>) {
    const testApp = express();
    testApp.use(express.json());
    const stubs = stubRouteResolvers();
    testApp.post(
      '/internal/conversation/messages-edited',
      handleReportEditedMessages({
        ...stubs,
        prisma: {} as unknown as PrismaClient,
        conversationSync: {
          runSync: vi.fn(),
          applyLiveDeletes: vi.fn(),
          applyLiveEdits: applyLiveEditsMock,
        } as unknown as ConversationSyncService,
      })
    );
    testApp.use(
      (err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
        res.status(500).json({ error: 'INTERNAL_ERROR', message: err.message });
      }
    );
    return testApp;
  }

  it('returns 200 and forwards valid body to conversationSync.applyLiveEdits', async () => {
    const applyLiveEdits = vi.fn().mockResolvedValue({
      updated: 2,
      unmatched: ['111111111111111112'],
    });
    const testApp = buildApp(applyLiveEdits);

    const res = await request(testApp)
      .post('/internal/conversation/messages-edited')
      .send(VALID_EDIT_BODY);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      updated: 2,
      unmatched: ['111111111111111112'],
    });
    expect(applyLiveEdits).toHaveBeenCalledWith(VALID_EDIT_BODY);
  });

  it('returns 400 on invalid request body without calling applyLiveEdits', async () => {
    const applyLiveEdits = vi.fn();
    const testApp = buildApp(applyLiveEdits);

    const resEmpty = await request(testApp)
      .post('/internal/conversation/messages-edited')
      .send({ channelId: VALID_EDIT_BODY.channelId, edits: [] });
    expect(resEmpty.status).toBe(400);

    const resBadChannel = await request(testApp)
      .post('/internal/conversation/messages-edited')
      .send({
        channelId: 'not-a-snowflake',
        edits: [{ discordMessageId: '111111111111111111', content: 'x' }],
      });
    expect(resBadChannel.status).toBe(400);
    expect(applyLiveEdits).not.toHaveBeenCalled();
  });

  it('propagates service throws to Express error handling (500)', async () => {
    const applyLiveEdits = vi.fn().mockRejectedValue(new Error('db unavailable'));
    const testApp = buildApp(applyLiveEdits);

    const res = await request(testApp)
      .post('/internal/conversation/messages-edited')
      .send(VALID_EDIT_BODY);

    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ error: 'INTERNAL_ERROR' });
  });
});

describe('POST /api/internal/conversation/settle-deferred-reposts', () => {
  function buildApp(settleDeferredRowsMock: ReturnType<typeof vi.fn>) {
    const testApp = express();
    testApp.use(express.json());
    const stubs = stubRouteResolvers();
    testApp.post(
      '/internal/conversation/settle-deferred-reposts',
      handleSettleDeferredReposts({
        ...stubs,
        prisma: {} as unknown as PrismaClient,
        conversationSync: {
          runSync: vi.fn(),
          applyLiveDeletes: vi.fn(),
          settleDeferredRows: settleDeferredRowsMock,
        } as unknown as ConversationSyncService,
      })
    );
    testApp.use(
      (err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
        res.status(500).json({ error: 'INTERNAL_ERROR', message: err.message });
      }
    );
    return testApp;
  }

  it('returns 200 with the settlement summary from conversationSync.settleDeferredRows', async () => {
    const summary = { scanned: 3, kept: 1, forgotten: 1, stillDeferred: 1, cleared: 0 };
    const settleDeferredRows = vi.fn().mockResolvedValue(summary);
    const testApp = buildApp(settleDeferredRows);

    const res = await request(testApp)
      .post('/internal/conversation/settle-deferred-reposts')
      .send({});

    expect(res.status).toBe(200);
    expect(res.body).toEqual(summary);
    expect(settleDeferredRows).toHaveBeenCalledTimes(1);
    expect(settleDeferredRows).toHaveBeenCalledWith();
  });

  it('propagates service throws to Express error handling (500)', async () => {
    const settleDeferredRows = vi.fn().mockRejectedValue(new Error('settlement failed'));
    const testApp = buildApp(settleDeferredRows);

    const res = await request(testApp)
      .post('/internal/conversation/settle-deferred-reposts')
      .send({});

    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ error: 'INTERNAL_ERROR' });
  });
});
