/**
 * Transcribe Route Tests
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';
import { handleAiTranscribe } from './transcribe.js';
import type { Queue, QueueEvents, Job } from 'bullmq';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { ConfigCascadeResolver } from '@tzurot/config-resolver';
import { JobStatus, QUEUE_CONFIG } from '@tzurot/common-types/constants/queue';
import { INTERVALS } from '@tzurot/common-types/constants/timing';
import { stubRouteResolvers } from '../../test/shared-route-test-utils.js';

// Create mock BullMQ queue
const createMockQueue = () => ({
  add: vi.fn(),
  getJob: vi.fn(),
  getWaitingCount: vi.fn().mockResolvedValue(0),
  getActiveCount: vi.fn().mockResolvedValue(0),
  getCompletedCount: vi.fn().mockResolvedValue(0),
  getFailedCount: vi.fn().mockResolvedValue(0),
});

// Create mock QueueEvents
const createMockQueueEvents = () => ({
  on: vi.fn(),
  off: vi.fn(),
});

const createMockPrisma = () =>
  ({
    adminSettings: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
    personality: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
    channelSettings: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
    user: {
      findFirst: vi.fn().mockResolvedValue(null),
    },
  }) as unknown as PrismaClient;

describe('POST /api/internal/ai/transcribe', () => {
  let app: Express;
  let aiQueue: ReturnType<typeof createMockQueue>;
  let queueEvents: ReturnType<typeof createMockQueueEvents>;
  let prisma: PrismaClient;

  beforeEach(() => {
    vi.clearAllMocks();

    aiQueue = createMockQueue();
    queueEvents = createMockQueueEvents();
    prisma = createMockPrisma();

    app = express();
    app.use(express.json());
    app.post(
      '/transcribe',
      handleAiTranscribe({
        ...stubRouteResolvers(),
        cascadeResolver: new ConfigCascadeResolver(prisma, { enableCleanup: false }),
        prisma,
        aiQueue: aiQueue as unknown as Queue,
        queueEvents: queueEvents as unknown as QueueEvents,
      })
    );
  });

  it('should create transcription job and return job ID', async () => {
    const mockJob = {
      id: 'audio-req-123',
    } as Job;
    aiQueue.add.mockResolvedValue(mockJob);

    const response = await request(app)
      .post('/transcribe')
      .send({
        attachments: [
          {
            url: 'https://example.com/audio.ogg',
            contentType: 'audio/ogg',
            name: 'audio.ogg',
          },
        ],
      });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      jobId: 'audio-req-123',
      status: JobStatus.Queued,
    });
    expect(aiQueue.add).toHaveBeenCalled();
  });

  it('should reject request without attachments', async () => {
    const response = await request(app).post('/transcribe').send({});

    expect(response.status).toBe(400);
    expect(response.body.error).toBeDefined();
  });

  it('should pass userId to job data when provided', async () => {
    const mockJob = {
      id: 'audio-req-456',
    } as Job;
    aiQueue.add.mockResolvedValue(mockJob);

    await request(app)
      .post('/transcribe')
      .send({
        attachments: [
          {
            url: 'https://example.com/audio.ogg',
            contentType: 'audio/ogg',
          },
        ],
        userId: '123456789',
      });

    expect(aiQueue.add).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        context: expect.objectContaining({
          userId: '123456789',
        }),
      }),
      expect.any(Object)
    );
  });

  it('should default userId to system when not provided', async () => {
    const mockJob = {
      id: 'audio-req-789',
    } as Job;
    aiQueue.add.mockResolvedValue(mockJob);

    await request(app)
      .post('/transcribe')
      .send({
        attachments: [
          {
            url: 'https://example.com/audio.ogg',
            contentType: 'audio/ogg',
          },
        ],
      });

    expect(aiQueue.add).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        context: expect.objectContaining({
          userId: 'system',
        }),
      }),
      expect.any(Object)
    );
  });

  it('forwards isVoiceMessage from the request into the transcription job', async () => {
    const mockJob = {
      id: 'audio-req-webm',
    } as Job;
    aiQueue.add.mockResolvedValue(mockJob);

    await request(app)
      .post('/transcribe')
      .send({
        attachments: [
          {
            url: 'https://example.com/voice-message.ogg',
            contentType: 'video/webm',
            name: 'voice-message.ogg',
            isVoiceMessage: true,
          },
        ],
      });

    expect(aiQueue.add).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        attachment: expect.objectContaining({
          isVoiceMessage: true,
        }),
      }),
      expect.any(Object)
    );
  });

  it('forwards enforceQuota: true into jobData and omits it when absent or false', async () => {
    const audio = [{ url: 'https://example.com/audio.ogg', contentType: 'audio/ogg' }];
    aiQueue.add.mockResolvedValue({ id: 'audio-req-quota' } as Job);

    await request(app)
      .post('/transcribe')
      .send({ attachments: audio, userId: '123456789', enforceQuota: true });

    expect(aiQueue.add).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ enforceQuota: true }),
      expect.any(Object)
    );

    aiQueue.add.mockClear();
    await request(app).post('/transcribe').send({ attachments: audio, userId: '123456789' });

    const omittedJobData = aiQueue.add.mock.calls[0][1] as Record<string, unknown>;
    expect(omittedJobData).not.toHaveProperty('enforceQuota');

    aiQueue.add.mockClear();
    await request(app)
      .post('/transcribe')
      .send({ attachments: audio, userId: '123456789', enforceQuota: false });

    const falseJobData = aiQueue.add.mock.calls[0][1] as Record<string, unknown>;
    expect(falseJobData).not.toHaveProperty('enforceQuota');
  });

  describe('?wait=true → footerStyle resolution', () => {
    const audioAttachments = [
      { url: 'https://example.com/audio.ogg', contentType: 'audio/ogg', name: 'audio.ogg' },
    ];

    const buildJob = () => {
      const job = {
        id: 'audio-req-w',
        waitUntilFinished: vi.fn().mockResolvedValue({
          requestId: 'req-w',
          success: true,
          content: 'Hello there',
          provider: 'mistral',
          attachmentUrl: audioAttachments[0].url,
          attachmentName: audioAttachments[0].name,
        }),
        remove: vi.fn().mockResolvedValue(undefined),
      } as unknown as Job;
      aiQueue.add.mockResolvedValue(job);
      return job;
    };

    it('returns the stored footerStyle for the user', async () => {
      buildJob();
      (prisma.user.findFirst as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        configDefaults: { footerStyle: 'words' },
      });

      const response = await request(app)
        .post('/transcribe?wait=true')
        .send({ attachments: audioAttachments, userId: '111222333' });

      expect(response.status).toBe(200);
      expect(response.body.result.footerStyle).toBe('words');
      expect(prisma.user.findFirst).toHaveBeenCalledWith({
        where: { discordId: '111222333' },
        select: expect.objectContaining({ configDefaults: true }),
      });
    });

    it('maps a stored legacy showModelFooter false to footerStyle off', async () => {
      buildJob();
      (prisma.user.findFirst as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        configDefaults: { showModelFooter: false },
      });

      const response = await request(app)
        .post('/transcribe?wait=true')
        .send({ attachments: audioAttachments, userId: '111222333' });

      expect(response.body.result.footerStyle).toBe('off');
    });

    it('returns the default footerStyle when no user row matches the Discord ID (hardcoded fallback)', async () => {
      buildJob();
      // findFirst returning null → no user row found; falls back to default (true)
      (prisma.user.findFirst as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null);

      const response = await request(app)
        .post('/transcribe?wait=true')
        .send({ attachments: audioAttachments, userId: '111222333' });

      expect(response.body.result.footerStyle).toBe('compact');
    });

    it('returns the default footerStyle for system userId without touching prisma.user', async () => {
      buildJob();

      const response = await request(app)
        .post('/transcribe?wait=true')
        .send({ attachments: audioAttachments }); // no userId → defaults to 'system'

      expect(response.body.result.footerStyle).toBe('compact');
      expect(prisma.user.findFirst).not.toHaveBeenCalled();
    });

    it('honors admin-default footerStyle when user has no override', async () => {
      buildJob();
      (prisma.adminSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        configDefaults: { footerStyle: 'off' },
      });

      const response = await request(app)
        .post('/transcribe?wait=true')
        .send({ attachments: audioAttachments, userId: '111222333' });

      expect(response.status).toBe(200);
      expect(response.body.result.footerStyle).toBe('off');
    });

    it('honors channel-tier footerStyle for the passed channelId when user has no override', async () => {
      buildJob();
      (prisma.channelSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        configOverrides: { footerStyle: 'off' },
      });

      const response = await request(app)
        .post('/transcribe?wait=true')
        .send({ attachments: audioAttachments, userId: '111222333', channelId: 'chan-999' });

      expect(response.status).toBe(200);
      expect(response.body.result.footerStyle).toBe('off');
      expect(prisma.channelSettings.findUnique).toHaveBeenCalledWith({
        where: { channelId: 'chan-999' },
        select: { configOverrides: true },
      });
      expect(aiQueue.add).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          context: expect.objectContaining({ channelId: 'chan-999' }),
        }),
        expect.any(Object)
      );
    });

    it('applies cascade precedence: user-default > channel > admin', async () => {
      buildJob();
      (prisma.adminSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        configDefaults: { footerStyle: 'off' },
      });
      (prisma.channelSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        configOverrides: { footerStyle: 'off' },
      });
      (prisma.user.findFirst as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        configDefaults: { footerStyle: 'words' },
      });

      const userWins = await request(app)
        .post('/transcribe?wait=true')
        .send({ attachments: audioAttachments, userId: '111222333', channelId: 'chan-1' });
      expect(userWins.body.result.footerStyle).toBe('words');

      buildJob();
      (prisma.adminSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        configDefaults: { footerStyle: 'off' },
      });
      (prisma.channelSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        configOverrides: { footerStyle: 'words' },
      });
      (prisma.user.findFirst as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null);

      const channelWins = await request(app)
        .post('/transcribe?wait=true')
        .send({ attachments: audioAttachments, userId: '444555666', channelId: 'chan-2' });
      expect(channelWins.body.result.footerStyle).toBe('words');
    });

    it('honors admin-default and channel-tier for omitted/system userId without querying prisma.user', async () => {
      buildJob();
      (prisma.adminSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        configDefaults: { footerStyle: 'off' },
      });

      const adminResp = await request(app)
        .post('/transcribe?wait=true')
        .send({ attachments: audioAttachments });
      expect(adminResp.body.result.footerStyle).toBe('off');
      expect(prisma.user.findFirst).not.toHaveBeenCalled();

      buildJob();
      (prisma.adminSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        configDefaults: { footerStyle: 'compact' },
      });
      (prisma.channelSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        configOverrides: { footerStyle: 'words' },
      });

      const systemChanResp = await request(app)
        .post('/transcribe?wait=true')
        .send({ attachments: audioAttachments, userId: 'system', channelId: 'chan-sys' });
      expect(systemChanResp.body.result.footerStyle).toBe('words');
      expect(prisma.user.findFirst).not.toHaveBeenCalled();
    });

    it('fails open to the default footerStyle on DB error (preserves footer rendering)', async () => {
      buildJob();
      (prisma.user.findFirst as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
        new Error('connection refused')
      );

      const response = await request(app)
        .post('/transcribe?wait=true')
        .send({ attachments: audioAttachments, userId: '111222333' });

      expect(response.body.result.footerStyle).toBe('compact');
    });

    it('fails open to the default footerStyle if cascadeResolver.resolveOverrides rejects', async () => {
      const rejectingApp = express();
      rejectingApp.use(express.json());
      const resolvers = stubRouteResolvers();
      (
        resolvers.cascadeResolver.resolveOverrides as ReturnType<typeof vi.fn>
      ).mockRejectedValueOnce(new Error('resolver exploded'));
      rejectingApp.post(
        '/transcribe',
        handleAiTranscribe({
          ...resolvers,
          prisma,
          aiQueue: aiQueue as unknown as Queue,
          queueEvents: queueEvents as unknown as QueueEvents,
        })
      );
      buildJob();

      const response = await request(rejectingApp)
        .post('/transcribe?wait=true')
        .send({ attachments: audioAttachments, userId: '111222333', channelId: 'chan-err' });

      expect(response.status).toBe(200);
      expect(response.body.result.footerStyle).toBe('compact');
    });

    it('does NOT resolve footerStyle on the async-polling path (?wait=false)', async () => {
      // The non-wait branch returns the job ID for later polling and skips
      // the user-preference resolution. A polling caller receives no
      // footerStyle field on the result; bot-client (the sole caller
      // today) always uses ?wait=true, but pinning this contract prevents
      // a future refactor from silently making the toggle inconsistent
      // across the two response shapes.
      buildJob();

      const response = await request(app)
        .post('/transcribe') // ?wait=false (the default)
        .send({ attachments: audioAttachments, userId: '111222333' });

      // Non-wait response is the queued-job envelope, not a full transcript.
      expect(response.body.status).toBe('queued');
      expect(response.body.result).toBeUndefined();
      // Critically: Prisma is never consulted on this path.
      expect(prisma.user.findFirst).not.toHaveBeenCalled();
      expect(prisma.adminSettings.findUnique).not.toHaveBeenCalled();
      expect(prisma.channelSettings.findUnique).not.toHaveBeenCalled();
    });

    it('passes removeOnComplete bounded by VOICE_TRANSCRIPT_TTL and COMPLETED_HISTORY_LIMIT on aiQueue.add', async () => {
      buildJob();

      await request(app).post('/transcribe').send({ attachments: audioAttachments });

      expect(aiQueue.add).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Object),
        expect.objectContaining({
          removeOnComplete: {
            age: INTERVALS.VOICE_TRANSCRIPT_TTL,
            count: QUEUE_CONFIG.COMPLETED_HISTORY_LIMIT,
          },
        })
      );
      expect(INTERVALS.VOICE_TRANSCRIPT_TTL).toBe(3600);
    });

    it('calls job.remove() after ?wait=true completes successfully', async () => {
      const job = buildJob();

      const response = await request(app)
        .post('/transcribe?wait=true')
        .send({ attachments: audioAttachments, userId: '111222333' });

      expect(response.status).toBe(200);
      expect(job.remove).toHaveBeenCalledTimes(1);
    });

    it('calls job.remove() after ?wait=true fails', async () => {
      const job = buildJob();
      vi.mocked(job.waitUntilFinished).mockRejectedValueOnce(new Error('timed out'));

      const response = await request(app)
        .post('/transcribe?wait=true')
        .send({ attachments: audioAttachments, userId: '111222333' });

      expect(response.status).toBe(500);
      expect(job.remove).toHaveBeenCalledTimes(1);
    });

    it('swallows job.remove() rejection without failing the HTTP response', async () => {
      const job = buildJob();
      vi.mocked(job.remove).mockRejectedValueOnce(new Error('already removed'));

      const response = await request(app)
        .post('/transcribe?wait=true')
        .send({ attachments: audioAttachments, userId: '111222333' });

      expect(response.status).toBe(200);
      expect(job.remove).toHaveBeenCalledTimes(1);
    });
  });
});
