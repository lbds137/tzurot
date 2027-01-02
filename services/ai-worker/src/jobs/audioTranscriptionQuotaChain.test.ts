/**
 * Real-chain test for per-user voice-engine STT quota enforcement:
 *   processAudioTranscriptionJob
 *     → real withRetry
 *     → real AudioProcessor.transcribeAudio
 *     → real VoiceTranscriptCache (in-process Map Redis double)
 *     → real VoiceEngineSttQuota (in-process ZSET Redis double)
 *
 * Only external boundaries are faked: global `fetch` (Discord CDN audio
 * download), voice-engine warmup + HTTP client, BYOK STT HTTP clients, and
 * WebM transcoding. Neither `VoiceTranscriptCache` nor `VoiceEngineSttQuota`
 * is mocked.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Job } from 'bullmq';
import type { Redis } from 'ioredis';
import { CONTENT_TYPES } from '@tzurot/common-types/constants/media';
import { JobType } from '@tzurot/common-types/constants/queue';
import { CACHE_KEY_PREFIXES } from '@tzurot/common-types/constants/redis-keys';
import type { AudioTranscriptionJobData } from '@tzurot/common-types/types/jobs';

const { fakeZsetRedis, fakeCacheRedis } = vi.hoisted(() => {
  const zsets = new Map<string, Map<string, number>>();
  const zsetTtls = new Map<string, number>();

  const getSet = (key: string): Map<string, number> => {
    let set = zsets.get(key);
    if (set === undefined) {
      set = new Map();
      zsets.set(key, set);
    }
    return set;
  };

  const zsetRedis = {
    zsets,
    ttls: zsetTtls,
    zremrangebyscore: vi.fn(async (key: string, _min: string | number, max: number) => {
      const set = zsets.get(key);
      if (set === undefined) {
        return 0;
      }
      let removed = 0;
      for (const [member, score] of set.entries()) {
        if (score <= max) {
          set.delete(member);
          removed += 1;
        }
      }
      return removed;
    }),
    zscore: vi.fn(async (key: string, member: string) => {
      const score = zsets.get(key)?.get(member);
      return score === undefined ? null : String(score);
    }),
    zcard: vi.fn(async (key: string) => zsets.get(key)?.size ?? 0),
    zadd: vi.fn(async (key: string, score: number, member: string) => {
      const set = getSet(key);
      const isNew = !set.has(member);
      set.set(member, score);
      return isNew ? 1 : 0;
    }),
    expire: vi.fn(async (key: string, seconds: number) => {
      zsetTtls.set(key, seconds);
      return 1;
    }),
  };

  const cacheEntries = new Map<string, string>();
  const cacheTtls = new Map<string, number>();
  const cacheRedis = {
    entries: cacheEntries,
    ttls: cacheTtls,
    get: vi.fn(async (key: string) => cacheEntries.get(key) ?? null),
    setex: vi.fn(async (key: string, ttlSeconds: number, value: string) => {
      cacheEntries.set(key, value);
      cacheTtls.set(key, ttlSeconds);
      return 'OK';
    }),
  };

  return { fakeZsetRedis: zsetRedis, fakeCacheRedis: cacheRedis };
});

const mockVoiceEngineTranscribe = vi.fn();
const mockGetHealth = vi.fn().mockResolvedValue({ asr: true, tts: true });
let mockVoiceEngineClient: {
  transcribe: typeof mockVoiceEngineTranscribe;
  getHealth: typeof mockGetHealth;
} | null = null;

const mockWaitForVoiceEngine = vi.fn().mockResolvedValue({ ready: true, elapsedMs: 0 });
const mockMistralSTT = vi.fn();
const mockElevenLabsSTT = vi.fn();
const mockTranscodeWebmToOgg = vi.fn();

vi.mock('../redis.js', async () => {
  const { VoiceTranscriptCache } =
    await import('@tzurot/common-types/services/VoiceTranscriptCache');
  const { VoiceEngineSttQuota } = await import('../services/VoiceEngineSttQuota.js');
  return {
    voiceTranscriptCache: new VoiceTranscriptCache(fakeCacheRedis as unknown as Redis),
    voiceEngineSttQuota: new VoiceEngineSttQuota(
      fakeZsetRedis as unknown as Redis,
      { maxPerWindow: 2, windowMinutes: 60 },
      () => Date.now()
    ),
  };
});

vi.mock('../services/voice/voiceEngineWarmup.js', () => ({
  waitForVoiceEngine: (...args: unknown[]) => mockWaitForVoiceEngine(...args),
}));

vi.mock('../services/voice/VoiceEngineClient.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../services/voice/VoiceEngineClient.js')>();
  return {
    VoiceEngineError: actual.VoiceEngineError,
    isTransientVoiceEngineError: actual.isTransientVoiceEngineError,
    VOICE_ENGINE_RETRY: actual.VOICE_ENGINE_RETRY,
    getVoiceEngineClient: () => mockVoiceEngineClient,
  };
});

vi.mock('../services/voice/MistralSttClient.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../services/voice/MistralSttClient.js')>();
  return {
    MistralSttApiError: actual.MistralSttApiError,
    MistralSttTimeoutError: actual.MistralSttTimeoutError,
    mistralTranscribeAudio: (...args: unknown[]) => mockMistralSTT(...args),
  };
});

vi.mock('../services/voice/ElevenLabsClient.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../services/voice/ElevenLabsClient.js')>();
  return {
    ElevenLabsApiError: actual.ElevenLabsApiError,
    elevenLabsSTT: (...args: unknown[]) => mockElevenLabsSTT(...args),
  };
});

vi.mock('../services/voice/audioNormalizer.js', () => ({
  transcodeWebmToOgg: (...args: unknown[]) => mockTranscodeWebmToOgg(...args),
}));

import { voiceTranscriptCache } from '../redis.js';
import { MistralSttApiError } from '../services/voice/MistralSttClient.js';
import { processAudioTranscriptionJob } from './AudioTranscriptionJob.js';

function buildJob(opts: {
  requestId: string;
  userId?: string;
  url?: string;
  originalUrl?: string;
  enforceQuota?: boolean;
}): Job<AudioTranscriptionJobData> {
  const url =
    opts.url ?? `https://cdn.discordapp.com/attachments/1/2/${opts.requestId}.ogg?ex=111&hm=aaa`;
  const jobData: AudioTranscriptionJobData = {
    requestId: opts.requestId,
    jobType: JobType.AudioTranscription,
    attachment: {
      url,
      originalUrl: opts.originalUrl ?? url,
      name: 'voice-message.ogg',
      contentType: CONTENT_TYPES.AUDIO_OGG,
      size: 1024,
      duration: 5,
    },
    context: {
      userId: opts.userId ?? 'user-quota-1',
      channelId: 'dm-chan-1',
    },
    responseDestination: { type: 'api' },
    ...(opts.enforceQuota !== undefined && { enforceQuota: opts.enforceQuota }),
  };

  return {
    id: `audio-${opts.requestId}`,
    timestamp: Date.now(),
    data: jobData,
  } as unknown as Job<AudioTranscriptionJobData>;
}

describe('audio transcription quota real chain (in-process Redis doubles)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T12:00:00Z'));
    vi.clearAllMocks();

    fakeZsetRedis.zsets.clear();
    fakeZsetRedis.ttls.clear();
    fakeCacheRedis.entries.clear();
    fakeCacheRedis.ttls.clear();

    mockVoiceEngineTranscribe.mockReset().mockResolvedValue({
      text: 'voice-engine text',
      engine: 'nemo',
      version: 'nvidia/parakeet-tdt-0.6b-v3',
    });
    mockGetHealth.mockReset().mockResolvedValue({ asr: true, tts: true });
    mockVoiceEngineClient = { transcribe: mockVoiceEngineTranscribe, getHealth: mockGetHealth };
    mockWaitForVoiceEngine.mockReset().mockResolvedValue({ ready: true, elapsedMs: 0 });
    mockMistralSTT.mockReset().mockResolvedValue({
      text: 'mistral text',
      modelId: 'voxtral-mini-latest',
    });
    mockElevenLabsSTT.mockReset();
    mockTranscodeWebmToOgg.mockReset();

    fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(256)),
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('allows 2 enforceQuota jobs, consumes 2 real ZSET slots, and fast-fails the 3rd before downloading audio', async () => {
    const first = await processAudioTranscriptionJob(
      buildJob({ requestId: 'req-1', enforceQuota: true }),
      { provider: 'voice-engine' }
    );
    const second = await processAudioTranscriptionJob(
      buildJob({ requestId: 'req-2', enforceQuota: true }),
      { provider: 'voice-engine' }
    );

    expect(first.success).toBe(true);
    expect(second.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mockVoiceEngineTranscribe).toHaveBeenCalledTimes(2);

    const quotaKey = `${CACHE_KEY_PREFIXES.VOICE_ENGINE_STT_QUOTA}user-quota-1`;
    expect(fakeZsetRedis.zsets.get(quotaKey)?.size).toBe(2);

    fetchMock.mockClear();
    mockWaitForVoiceEngine.mockClear();
    mockVoiceEngineTranscribe.mockClear();

    const third = await processAudioTranscriptionJob(
      buildJob({ requestId: 'req-3', enforceQuota: true }),
      { provider: 'voice-engine' }
    );

    expect(third.success).toBe(false);
    expect(third.failureReason).toBe('rate_limited');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockWaitForVoiceEngine).not.toHaveBeenCalled();
    expect(mockVoiceEngineTranscribe).not.toHaveBeenCalled();
    expect(fakeZsetRedis.zsets.get(quotaKey)?.size).toBe(2);
  });

  it('leaves jobs with enforceQuota omitted exempt even when the user is already at the cap', async () => {
    // Fill the cap via 2 opted-in context-menu jobs
    await processAudioTranscriptionJob(buildJob({ requestId: 'cap-1', enforceQuota: true }), {
      provider: 'voice-engine',
    });
    await processAudioTranscriptionJob(buildJob({ requestId: 'cap-2', enforceQuota: true }), {
      provider: 'voice-engine',
    });
    const quotaKey = `${CACHE_KEY_PREFIXES.VOICE_ENGINE_STT_QUOTA}user-quota-1`;
    expect(fakeZsetRedis.zsets.get(quotaKey)?.size).toBe(2);

    // Auto-transcription / pipeline job (enforceQuota omitted) still succeeds
    const exempt = await processAudioTranscriptionJob(buildJob({ requestId: 'auto-3' }), {
      provider: 'voice-engine',
    });

    expect(exempt.success).toBe(true);
    expect(exempt.content).toBe('voice-engine text');
    expect(fakeZsetRedis.zsets.get(quotaKey)?.size).toBe(2);
  });

  it('serves a pre-populated real VoiceTranscriptCache entry at cap without fetching audio or consuming quota', async () => {
    await processAudioTranscriptionJob(buildJob({ requestId: 'cap-1', enforceQuota: true }), {
      provider: 'voice-engine',
    });
    await processAudioTranscriptionJob(buildJob({ requestId: 'cap-2', enforceQuota: true }), {
      provider: 'voice-engine',
    });
    const quotaKey = `${CACHE_KEY_PREFIXES.VOICE_ENGINE_STT_QUOTA}user-quota-1`;
    expect(fakeZsetRedis.zsets.get(quotaKey)?.size).toBe(2);

    // Store transcript under one CDN signature, look up under a re-signed CDN URL
    await voiceTranscriptCache.store(
      'https://cdn.discordapp.com/attachments/77/88/cached.ogg?ex=111&hm=aaa',
      'cached voice transcript'
    );

    fetchMock.mockClear();
    mockWaitForVoiceEngine.mockClear();
    mockVoiceEngineTranscribe.mockClear();

    const cachedResult = await processAudioTranscriptionJob(
      buildJob({
        requestId: 'cached-3',
        enforceQuota: true,
        url: 'https://cdn.discordapp.com/attachments/77/88/cached.ogg?ex=222&hm=bbb',
      }),
      { provider: 'voice-engine' }
    );

    expect(cachedResult.success).toBe(true);
    expect(cachedResult.content).toBe('cached voice transcript');
    expect('provider' in cachedResult).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockWaitForVoiceEngine).not.toHaveBeenCalled();
    expect(mockVoiceEngineTranscribe).not.toHaveBeenCalled();
    expect(fakeZsetRedis.zsets.get(quotaKey)?.size).toBe(2);
  });

  it('exempts BYOK mistral from quota, and enforces quota when BYOK fails and falls back to voice-engine', async () => {
    const quotaKey = `${CACHE_KEY_PREFIXES.VOICE_ENGINE_STT_QUOTA}user-quota-1`;

    // BYOK succeeds without consuming any ZSET slot
    const byokOk = await processAudioTranscriptionJob(
      buildJob({ requestId: 'byok-1', enforceQuota: true }),
      { provider: 'mistral', apiKey: 'fake-mistral-key-for-test' }
    );
    expect(byokOk.success).toBe(true);
    expect(byokOk.content).toBe('mistral text');
    expect(byokOk.provider).toBe('mistral');
    expect(fakeZsetRedis.zsets.get(quotaKey)?.size ?? 0).toBe(0);

    // Exhaust the 2-slot free cap
    await processAudioTranscriptionJob(buildJob({ requestId: 'cap-1', enforceQuota: true }), {
      provider: 'voice-engine',
    });
    await processAudioTranscriptionJob(buildJob({ requestId: 'cap-2', enforceQuota: true }), {
      provider: 'voice-engine',
    });
    expect(fakeZsetRedis.zsets.get(quotaKey)?.size).toBe(2);

    // BYOK still succeeds at cap
    const byokAtCap = await processAudioTranscriptionJob(
      buildJob({ requestId: 'byok-at-cap', enforceQuota: true }),
      { provider: 'mistral', apiKey: 'fake-mistral-key-for-test' }
    );
    expect(byokAtCap.success).toBe(true);
    expect(byokAtCap.provider).toBe('mistral');

    // BYOK fails (non-transient 401 auth error) → falls back to voice-engine → hits real quota → fast-fails with rate_limited
    mockMistralSTT.mockRejectedValueOnce(
      new MistralSttApiError(401, 'Unauthorized', 'Unauthorized')
    );
    mockWaitForVoiceEngine.mockClear();
    mockVoiceEngineTranscribe.mockClear();

    const fallbackDenied = await processAudioTranscriptionJob(
      buildJob({ requestId: 'byok-fallback-denied', enforceQuota: true }),
      { provider: 'mistral', apiKey: 'fake-mistral-key-for-test' }
    );

    expect(fallbackDenied.success).toBe(false);
    expect(fallbackDenied.failureReason).toBe('rate_limited');
    expect(mockWaitForVoiceEngine).not.toHaveBeenCalled();
    expect(mockVoiceEngineTranscribe).not.toHaveBeenCalled();
  });
});
