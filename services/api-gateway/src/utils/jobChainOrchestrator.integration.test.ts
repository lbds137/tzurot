/**
 * Integration test: BullMQ FlowProducer parent-child failure handling over REAL Redis.
 *
 * Proves against live BullMQ (FlowProducer + Queue + Worker):
 *  1. Control (unfixed shape): a child job added WITHOUT a failure option that throws
 *     leaves its parent parked in `waiting-children` indefinitely, and removing the
 *     failed child later (the `removeOnFail: { count: 50 }` eviction path) releases
 *     that stale parent to run.
 *  2. Fixed `createJobChain` (single failing child): audio and image preprocessing
 *     children fail → parent LLM job is released immediately (never parks in
 *     `waiting-children`), runs to completion, and exposes the failed child via
 *     `job.getIgnoredChildrenFailures()`.
 *  3. Fixed `createJobChain` (partial sibling failure): with both audio and image
 *     children, when one fails while its sibling is still active, the parent STAYS
 *     in `waiting-children` until the healthy sibling completes, then releases
 *     immediately (ruling out `continueParentOnFailure`, which would fire early).
 *  4. Fixed `createJobChain` (referenced-message child): a failing preprocessing
 *     child from `rawReferencedMessages` also releases the parent immediately.
 *
 * Requires: `podman start tzurot-redis` (REDIS_URL resolved per lane by
 * `vitest.integration.config.ts`). Run via `pnpm test:integration`.
 */

import { randomUUID } from 'node:crypto';
import { FlowProducer, Queue, Worker, type FlowJob, type Job } from 'bullmq';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONTENT_TYPES } from '@tzurot/common-types/constants/media';
import { JobType } from '@tzurot/common-types/constants/queue';
import type { JobContext, ResponseDestination } from '@tzurot/common-types/types/jobs';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import {
  generatePersonalityUuid,
  generateUserUuid,
} from '@tzurot/common-types/utils/deterministicUuid';
import { createBullMQRedisConfig, parseRedisUrl } from '@tzurot/common-types/utils/redis';

const TEST_QUEUE_NAME = `test-job-chain-${randomUUID()}`;

const flowHolder = vi.hoisted(() => ({
  instance: undefined as FlowProducer | undefined,
}));

// Hand createJobChain a real FlowProducer connected to the ephemeral test queue
// without instantiating queue.ts's module-level production singletons.
vi.mock('../queue.js', () => ({
  flowProducer: {
    add: (...args: Parameters<FlowProducer['add']>) => {
      if (flowHolder.instance === undefined) {
        throw new Error('Test FlowProducer was not initialized in beforeAll');
      }
      return flowHolder.instance.add(...args);
    },
  },
}));

vi.mock('@tzurot/common-types/config/config', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/config/config')>(
    '@tzurot/common-types/config/config'
  );
  return {
    ...actual,
    getConfig: () => ({ QUEUE_NAME: TEST_QUEUE_NAME }),
  };
});

import { createJobChain } from './jobChainOrchestrator.js';

const PERSONALITY: LoadedPersonality = {
  id: generatePersonalityUuid('flow-itest-bot'),
  name: 'FlowItestBot',
  displayName: 'Flow Itest Bot',
  slug: 'flow-itest-bot',
  ownerId: generateUserUuid('flow-itest-owner'),
  systemPrompt: 'Test prompt',
  model: 'test-model',
  provider: 'openrouter',
  temperature: 0.7,
  maxTokens: 1000,
  contextWindowTokens: 4096,
  characterInfo: 'Test character',
  personalityTraits: 'Test traits',
  voiceEnabled: false,
};

const RESPONSE_DESTINATION: ResponseDestination = {
  type: 'discord',
  channelId: 'flow-itest-channel',
};

const POLL_OPTS = { timeout: 5_000, interval: 25 } as const;

type JobHandler = (job: Job) => Promise<unknown>;

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolveFn!: () => void;
  const promise = new Promise<void>(resolve => {
    resolveFn = resolve;
  });
  return { promise, resolve: resolveFn };
}

describe('jobChainOrchestrator BullMQ flow failure handling (real Redis)', () => {
  let flowProducer: FlowProducer | undefined;
  let queue: Queue | undefined;
  let worker: Worker | undefined;
  let activeHandler: JobHandler = () => Promise.resolve({ ok: true });

  function getQueue(): Queue {
    if (queue === undefined) {
      throw new Error('Queue was not initialized in beforeAll');
    }
    return queue;
  }

  function getFlowProducer(): FlowProducer {
    if (flowProducer === undefined) {
      throw new Error('FlowProducer was not initialized in beforeAll');
    }
    return flowProducer;
  }

  beforeAll(async () => {
    const redisUrl = process.env.REDIS_URL ?? '';
    if (redisUrl.length === 0) {
      throw new Error('REDIS_URL is unset — vitest.integration.config.ts must resolve it.');
    }
    const connection = createBullMQRedisConfig(parseRedisUrl(redisUrl));

    flowProducer = new FlowProducer({ connection });
    flowHolder.instance = flowProducer;
    queue = new Queue(TEST_QUEUE_NAME, { connection });
    worker = new Worker(TEST_QUEUE_NAME, async job => activeHandler(job), {
      connection,
      concurrency: 4,
    });
    await worker.waitUntilReady();
  });

  beforeEach(() => {
    activeHandler = () => Promise.resolve({ ok: true });
  });

  afterAll(async () => {
    if (worker !== undefined) {
      await worker.close();
    }
    if (flowProducer !== undefined) {
      await flowProducer.close();
      flowHolder.instance = undefined;
    }
    if (queue !== undefined) {
      try {
        await queue.obliterate({ force: true });
      } finally {
        await queue.close();
      }
    }
  });

  it('control: without a child failure option, a failing child parks the parent in waiting-children until child removal releases it late', async () => {
    const parentId = `ctrl-parent-${randomUUID()}`;
    const childId = `ctrl-child-${randomUUID()}`;
    const fenceId = `ctrl-fence-${randomUUID()}`;
    const executedIds: string[] = [];

    activeHandler = job => {
      if (job.id !== undefined) {
        executedIds.push(job.id);
      }
      if (job.id === childId) {
        return Promise.reject(new Error('simulated child hard failure'));
      }
      return Promise.resolve({ handled: job.id });
    };

    const unfixedFlow: FlowJob = {
      name: JobType.LLMGeneration,
      queueName: TEST_QUEUE_NAME,
      data: { kind: 'control-parent' },
      opts: { jobId: parentId },
      children: [
        {
          name: JobType.AudioTranscription,
          queueName: TEST_QUEUE_NAME,
          data: { kind: 'control-child' },
          opts: { jobId: childId },
        },
      ],
    };

    await getFlowProducer().add(unfixedFlow);

    // Wait for the child to fail terminally.
    await expect
      .poll(async () => (await getQueue().getJob(childId))?.getState(), POLL_OPTS)
      .toBe('failed');

    // Run a fence job through the same worker to prove the wait list drained
    // without picking up the parent (no arbitrary sleeps).
    await getQueue().add('fence', { kind: 'fence' }, { jobId: fenceId });
    await expect
      .poll(async () => (await getQueue().getJob(fenceId))?.getState(), POLL_OPTS)
      .toBe('completed');

    const parkedParent = await getQueue().getJob(parentId);
    expect(await parkedParent?.getState()).toBe('waiting-children');
    expect(executedIds).not.toContain(parentId);

    // Removing the failed child (what BullMQ's removeOnFail count:50 eviction
    // does later) calls removeParentDependencyKey and releases the stale parent.
    const failedChild = await getQueue().getJob(childId);
    await failedChild?.remove();

    await expect
      .poll(async () => (await getQueue().getJob(parentId))?.getState(), POLL_OPTS)
      .toBe('completed');
    expect(executedIds).toContain(parentId);
  });

  it.each([
    {
      label: 'audio transcription',
      childName: JobType.AudioTranscription,
      attachment: {
        url: 'https://cdn.example/failing-voice.ogg',
        name: 'failing-voice.ogg',
        contentType: CONTENT_TYPES.AUDIO_OGG,
        size: 1024,
        isVoiceMessage: true,
      },
    },
    {
      label: 'image description',
      childName: JobType.ImageDescription,
      attachment: {
        url: 'https://cdn.example/failing-photo.png',
        name: 'failing-photo.png',
        contentType: CONTENT_TYPES.IMAGE_PNG,
        size: 2048,
      },
    },
  ])(
    'createJobChain releases the parent immediately when a direct $label child fails',
    async ({ childName, attachment }) => {
      const requestId = `req-${randomUUID()}`;
      const executedNames: string[] = [];
      let observedIgnoredFailures: Record<string, string> = {};

      activeHandler = async job => {
        executedNames.push(job.name);
        if (job.name === childName) {
          throw new Error(`${childName} Redis failure`);
        }
        if (job.name === JobType.LLMGeneration) {
          observedIgnoredFailures = await job.getIgnoredChildrenFailures();
        }
        return { ok: true };
      };

      const context: JobContext = {
        kind: 'envelope',
        userId: '900000000000000701',
        channelId: 'flow-itest-channel',
        attachments: [attachment],
        rawAssemblyInputs: { rawMessageContent: 'check this attachment' },
      };

      const parentJobId = await createJobChain({
        requestId,
        personality: PERSONALITY,
        message: 'check this attachment',
        context,
        responseDestination: RESPONSE_DESTINATION,
      });

      await expect
        .poll(async () => (await getQueue().getJob(parentJobId))?.getState(), POLL_OPTS)
        .toBe('completed');

      expect(executedNames).toEqual([childName, JobType.LLMGeneration]);
      const failureValues = Object.values(observedIgnoredFailures);
      expect(failureValues).toEqual([`${childName} Redis failure`]);
    }
  );

  it('createJobChain waits for a healthy sibling before releasing the parent when another child fails', async () => {
    const requestId = `req-mixed-${randomUUID()}`;
    const imageStarted = createDeferred();
    const releaseImage = createDeferred();
    let audioChildId: string | undefined;
    let parentStarted = false;
    let observedIgnoredFailures: Record<string, string> = {};

    activeHandler = async job => {
      if (job.name === JobType.AudioTranscription) {
        audioChildId = job.id;
        throw new Error('audio child failed');
      }
      if (job.name === JobType.ImageDescription) {
        imageStarted.resolve();
        await releaseImage.promise;
        return { ok: true };
      }
      if (job.name === JobType.LLMGeneration) {
        parentStarted = true;
        observedIgnoredFailures = await job.getIgnoredChildrenFailures();
        return { ok: true };
      }
      return { ok: true };
    };

    const context: JobContext = {
      kind: 'envelope',
      userId: '900000000000000702',
      channelId: 'flow-itest-channel',
      attachments: [
        {
          url: 'https://cdn.example/mixed-voice.ogg',
          name: 'mixed-voice.ogg',
          contentType: CONTENT_TYPES.AUDIO_OGG,
          size: 1024,
          isVoiceMessage: true,
        },
        {
          url: 'https://cdn.example/mixed-photo.png',
          name: 'mixed-photo.png',
          contentType: CONTENT_TYPES.IMAGE_PNG,
          size: 2048,
        },
      ],
      rawAssemblyInputs: { rawMessageContent: 'both attachments' },
    };

    const parentJobId = await createJobChain({
      requestId,
      personality: PERSONALITY,
      message: 'both attachments',
      context,
      responseDestination: RESPONSE_DESTINATION,
    });

    // Wait until audio has failed AND image is actively running.
    await imageStarted.promise;
    await expect
      .poll(
        async () =>
          audioChildId === undefined
            ? undefined
            : (await getQueue().getJob(audioChildId))?.getState(),
        POLL_OPTS
      )
      .toBe('failed');

    // Fence job confirms the worker would have picked up the parent if
    // continueParentOnFailure had released it early.
    const fenceId = `mixed-fence-${randomUUID()}`;
    await getQueue().add('fence', { kind: 'fence' }, { jobId: fenceId });
    await expect
      .poll(async () => (await getQueue().getJob(fenceId))?.getState(), POLL_OPTS)
      .toBe('completed');

    expect(parentStarted).toBe(false);
    expect(await (await getQueue().getJob(parentJobId))?.getState()).toBe('waiting-children');

    // Now let the healthy image child complete — the parent must release immediately.
    releaseImage.resolve();

    await expect
      .poll(async () => (await getQueue().getJob(parentJobId))?.getState(), POLL_OPTS)
      .toBe('completed');

    expect(parentStarted).toBe(true);
    expect(Object.values(observedIgnoredFailures)).toEqual(['audio child failed']);
  });

  it('createJobChain releases the parent immediately when a referenced-message child fails', async () => {
    const requestId = `req-ref-${randomUUID()}`;
    let observedIgnoredFailures: Record<string, string> = {};

    activeHandler = async job => {
      if (job.name === JobType.ImageDescription) {
        throw new Error('referenced image child failed');
      }
      if (job.name === JobType.LLMGeneration) {
        observedIgnoredFailures = await job.getIgnoredChildrenFailures();
      }
      return { ok: true };
    };

    const context: JobContext = {
      kind: 'envelope',
      userId: '900000000000000703',
      channelId: 'flow-itest-channel',
      rawAssemblyInputs: {
        rawMessageContent: 'look at what they posted',
        rawReferencedMessages: [
          {
            referenceNumber: 1,
            discordMessageId: '100000000000000010',
            discordUserId: '200000000000000010',
            authorUsername: 'ref-user',
            authorDisplayName: 'Ref User',
            content: 'here is a photo',
            embeds: '',
            timestamp: '2026-01-01T00:00:00.000Z',
            locationContext: 'Server > #channel',
            attachments: [
              {
                url: 'https://cdn.example/ref-failing-photo.png',
                name: 'ref-failing-photo.png',
                contentType: CONTENT_TYPES.IMAGE_PNG,
                size: 2048,
              },
            ],
          },
        ],
      },
    };

    const parentJobId = await createJobChain({
      requestId,
      personality: PERSONALITY,
      message: 'look at what they posted',
      context,
      responseDestination: RESPONSE_DESTINATION,
    });

    await expect
      .poll(async () => (await getQueue().getJob(parentJobId))?.getState(), POLL_OPTS)
      .toBe('completed');

    expect(Object.values(observedIgnoredFailures)).toEqual(['referenced image child failed']);
  });
});
