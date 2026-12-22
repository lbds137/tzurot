/**
 * Component test: POST /api/user/history/tts-regenerate over REAL PGLite.
 *
 * Pins the owner-scoped access gate (reused from historyEdit's resolveRequest
 * + findEditableRow over real data, not a mocked prisma), the voice gate
 * (personality flag + cascade Voice Response Mode), and the enqueue seam —
 * addValidatedJob is mocked so each test can assert the exact job payload
 * (the stored EDITED text, never client-sent) and the BullMQ jobId shape,
 * and drive waitUntilFinished's outcome: regenerated → 200 with the storage
 * key + slug, job-level skip → 200 skipped, rejected wait → 500 JOB_FAILED.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { Response } from 'express';
import { type PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { JobType, JOB_PREFIXES } from '@tzurot/common-types/constants/queue';
import type { TtsRegenerateResult } from '@tzurot/common-types/types/jobs';
import type { AuthenticatedRequest } from '../../types.js';
import type { RouteDeps } from '../routeDeps.js';

const OWNER_USER = '8d4f2a88-0000-4000-8000-00000000f001';
const OWNER_PERSONA = '8d4f2a88-0000-4000-8000-00000000f002';
const PERSONALITY_VOICED = '8d4f2a88-0000-4000-8000-00000000f003';
const PERSONALITY_UNVOICED = '8d4f2a88-0000-4000-8000-00000000f004';
const SYSTEM_PROMPT = '8d4f2a88-0000-4000-8000-00000000f005';
const OTHER_USER = '8d4f2a88-0000-4000-8000-00000000f006';
const OTHER_PERSONA = '8d4f2a88-0000-4000-8000-00000000f007';

const CHANNEL_ID = '123456789012345671';
const OWNER_DISCORD = '900000000000000091';
const OTHER_DISCORD = '900000000000000092';

const VOICED_REPLY_ID = '444444444444444471';
const UNVOICED_REPLY_ID = '444444444444444472';

const VOICED_ROW = '8d4f2a88-0000-4000-8000-00000000f111';
const UNVOICED_ROW = '8d4f2a88-0000-4000-8000-00000000f112';

const { mockAddValidatedJob, mockResolveOverrides, mockBotOwnerIds } = vi.hoisted(() => ({
  mockAddValidatedJob: vi.fn(),
  mockResolveOverrides: vi.fn(),
  // Discord ids treated as the bot owner; empty by default (per-test opt-in).
  mockBotOwnerIds: new Set<string>(),
}));

vi.mock('../../utils/validatedQueue.js', async () => {
  const actual = await vi.importActual<typeof import('../../utils/validatedQueue.js')>(
    '../../utils/validatedQueue.js'
  );
  return { ...actual, addValidatedJob: mockAddValidatedJob };
});

vi.mock('@tzurot/common-types/utils/ownerMiddleware', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/ownerMiddleware')>(
    '@tzurot/common-types/utils/ownerMiddleware'
  );
  return { ...actual, isBotOwner: (id: string) => mockBotOwnerIds.has(id) };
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

/** A fake BullMQ job whose waitUntilFinished resolves with `result`. */
function fakeJob(result: TtsRegenerateResult | Promise<never>) {
  return {
    id: 'tts-regenerate-test-1',
    waitUntilFinished: vi.fn().mockResolvedValue(result),
  };
}

describe('tts-regenerate route (component, PGLite)', () => {
  let pglite: PGlite;
  let prisma: PrismaClient;

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;

    await seedUserWithPersona(prisma, {
      userId: OWNER_USER,
      personaId: OWNER_PERSONA,
      discordId: OWNER_DISCORD,
      username: 'regenuser',
      personaName: 'Regen Persona',
      personaPreferredName: 'Regenerator',
      personaContent: 'The regenerating persona',
    });
    await seedUserWithPersona(prisma, {
      userId: OTHER_USER,
      personaId: OTHER_PERSONA,
      discordId: OTHER_DISCORD,
      username: 'otherregen',
      personaName: 'Other Persona',
      personaPreferredName: 'Otherer',
      personaContent: 'A different persona',
    });
    await prisma.$executeRaw`
      INSERT INTO system_prompts (id, name, content, updated_at)
      VALUES (${SYSTEM_PROMPT}::uuid, 'R Prompt', 'You are a regen bot.', NOW())
    `;
    await prisma.$executeRaw`
      INSERT INTO personalities (id, name, display_name, slug, system_prompt_id, character_info, personality_traits, owner_id, voice_enabled, updated_at)
      VALUES (${PERSONALITY_VOICED}::uuid, 'RVoice', 'R Voice', 'r-voice', ${SYSTEM_PROMPT}::uuid, 'A voiced character', 'Warm', ${OWNER_USER}::uuid, TRUE, NOW()),
             (${PERSONALITY_UNVOICED}::uuid, 'RQuiet', 'R Quiet', 'r-quiet', ${SYSTEM_PROMPT}::uuid, 'A quiet character', 'Shy', ${OWNER_USER}::uuid, FALSE, NOW())
    `;
  }, 60_000);

  afterAll(async () => {
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.$executeRaw`DELETE FROM conversation_history`;
    mockAddValidatedJob.mockReset();
    mockBotOwnerIds.clear();
    mockResolveOverrides.mockReset().mockResolvedValue({
      voiceResponseMode: 'always',
      sources: { voiceResponseMode: 'hardcoded' },
    });
    await prisma.conversationHistory.createMany({
      data: [
        {
          id: VOICED_ROW,
          channelId: '123456789012345671',
          personalityId: PERSONALITY_VOICED,
          personaId: OWNER_PERSONA,
          role: 'assistant',
          content: 'The edited voiced reply.',
          discordMessageId: [VOICED_REPLY_ID],
        },
        {
          id: UNVOICED_ROW,
          channelId: '123456789012345672',
          personalityId: PERSONALITY_UNVOICED,
          personaId: OWNER_PERSONA,
          role: 'assistant',
          content: 'The unvoiced reply.',
          discordMessageId: [UNVOICED_REPLY_ID],
        },
      ],
    });
  });

  // One queue instance so the seam assertion can check identity, not shape.
  const fakeAiQueue = { name: 'ai-fake' };

  function deps(): RouteDeps {
    return {
      prisma,
      aiQueue: fakeAiQueue,
      queueEvents: { name: 'ai-fake-events' },
      cascadeResolver: { resolveOverrides: mockResolveOverrides },
    } as unknown as RouteDeps;
  }

  async function call(userId: string, messageId: string) {
    const req = {
      userId,
      // No path params: the route is POST /history/tts-regenerate, id + channel ride the body.
      body: { messageId },
      headers: {},
      query: {},
    } as unknown as AuthenticatedRequest;
    const json = vi.fn().mockReturnThis();
    const status = vi.fn().mockReturnThis();
    await handleTtsRegenerate(deps())(
      req,
      { status, json, once: vi.fn(), off: vi.fn(), writableEnded: false } as unknown as Response,
      () => undefined
    );
    return { json, status };
  }

  it('answers skipped for a voice-disabled personality without enqueueing', async () => {
    const { json, status } = await call(OWNER_DISCORD, UNVOICED_REPLY_ID);

    expect(status).toHaveBeenCalledWith(200);
    expect(json).toHaveBeenCalledWith({ status: 'skipped' });
    expect(mockAddValidatedJob).not.toHaveBeenCalled();
  });

  it('answers skipped when the cascade mode is never, without enqueueing', async () => {
    mockResolveOverrides.mockResolvedValue({
      voiceResponseMode: 'never',
      sources: { voiceResponseMode: 'user' },
    });
    const { json, status } = await call(OWNER_DISCORD, VOICED_REPLY_ID);

    expect(status).toHaveBeenCalledWith(200);
    expect(json).toHaveBeenCalledWith({ status: 'skipped' });
    expect(mockAddValidatedJob).not.toHaveBeenCalled();
  });

  it('answers skipped when never is set on the stored row channel, without enqueueing', async () => {
    mockResolveOverrides.mockImplementation(
      async (_user: string, _pers: string, channel?: string) => ({
        voiceResponseMode: channel === CHANNEL_ID ? 'never' : 'always',
        sources: { voiceResponseMode: channel === CHANNEL_ID ? 'channel' : 'hardcoded' },
      })
    );
    const { json, status } = await call(OWNER_DISCORD, VOICED_REPLY_ID);

    expect(mockResolveOverrides).toHaveBeenCalledWith(
      OWNER_DISCORD,
      PERSONALITY_VOICED,
      CHANNEL_ID
    );
    expect(status).toHaveBeenCalledWith(200);
    expect(json).toHaveBeenCalledWith({ status: 'skipped' });
    expect(mockAddValidatedJob).not.toHaveBeenCalled();
  });

  it('enqueues with the STORED text and waits for the regenerated result', async () => {
    const job = fakeJob({
      requestId: 'req-1',
      success: true,
      status: 'regenerated',
      key: 'tts-audio:tts-regenerate-test-1',
      contentType: 'audio/ogg',
      providerUsed: 'mistral',
      usedFallback: false,
    });
    mockAddValidatedJob.mockResolvedValue(job);

    const { json, status } = await call(OWNER_DISCORD, VOICED_REPLY_ID);

    // Seam assertion: the exact payload crossing the BullMQ boundary.
    expect(mockAddValidatedJob).toHaveBeenCalledTimes(1);
    const [queue, jobType, jobData, opts] = mockAddValidatedJob.mock.calls[0];
    expect(queue).toBe(fakeAiQueue);
    expect(jobType).toBe(JobType.TtsRegenerate);
    expect(jobData.text).toBe('The edited voiced reply.');
    expect(jobData.userId).toBe(OWNER_DISCORD);
    expect(jobData.payerUserId).toBe(OWNER_DISCORD);
    expect(jobData.channelId).toBe(CHANNEL_ID);
    expect(jobData.personalityId).toBe(PERSONALITY_VOICED);
    expect(jobData.jobType).toBe(JobType.TtsRegenerate);
    expect(job.waitUntilFinished).toHaveBeenCalledTimes(1);
    expect(opts.jobId.startsWith(JOB_PREFIXES.TTS_REGENERATE)).toBe(true);

    expect(status).toHaveBeenCalledWith(200);
    expect(json).toHaveBeenCalledWith({
      status: 'regenerated',
      key: 'tts-audio:tts-regenerate-test-1',
      contentType: 'audio/ogg',
      personalitySlug: 'r-voice',
      providerUsed: 'mistral',
      usedFallback: false,
    });
  });

  it("bot owner regenerating another user's reply uses the AUTHOR's discord id", async () => {
    const OTHERS_REPLY_ID = '444444444444444473';
    mockBotOwnerIds.add(OWNER_DISCORD);
    await prisma.conversationHistory.create({
      data: {
        id: '8d4f2a88-0000-4000-8000-00000000f113',
        channelId: '123456789012345673',
        personalityId: PERSONALITY_VOICED,
        personaId: OTHER_PERSONA,
        role: 'assistant',
        content: "Another user's reply.",
        discordMessageId: [OTHERS_REPLY_ID],
      },
    });
    mockAddValidatedJob.mockResolvedValue(
      fakeJob({
        requestId: 'req-author',
        success: true,
        status: 'regenerated',
        key: 'tts-audio:tts-regenerate-test-author',
        contentType: 'audio/ogg',
      })
    );

    const { status } = await call(OWNER_DISCORD, OTHERS_REPLY_ID);

    expect(status).toHaveBeenCalledWith(200);
    expect(mockResolveOverrides).toHaveBeenCalledWith(
      OTHER_DISCORD,
      PERSONALITY_VOICED,
      '123456789012345673'
    );
    expect(mockAddValidatedJob.mock.calls[0][2].userId).toBe(OTHER_DISCORD);
    expect(mockAddValidatedJob.mock.calls[0][2].payerUserId).toBe(OWNER_DISCORD);
  });

  it('does not block regeneration when the cascade mode is voice-only', async () => {
    mockResolveOverrides.mockResolvedValue({
      voiceResponseMode: 'voice-only',
      sources: { voiceResponseMode: 'user' },
    });
    mockAddValidatedJob.mockResolvedValue(
      fakeJob({
        requestId: 'req-vo',
        success: true,
        status: 'regenerated',
        key: 'tts-audio:tts-regenerate-test-vo',
        contentType: 'audio/ogg',
      })
    );

    const { status } = await call(OWNER_DISCORD, VOICED_REPLY_ID);

    expect(mockAddValidatedJob).toHaveBeenCalledTimes(1);
    expect(status).toHaveBeenCalledWith(200);
  });

  it('maps a job-level skip to a 200 skipped response', async () => {
    mockAddValidatedJob.mockResolvedValue(
      fakeJob({ requestId: 'req-2', success: true, status: 'skipped' })
    );

    const { json, status } = await call(OWNER_DISCORD, VOICED_REPLY_ID);

    expect(mockAddValidatedJob).toHaveBeenCalledTimes(1);
    expect(status).toHaveBeenCalledWith(200);
    expect(json).toHaveBeenCalledWith({ status: 'skipped' });
  });

  it('maps a rejected wait to a 500 JOB_FAILED response', async () => {
    mockAddValidatedJob.mockResolvedValue(
      fakeJob(Promise.reject(new Error('TTS synthesis blew up')))
    );

    const { json, status } = await call(OWNER_DISCORD, VOICED_REPLY_ID);

    expect(status).toHaveBeenCalledWith(500);
    const payload = json.mock.calls[0][0] as Record<string, unknown>;
    expect(payload.error).toBeDefined();
  });

  it("404s another persona owner's row without enqueueing", async () => {
    const { status } = await call(OTHER_DISCORD, VOICED_REPLY_ID);

    expect(status).toHaveBeenCalledWith(404);
    expect(mockAddValidatedJob).not.toHaveBeenCalled();
  });
});
