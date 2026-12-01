/**
 * Producer half of the api-gateway → ai-worker tts-regenerate contract.
 *
 * Runs the REAL `handleTtsRegenerate` route handler (real `addValidatedJob`,
 * real request validation, real job-payload assembly) against a fake queue and
 * snapshots the captured `queue.add` payload to a committed JSON fixture under
 * `@tzurot/test-utils` (`fixtures/contracts/tts-regenerate/`). `--update`
 * regenerates; CI COMPARES (strict). Drift in the route's job payload → CI
 * fails here.
 *
 * The consumer half (`tests/e2e/contracts/TtsRegenerate.contract.test.ts`)
 * reads the SAME fixture and validates it against the job's payload schema
 * (`ttsRegenerateJobDataSchema`). The job is enqueue-and-wait (the route
 * long-polls `waitUntilFinished`); the fake job resolves immediately so the
 * handler runs to completion, and the contract covers the enqueue half.
 */

import { describe, it, expect, vi } from 'vitest';
import { contractFixtureFile, stableFixtureJson } from '@tzurot/test-utils';
import type { Queue, QueueEvents } from 'bullmq';

// The requestId (and the jobId derived from it) is a random UUID; pin it so
// the committed fixture is byte-stable.
vi.mock('crypto', async () => {
  const actual = await vi.importActual<typeof import('crypto')>('crypto');
  return { ...actual, randomUUID: () => '00000000-0000-4000-8000-000000000001' };
});

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  };
});

import { handleTtsRegenerate } from './ttsRegenerate.js';
import type { RouteDeps } from '../routeDeps.js';

const CHANNEL_ID = '123456789012345671';
const MESSAGE_ID = '444444444444444471';
const CALLER_DISCORD_ID = '900000000000000091';
const PERSONALITY_ID = '8d4f2a88-0000-4000-8000-00000000f003';

describe('Contract producer: tts-regenerate job (real route output)', () => {
  it('captures the enqueued job payload as the committed contract fixture', async () => {
    const added: unknown[] = [];
    const aiQueue = {
      add: (name: string, data: unknown, opts?: unknown) => {
        added.push({ name, data, opts });
        return Promise.resolve({
          id: 'contract-job',
          waitUntilFinished: () => Promise.resolve({ status: 'skipped', success: true }),
        });
      },
    } as unknown as Queue;

    const deps = {
      prisma: {
        conversationHistory: {
          findFirst: vi.fn().mockResolvedValue({
            id: '8d4f2a88-0000-4000-8000-00000000f111',
            content: 'The edited voiced reply.',
            discordMessageId: [MESSAGE_ID],
            personaId: '8d4f2a88-0000-4000-8000-00000000f002',
            personalityId: PERSONALITY_ID,
            channelId: CHANNEL_ID,
            createdAt: new Date('2026-01-01T00:00:00.000Z'),
          }),
        },
        persona: {
          findFirst: vi.fn().mockResolvedValue({ owner: { discordId: CALLER_DISCORD_ID } }),
        },
        personality: {
          findFirst: vi
            .fn()
            .mockResolvedValue({ id: PERSONALITY_ID, voiceEnabled: true, slug: 'r-voice' }),
        },
      },
      aiQueue,
      queueEvents: {} as QueueEvents,
      cascadeResolver: {
        resolveOverrides: vi.fn().mockResolvedValue({ voiceResponseMode: 'always' }),
      },
    } as unknown as RouteDeps;

    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
      once: vi.fn(),
      off: vi.fn(),
      writableEnded: false,
    };
    await handleTtsRegenerate(deps)(
      {
        userId: CALLER_DISCORD_ID,
        body: { messageId: MESSAGE_ID, channelId: CHANNEL_ID },
        headers: {},
      } as never,
      res as never,
      vi.fn()
    );

    expect(added).toHaveLength(1);
    await expect(stableFixtureJson(added[0])).toMatchFileSnapshot(
      contractFixtureFile('tts-regenerate/batch.json')
    );
  });
});
