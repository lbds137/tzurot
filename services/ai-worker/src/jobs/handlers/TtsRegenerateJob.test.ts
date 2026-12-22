/**
 * TtsRegenerateJob unit tests.
 *
 * Pins the defensive voice-off re-check (no synthesis, no bill when voice
 * flipped between enqueue and execution) and the seam assertions on the
 * shared synthesis runner (same config resolution, same BYOK key walk, the
 * stored text passed straight through, jobId threading).
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { Job } from 'bullmq';
import { JobType } from '@tzurot/common-types/constants/queue';
import type { TtsRegenerateJobData } from '@tzurot/common-types/types/jobs';

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  };
});

const mockSynthesize = vi.hoisted(() => vi.fn());
const mockResolveKeys = vi.hoisted(() => vi.fn());

vi.mock('../../services/voice/ttsSynthesisRunner.js', () => ({
  synthesizeAndStoreTtsAudio: mockSynthesize,
}));

vi.mock('../../services/voice/audioProviderKeys.js', () => ({
  resolveAudioProviderKeys: mockResolveKeys,
}));

import { processTtsRegenerateJob, type TtsRegenerateJobDeps } from './TtsRegenerateJob.js';

const USER_ID = '900000000000000101';
const PAYER_ID = '900000000000000202';
const PERSONALITY_ID = '8d4f2a88-0000-4000-8000-00000000f201';
const CHANNEL_ID = '123456789012345671';

function makeJob(overrides: Partial<TtsRegenerateJobData> = {}): Job<TtsRegenerateJobData> {
  return {
    id: 'tts-regenerate-job-1',
    data: {
      requestId: 'req-regen-1',
      jobType: JobType.TtsRegenerate,
      responseDestination: { type: 'api' },
      text: 'The edited reply text.',
      userId: USER_ID,
      payerUserId: USER_ID,
      personalityId: PERSONALITY_ID,
      channelId: CHANNEL_ID,
      ...overrides,
    },
  } as unknown as Job<TtsRegenerateJobData>;
}

function makeDeps(
  overrides: {
    voiceEnabled?: boolean;
    voiceResponseMode?: string;
  } = {}
): TtsRegenerateJobDeps {
  return {
    prisma: {
      personality: {
        findFirst: vi.fn().mockResolvedValue({
          voiceEnabled: overrides.voiceEnabled ?? true,
          slug: 'test-slug',
        }),
      },
    } as unknown as TtsRegenerateJobDeps['prisma'],
    ttsConfigResolver: {
      resolveConfig: vi.fn().mockResolvedValue({ config: { provider: 'mistral' }, source: 'user' }),
    } as unknown as TtsRegenerateJobDeps['ttsConfigResolver'],
    apiKeyResolver: { resolveApiKey: vi.fn() },
    cascadeResolver: {
      resolveOverrides: vi
        .fn()
        .mockResolvedValue({ voiceResponseMode: overrides.voiceResponseMode ?? 'always' }),
    } as unknown as TtsRegenerateJobDeps['cascadeResolver'],
  };
}

describe('processTtsRegenerateJob', () => {
  beforeEach(() => {
    mockSynthesize.mockReset();
    mockResolveKeys.mockReset().mockResolvedValue(new Map());
  });

  it('returns skipped WITHOUT synthesizing when voice was turned off', async () => {
    const deps = makeDeps({ voiceEnabled: false });

    const result = await processTtsRegenerateJob(makeJob(), deps);

    expect(result).toEqual({ requestId: 'req-regen-1', success: true, status: 'skipped' });
    expect(mockSynthesize).not.toHaveBeenCalled();
    expect(mockResolveKeys).not.toHaveBeenCalled();
  });

  it('returns skipped WITHOUT synthesizing when the cascade mode is never', async () => {
    const deps = makeDeps({ voiceResponseMode: 'never' });

    const result = await processTtsRegenerateJob(makeJob(), deps);

    expect(result).toEqual({ requestId: 'req-regen-1', success: true, status: 'skipped' });
    expect(mockSynthesize).not.toHaveBeenCalled();
  });

  it.each([[''], ['   \n\t']])(
    'returns skipped before key resolution or synthesis for empty text (%j)',
    async text => {
      const deps = makeDeps();

      const result = await processTtsRegenerateJob(makeJob({ text }), deps);

      expect(result).toEqual({ requestId: 'req-regen-1', success: true, status: 'skipped' });
      expect(mockResolveKeys).not.toHaveBeenCalled();
      expect(mockSynthesize).not.toHaveBeenCalled();
    }
  );

  it('skips when no cascade resolver is configured (fails closed)', async () => {
    const deps = { ...makeDeps(), cascadeResolver: undefined };

    const result = await processTtsRegenerateJob(makeJob(), deps);

    expect(result).toEqual({ requestId: 'req-regen-1', success: true, status: 'skipped' });
    expect(mockSynthesize).not.toHaveBeenCalled();
  });

  it('does not block regeneration when Voice Response Mode is voice-only', async () => {
    const deps = makeDeps({ voiceResponseMode: 'voice-only' });
    mockSynthesize.mockResolvedValue({
      key: 'tts-audio:tts-regenerate-job-1',
      audioSize: 1,
      contentType: 'audio/ogg',
      providerUsed: 'mistral',
      usedFallback: false,
    });

    const result = await processTtsRegenerateJob(makeJob(), deps);

    expect(result.status).toBe('regenerated');
    expect(mockSynthesize).toHaveBeenCalledTimes(1);
  });

  it('passes the job channelId to the cascade and skips on a channel-scoped never', async () => {
    const deps = makeDeps();
    const resolveOverrides = (
      deps.cascadeResolver as unknown as { resolveOverrides: ReturnType<typeof vi.fn> }
    ).resolveOverrides;
    // `never` is configured on THIS channel only: a call without the channel
    // id resolves to the always-on baseline and would synthesize.
    resolveOverrides.mockImplementation(async (_user: string, _pers: string, channel?: string) => ({
      voiceResponseMode: channel === CHANNEL_ID ? 'never' : 'always',
    }));

    const result = await processTtsRegenerateJob(makeJob(), deps);

    expect(resolveOverrides).toHaveBeenCalledWith(USER_ID, PERSONALITY_ID, CHANNEL_ID);
    expect(result).toEqual({ requestId: 'req-regen-1', success: true, status: 'skipped' });
    expect(mockSynthesize).not.toHaveBeenCalled();
    expect(mockResolveKeys).not.toHaveBeenCalled();
  });

  it('resolves config + keys and returns the regenerated result', async () => {
    const deps = makeDeps();
    mockResolveKeys.mockResolvedValue(new Map([['mistral', 'byok-key']]));
    mockSynthesize.mockResolvedValue({
      key: 'tts-audio:tts-regenerate-job-1',
      audioSize: 1234,
      contentType: 'audio/ogg',
      providerUsed: 'mistral',
      usedFallback: false,
    });

    const result = await processTtsRegenerateJob(makeJob(), deps);

    // Seam assertions: the shared runner receives the stored text, the slug,
    // the resolved config, the BYOK map and the BullMQ job id.
    expect(mockSynthesize).toHaveBeenCalledTimes(1);
    const synthesizeInput = mockSynthesize.mock.calls[0][0];
    expect(synthesizeInput.text).toBe('The edited reply text.');
    expect(synthesizeInput.slug).toBe('test-slug');
    expect(synthesizeInput.resolvedConfig).toEqual({ provider: 'mistral' });
    expect(synthesizeInput.audioProviderKeys).toEqual(new Map([['mistral', 'byok-key']]));
    expect(synthesizeInput.jobId).toBe('tts-regenerate-job-1');
    expect(deps.ttsConfigResolver.resolveConfig).toHaveBeenCalledWith(USER_ID, PERSONALITY_ID, {
      id: PERSONALITY_ID,
    });

    expect(result).toEqual({
      requestId: 'req-regen-1',
      success: true,
      status: 'regenerated',
      key: 'tts-audio:tts-regenerate-job-1',
      contentType: 'audio/ogg',
      providerUsed: 'mistral',
      usedFallback: false,
    });
  });

  it.each([
    ['the author', USER_ID, false],
    ['another user', PAYER_ID, true],
  ])(
    'resolves keys for the payer when it is %s, and config for the author',
    async (_label, payerUserId, existingVoiceOnly) => {
      const deps = makeDeps();
      mockSynthesize.mockResolvedValue({
        key: 'tts-audio:tts-regenerate-job-1',
        audioSize: 1,
        contentType: 'audio/ogg',
        providerUsed: 'mistral',
        usedFallback: false,
      });

      await processTtsRegenerateJob(makeJob({ payerUserId }), deps);

      expect(mockResolveKeys).toHaveBeenCalledWith(deps.apiKeyResolver, payerUserId);
      expect(deps.ttsConfigResolver.resolveConfig).toHaveBeenCalledWith(USER_ID, PERSONALITY_ID, {
        id: PERSONALITY_ID,
      });
      expect(deps.cascadeResolver?.resolveOverrides).toHaveBeenCalledWith(
        USER_ID,
        PERSONALITY_ID,
        CHANNEL_ID
      );
      expect(mockSynthesize.mock.calls[0][0].existingVoiceOnly).toBe(existingVoiceOnly);
    }
  );

  it.each([[undefined], ['']])(
    'fails closed on a job whose payer is %j, before any lookup, key walk or synthesis',
    async payerUserId => {
      const deps = makeDeps();

      await expect(
        processTtsRegenerateJob(makeJob({ payerUserId: payerUserId as string }), deps)
      ).rejects.toThrow(/missing its payer/);

      expect(deps.prisma.personality.findFirst).not.toHaveBeenCalled();
      expect(deps.cascadeResolver?.resolveOverrides).not.toHaveBeenCalled();
      expect(deps.ttsConfigResolver.resolveConfig).not.toHaveBeenCalled();
      expect(mockResolveKeys).not.toHaveBeenCalled();
      expect(mockSynthesize).not.toHaveBeenCalled();
    }
  );

  it('falls back to requestId when the job id is missing', async () => {
    const deps = makeDeps();
    mockSynthesize.mockResolvedValue({
      key: 'tts-audio:req-regen-1',
      audioSize: 1,
      contentType: 'audio/ogg',
      providerUsed: 'voice-engine',
      usedFallback: true,
    });

    const job = makeJob();
    (job as { id: string | undefined }).id = undefined;
    await processTtsRegenerateJob(job, deps);

    expect(mockSynthesize.mock.calls[0][0].jobId).toBe('req-regen-1');
  });

  it('throws when synthesis produced no storable audio', async () => {
    const deps = makeDeps();
    mockSynthesize.mockResolvedValue(null);

    await expect(processTtsRegenerateJob(makeJob(), deps)).rejects.toThrow(/no storable audio/);
  });
});
