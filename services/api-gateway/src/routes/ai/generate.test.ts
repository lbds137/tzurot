/**
 * Generate Route Tests
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';
import { handleAiGenerate } from './generate.js';
import { COALESCING } from '@tzurot/common-types/constants/message';
import { JobStatus, JOB_PREFIXES } from '@tzurot/common-types/constants/queue';
import { AiGenerateResponseSchema } from '@tzurot/common-types/schemas/api/ai';
import { rerollContextSchema } from '@tzurot/common-types/types/schemas/personality';
import type { RouteDeps } from '../routeDeps.js';
import { stubRouteResolvers } from '../../test/shared-route-test-utils.js';

// Only isBotOwner is stubbed; every export of the module is listed so a new
// export cannot pass through unnoticed.
const mockIsBotOwner = vi.hoisted(() => vi.fn<(discordId: string) => boolean>(() => false));

vi.mock('@tzurot/common-types/utils/ownerMiddleware', () => ({
  asIsAdmin: vi.fn(),
  isBotOwner: mockIsBotOwner,
  requireBotOwner: vi.fn(),
}));

// Mock dependencies. The dedup cache is one stable object across calls so the
// suite can assert on it (and on its ordering against createJobChain).
const mockDedupCache = vi.hoisted(() => ({
  reserve: vi.fn(),
  release: vi.fn(),
}));

vi.mock('../../utils/deduplicationCache.js', () => ({
  getDeduplicationCache: vi.fn(() => mockDedupCache),
}));

vi.mock('../../utils/jobChainOrchestrator.js', () => ({
  createJobChain: vi.fn().mockResolvedValue('llm-req-123'),
}));

// `sendContractSuccess` is wrapped (delegating to the real one by default) so a
// single test can make a POST-enqueue statement throw. Nothing else in the
// module is stubbed.
vi.mock('../../utils/responseHelpers.js', async () => {
  const actual = await vi.importActual<typeof import('../../utils/responseHelpers.js')>(
    '../../utils/responseHelpers.js'
  );
  return { ...actual, sendContractSuccess: vi.fn(actual.sendContractSuccess) };
});

const { createJobChain } = await import('../../utils/jobChainOrchestrator.js');
const mockCreateJobChain = vi.mocked(createJobChain);
const { sendContractSuccess } = await import('../../utils/responseHelpers.js');
const mockSendContractSuccess = vi.mocked(sendContractSuccess);

/** A body that passes validation and reaches the reserve→enqueue seam. */
const validBody = {
  personality: {
    id: 'personality-123',
    name: 'TestBot',
    displayName: 'Test Bot',
    slug: 'test-bot',
    ownerId: 'owner-uuid-test',
    systemPrompt: 'You are a helpful assistant',
    model: 'anthropic/claude-sonnet-4.5',
    provider: 'openrouter',
    temperature: 0.7,
    maxTokens: 4096,
    contextWindowTokens: 200000,
    characterInfo: 'A helpful assistant',
    personalityTraits: 'Friendly and knowledgeable',
  },
  message: 'Hello!',
  context: {
    kind: 'envelope' as const,
    rawAssemblyInputs: { rawMessageContent: 'hello' },
    userId: 'user-123',
    channelId: 'channel-123',
  },
};

describe('POST /api/internal/ai/generate', () => {
  let app: Express;

  beforeEach(() => {
    vi.clearAllMocks();
    mockDedupCache.reserve.mockResolvedValue({ kind: 'reserved' });
    mockDedupCache.release.mockResolvedValue(undefined);
    mockCreateJobChain.mockResolvedValue('llm-req-123');
    mockIsBotOwner.mockReturnValue(false);

    // Create Express app with generate router
    app = express();
    app.use(express.json());
    // handleAiGenerate reads only `deps.llmConfigResolver` (optional). With an
    // empty stub it's undefined, so createJobChain (mocked here) is invoked with
    // no resolver and falls back to the seed personality — exercising the
    // back-compat path. `{} as unknown as RouteDeps` is clearer than `as never`.
    app.post('/generate', handleAiGenerate({ ...stubRouteResolvers() } as unknown as RouteDeps));
  });

  it('should create a job and return 202 Accepted', async () => {
    const response = await request(app)
      .post('/generate')
      .send({
        personality: {
          id: 'personality-123',
          name: 'TestBot',
          displayName: 'Test Bot',
          slug: 'test-bot',
          ownerId: 'owner-uuid-test',
          systemPrompt: 'You are a helpful assistant',
          model: 'anthropic/claude-sonnet-4.5',
          provider: 'openrouter',
          temperature: 0.7,
          maxTokens: 4096,
          contextWindowTokens: 200000,
          characterInfo: 'A helpful assistant',
          personalityTraits: 'Friendly and knowledgeable',
        },
        message: 'Hello!',
        context: {
          kind: 'envelope' as const,
          rawAssemblyInputs: { rawMessageContent: 'hello' },
          userId: 'user-123',
          channelId: 'channel-123',
        },
      });

    expect(response.status).toBe(202);
    expect(response.body).toMatchObject({
      jobId: 'llm-req-123',
      status: JobStatus.Queued,
      duplicate: false,
    });
    expect(AiGenerateResponseSchema.safeParse(response.body).success).toBe(true);
    expect(response.body.requestId).toBeDefined();
  });

  it('does not forward legacy userApiKey to createJobChain', async () => {
    const response = await request(app)
      .post('/generate')
      .send({ ...validBody, userApiKey: 'sk-should-not-forward' });

    expect(response.status).toBe(202);
    expect(mockCreateJobChain).toHaveBeenCalledTimes(1);
    expect(Object.hasOwn(mockCreateJobChain.mock.calls[0]?.[0] ?? {}, 'userApiKey')).toBe(false);
  });

  it('should reject invalid request body', async () => {
    const response = await request(app).post('/generate').send({
      // Missing required fields
      message: 'Hello!',
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toBeDefined();
    // A rejected request must not burn a reservation: the window is keyed by
    // content, so reserving for a 400 would suppress the user's corrected
    // resend. Correct by inspection today; this makes a regression go red.
    expect(mockDedupCache.reserve).not.toHaveBeenCalled();
  });

  it("rejects a context without kind:'envelope' with a clean 400 (legacy tolerance retired)", async () => {
    // The HTTP schema keeps kind optional for construction-site ergonomics;
    // the route's narrowing guard is what turns an absent discriminant into
    // a 400 instead of an opaque enqueue failure at the job schema.
    const response = await request(app)
      .post('/generate')
      .send({
        personality: {
          id: 'personality-123',
          name: 'TestBot',
          displayName: 'Test Bot',
          slug: 'test-bot',
          ownerId: 'owner-uuid-test',
          systemPrompt: 'You are a helpful assistant',
          model: 'anthropic/claude-sonnet-4.5',
          provider: 'openrouter',
          temperature: 0.7,
          maxTokens: 4096,
          contextWindowTokens: 200000,
          characterInfo: 'A helpful assistant',
          personalityTraits: 'Friendly and knowledgeable',
        },
        message: 'Hello!',
        context: {
          userId: 'user-123',
          channelId: 'channel-123',
        },
      });

    expect(response.status).toBe(400);
    expect(response.body.message).toMatch(/envelope/);
    // Same short-circuit as the schema-validation case above: the envelope
    // guard sits BEFORE reserve(), so a rejected payload leaves the window free.
    expect(mockDedupCache.reserve).not.toHaveBeenCalled();
  });

  describe('deduplication reservation', () => {
    it('reserves BEFORE the job chain is enqueued', async () => {
      const response = await request(app).post('/generate').send(validBody);

      expect(response.status).toBe(202);
      // Ordering, not mere presence: the pre-fix code enqueued first and cached
      // after, so "both were called" would pass on the bug this guards.
      expect(mockDedupCache.reserve.mock.invocationCallOrder[0]).toBeLessThan(
        mockCreateJobChain.mock.invocationCallOrder[0] as number
      );
    });

    it('reserves under the same job id the chain will use', async () => {
      const response = await request(app).post('/generate').send(validBody);

      const [, reservedRequestId, reservedJobId] = mockDedupCache.reserve.mock.calls[0] as [
        unknown,
        string,
        string,
      ];
      expect(reservedRequestId).toBe(response.body.requestId);
      // Against the source constant, not a re-typed literal: hardcoding 'llm-'
      // here would assert the test's assumption equals itself. The literal wire
      // form is pinned once, in jobChainOrchestrator.test.ts.
      expect(reservedJobId).toBe(
        `${JOB_PREFIXES.LLM_GENERATION}${response.body.requestId as string}`
      );
    });

    it('releases under the SAME job id it reserved, so the delete can prove ownership', async () => {
      // release() compare-and-deletes on this id. If the route passed a
      // different one, the delete would silently no-op and the reservation
      // would block the client's retry for the full window.
      mockCreateJobChain.mockRejectedValue(new Error('queue down'));

      await request(app).post('/generate').send(validBody);

      const reservedJobId = (mockDedupCache.reserve.mock.calls[0] as [unknown, string, string])[2];
      expect(mockDedupCache.release.mock.calls[0]?.[1]).toBe(reservedJobId);
    });

    it('returns 503 and enqueues nothing when the reservation throws', async () => {
      mockDedupCache.reserve.mockRejectedValue(new Error('Redis connection lost'));

      const response = await request(app).post('/generate').send(validBody);

      expect(response.status).toBe(503);
      expect(mockCreateJobChain).not.toHaveBeenCalled();
    });

    it('returns the cached job without enqueueing on a duplicate', async () => {
      mockDedupCache.reserve.mockResolvedValue({
        kind: 'duplicate',
        cached: {
          requestId: 'req-existing',
          jobId: 'llm-req-existing',
          timestamp: Date.now(),
          expiresAt: Date.now() + 5000,
        },
      });

      const response = await request(app).post('/generate').send(validBody);

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        jobId: 'llm-req-existing',
        requestId: 'req-existing',
        status: JobStatus.Queued,
        duplicate: true,
      });
      expect(AiGenerateResponseSchema.safeParse(response.body).success).toBe(true);
      expect(mockCreateJobChain).not.toHaveBeenCalled();
    });

    it('releases the reservation when the enqueue fails', async () => {
      mockCreateJobChain.mockRejectedValue(new Error('queue down'));

      await request(app).post('/generate').send(validBody);

      expect(mockDedupCache.release).toHaveBeenCalledTimes(1);
    });

    it('does NOT release when a statement after a successful enqueue throws', async () => {
      // The job genuinely exists at this point, so dropping its reservation
      // would let a concurrent duplicate enqueue a second real job — a
      // narrower version of the race the reservation closes. Pins that the
      // try/catch is scoped to createJobChain and not to the success path.
      mockSendContractSuccess.mockImplementationOnce(() => {
        throw new Error('serialization blew up after the job was queued');
      });

      await request(app).post('/generate').send(validBody);

      expect(mockCreateJobChain).toHaveBeenCalledTimes(1);
      expect(mockDedupCache.release).not.toHaveBeenCalled();
    });
  });

  describe('reroll payer', () => {
    // Parsed through the real schema so the fixture cannot drift from the wire shape.
    const rerollFor = (payerUserId: string) =>
      rerollContextSchema.parse({ rowId: 'row-1', attemptId: 'attempt-1', payerUserId });

    it('accepts a reroll paid by the turn author', async () => {
      const reroll = rerollFor('user-123');
      const response = await request(app)
        .post('/generate')
        .send({ ...validBody, context: { ...validBody.context, reroll } });

      expect(response.status).toBe(202);
      expect(mockCreateJobChain).toHaveBeenCalledWith(
        expect.objectContaining({ context: expect.objectContaining({ reroll }) })
      );
      expect(mockIsBotOwner).not.toHaveBeenCalled();
    });

    it('accepts a reroll paid by the bot owner who is not the author', async () => {
      mockIsBotOwner.mockReturnValue(true);
      const reroll = rerollFor('owner-789');
      const response = await request(app)
        .post('/generate')
        .send({ ...validBody, context: { ...validBody.context, reroll } });

      expect(response.status).toBe(202);
      expect(mockIsBotOwner).toHaveBeenCalledWith('owner-789');
      expect(mockIsBotOwner).not.toHaveBeenCalledWith('user-123');
    });

    it('refuses a reroll paid by a third party before reserving or enqueueing', async () => {
      const reroll = rerollFor('stranger-000');
      const response = await request(app)
        .post('/generate')
        .send({ ...validBody, context: { ...validBody.context, reroll } });

      expect(response.status).toBe(403);
      expect(response.body.message).toBe(
        'Reroll payer must be the message author or the bot owner'
      );
      expect(mockDedupCache.reserve).not.toHaveBeenCalled();
      expect(mockCreateJobChain).not.toHaveBeenCalled();
    });

    it('does not consult the owner check for a request without a reroll', async () => {
      const response = await request(app).post('/generate').send(validBody);

      expect(response.status).toBe(202);
      expect(mockIsBotOwner).not.toHaveBeenCalled();
    });
  });

  describe('coalesced skippedMessages passthrough', () => {
    it('validates and forwards non-empty skippedMessages to createJobChain and normalizes an empty array to undefined', async () => {
      const skipped = [
        { messageId: 'msg-1', authorId: 'user-1' },
        { messageId: 'msg-2', authorId: 'user-2' },
      ];
      const response = await request(app)
        .post('/generate')
        .send({
          ...validBody,
          context: {
            ...validBody.context,
            skippedMessages: skipped,
          },
        });

      expect(response.status).toBe(202);
      expect(mockCreateJobChain).toHaveBeenCalledWith(
        expect.objectContaining({
          context: expect.objectContaining({
            skippedMessages: skipped,
          }),
        })
      );

      mockCreateJobChain.mockClear();
      const emptyResponse = await request(app)
        .post('/generate')
        .send({
          ...validBody,
          context: {
            ...validBody.context,
            skippedMessages: [],
          },
        });
      expect(emptyResponse.status).toBe(202);
      const passedContext = mockCreateJobChain.mock.calls[0]?.[0]?.context;
      expect(passedContext?.skippedMessages).toBeUndefined();
    });

    it('carries the turn mode and each skipped entry its own mode into the job context', async () => {
      const turnMode = { usesPast: true, leavesTrace: true, knowsYou: true };
      const skipped = [
        {
          messageId: 'msg-1',
          authorId: 'user-1',
          turnMode: { usesPast: false, leavesTrace: true, knowsYou: true },
        },
        {
          messageId: 'msg-2',
          authorId: 'user-2',
          turnMode: { usesPast: true, leavesTrace: false, knowsYou: true },
        },
      ];

      const response = await request(app)
        .post('/generate')
        .send({
          ...validBody,
          context: { ...validBody.context, turnMode, skippedMessages: skipped },
        });

      expect(response.status).toBe(202);
      const passedContext = mockCreateJobChain.mock.calls[0]?.[0]?.context;
      expect(passedContext?.turnMode).toEqual(turnMode);
      expect(passedContext?.skippedMessages).toEqual(skipped);
    });

    it('rejects skippedMessages exceeding COALESCING.MAX_SKIPPED_MESSAGES with 400', async () => {
      const overCap = Array.from({ length: COALESCING.MAX_SKIPPED_MESSAGES + 1 }, (_, i) => ({
        messageId: `msg-${i}`,
        authorId: `user-${i}`,
      }));

      const response = await request(app)
        .post('/generate')
        .send({
          ...validBody,
          context: {
            ...validBody.context,
            skippedMessages: overCap,
          },
        });

      expect(response.status).toBe(400);
      expect(mockCreateJobChain).not.toHaveBeenCalled();
    });
  });
});
