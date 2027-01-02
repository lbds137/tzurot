import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MULTI_TAG } from '@tzurot/common-types/constants/message';
import { GATEWAY_TIMEOUTS } from '@tzurot/common-types/constants/discord';
import { JobStatus } from '@tzurot/common-types/constants/queue';
import {
  TimeoutError,
  AudioTooLongError,
  AudioTooLargeError,
  UnsupportedAudioFormatError,
  SttUnavailableError,
  SttRateLimitError,
} from '@tzurot/common-types/utils/errors';

// Mock the ServiceClient factory + the service-secret accessor so the helpers
// run without real config/network. (The context write-path helpers live in
// gatewayWriteHelpers.ts with their own colocated tests.)
const mockServiceClient = {
  getChannelSettings: vi.fn(),
  getAdminSettingsInternal: vi.fn(),
  setDmSession: vi.fn(),
  lookupPersonalityFromMessage: vi.fn(),
  updateDiagnosticResponseIds: vi.fn(),
  stampUserActivity: vi.fn(),
  aiGenerate: vi.fn(),
  aiConfirmDelivery: vi.fn(),
  releaseBroadcastPending: vi.fn(),
};

vi.mock('./gatewayClients.js', () => ({
  getServiceClient: () => mockServiceClient,
}));

const undiciMocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  agentOptions: [] as unknown[],
}));

vi.mock('undici', () => ({
  fetch: undiciMocks.fetch,
  // Records the constructor options so the long-poll dispatcher's timeouts can be asserted.
  Agent: class {
    constructor(options: unknown) {
      undiciMocks.agentOptions.push(options);
    }
  },
}));

vi.mock('../startup.js', () => ({
  getValidatedServiceSecret: () => 'test-secret',
}));

import {
  getChannelSettingsCached,
  getAdminSettingsCached,
  getMultiTagCap,
  setDmSessionPersonality,
  lookupPersonalityFromMessage,
  updateDiagnosticResponseIds,
  requestTtsRegeneration,
  stampUserActivity,
  generate,
  confirmDelivery,
  filterPendingDeliveries,
  transcribe,
  healthCheck,
  invalidateChannelSettingsCache,
  invalidateAdminSettingsCache,
  clearAllChannelSettingsCache,
  _clearAdminSettingsCacheForTesting,
} from './gatewayServiceCalls.js';
import { makeErr } from '../test/gatewayClientStubs.js';

const ok = <T>(data: T): { ok: true; data: T } => ({ ok: true, data });

beforeEach(() => {
  vi.clearAllMocks();
  clearAllChannelSettingsCache();
  _clearAdminSettingsCacheForTesting();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('getChannelSettingsCached', () => {
  it('fetches on miss, caches, and serves the second call from cache', async () => {
    const data = { hasSettings: true, settings: { activatedPersonalityId: 'p-1' } };
    mockServiceClient.getChannelSettings.mockResolvedValue(ok(data));

    const first = await getChannelSettingsCached('chan-1');
    const second = await getChannelSettingsCached('chan-1');

    expect(first).toEqual(data);
    expect(second).toEqual(data);
    // Only one network call despite two reads — cache hit on the second.
    expect(mockServiceClient.getChannelSettings).toHaveBeenCalledTimes(1);
    expect(mockServiceClient.getChannelSettings).toHaveBeenCalledWith('chan-1');
  });

  it('returns null (no throw) on a gateway error and does not cache it', async () => {
    mockServiceClient.getChannelSettings.mockResolvedValue(makeErr(500, 'boom'));

    expect(await getChannelSettingsCached('chan-err')).toBeNull();
    // A subsequent call still tries again (error was not cached).
    await getChannelSettingsCached('chan-err');
    expect(mockServiceClient.getChannelSettings).toHaveBeenCalledTimes(2);
  });

  it('invalidateChannelSettingsCache forces a re-fetch for that channel', async () => {
    mockServiceClient.getChannelSettings.mockResolvedValue(ok({ hasSettings: false }));
    await getChannelSettingsCached('chan-2');
    invalidateChannelSettingsCache('chan-2');
    await getChannelSettingsCached('chan-2');
    expect(mockServiceClient.getChannelSettings).toHaveBeenCalledTimes(2);
  });
});

describe('getAdminSettingsCached', () => {
  it('caches the singleton across calls; invalidate forces re-fetch', async () => {
    mockServiceClient.getAdminSettingsInternal.mockResolvedValue(
      ok({ configDefaults: { voiceTranscriptionEnabled: true } })
    );

    await getAdminSettingsCached();
    await getAdminSettingsCached();
    expect(mockServiceClient.getAdminSettingsInternal).toHaveBeenCalledTimes(1);

    invalidateAdminSettingsCache();
    await getAdminSettingsCached();
    expect(mockServiceClient.getAdminSettingsInternal).toHaveBeenCalledTimes(2);
  });

  it('returns null on error', async () => {
    mockServiceClient.getAdminSettingsInternal.mockResolvedValue(makeErr(503, 'boom'));
    expect(await getAdminSettingsCached()).toBeNull();
  });
});

describe('getMultiTagCap', () => {
  it('returns the admin-configured cap when the stored value is in range', async () => {
    mockServiceClient.getAdminSettingsInternal.mockResolvedValue(
      ok({ systemSettings: { multiTagMaxCharacters: 3 } })
    );

    expect(await getMultiTagCap()).toBe(3);
  });

  it('rides the 60s admin-settings cache instead of re-fetching per call', async () => {
    mockServiceClient.getAdminSettingsInternal.mockResolvedValue(
      ok({ systemSettings: { multiTagMaxCharacters: 8 } })
    );

    await getMultiTagCap();
    await getMultiTagCap();

    expect(mockServiceClient.getAdminSettingsInternal).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the gateway is down', makeErr(503, 'boom')],
    ['systemSettings has never been seeded', ok({ systemSettings: null })],
    ['the key is absent from the bag', ok({ systemSettings: {} })],
    ['the stored value is out of range', ok({ systemSettings: { multiTagMaxCharacters: 99 } })],
    ['the stored value is the wrong type', ok({ systemSettings: { multiTagMaxCharacters: 'a' } })],
    ['the stored value is not an integer', ok({ systemSettings: { multiTagMaxCharacters: 2.5 } })],
  ])('falls back to MULTI_TAG.MAX_TAGS when %s', async (_label, response) => {
    mockServiceClient.getAdminSettingsInternal.mockResolvedValue(response);

    expect(await getMultiTagCap()).toBe(MULTI_TAG.MAX_TAGS);
  });

  it('falls back rather than throwing when the client itself rejects', async () => {
    mockServiceClient.getAdminSettingsInternal.mockRejectedValue(new Error('socket hang up'));

    expect(await getMultiTagCap()).toBe(MULTI_TAG.MAX_TAGS);
  });
});

describe('setDmSessionPersonality', () => {
  it('invalidates the channel cache on success', async () => {
    mockServiceClient.getChannelSettings.mockResolvedValue(ok({ hasSettings: true }));
    mockServiceClient.setDmSession.mockResolvedValue(ok({}));

    // Prime the cache, then set the DM session — the cache entry must be cleared.
    await getChannelSettingsCached('dm-1');
    await setDmSessionPersonality('dm-1', 'lila');
    await getChannelSettingsCached('dm-1');

    expect(mockServiceClient.setDmSession).toHaveBeenCalledWith({
      channelId: 'dm-1',
      personalitySlug: 'lila',
    });
    // Re-fetched after invalidation (2 total getChannelSettings calls).
    expect(mockServiceClient.getChannelSettings).toHaveBeenCalledTimes(2);
  });

  it('does not throw and does not invalidate on failure', async () => {
    mockServiceClient.getChannelSettings.mockResolvedValue(ok({ hasSettings: true }));
    mockServiceClient.setDmSession.mockResolvedValue(makeErr(500, 'boom'));

    await getChannelSettingsCached('dm-2');
    await expect(setDmSessionPersonality('dm-2', 'lila')).resolves.toBeUndefined();
    await getChannelSettingsCached('dm-2');
    // Cache survived the failed write → only one fetch.
    expect(mockServiceClient.getChannelSettings).toHaveBeenCalledTimes(1);
  });
});

describe('lookupPersonalityFromMessage', () => {
  it('returns the row on success, normalizing null personalityName to undefined, and passes { discordMessageId } alone when opts are omitted', async () => {
    mockServiceClient.lookupPersonalityFromMessage.mockResolvedValue(
      ok({ personalityId: 'p-9', personalityName: null })
    );
    const result = await lookupPersonalityFromMessage('msg-1');
    expect(result).toEqual({ personalityId: 'p-9', personalityName: undefined });
    expect(mockServiceClient.lookupPersonalityFromMessage).toHaveBeenCalledWith({
      discordMessageId: 'msg-1',
    });
  });

  it('forwards personalitySlug and incognito from the gateway response', async () => {
    mockServiceClient.lookupPersonalityFromMessage.mockResolvedValue(
      ok({
        personalityId: 'p-10',
        personalityName: 'Lila',
        personalitySlug: 'lila',
        incognito: true,
      })
    );
    const result = await lookupPersonalityFromMessage('msg-2');
    expect(result).toEqual({
      personalityId: 'p-10',
      personalityName: 'Lila',
      personalitySlug: 'lila',
      incognito: true,
    });
  });

  it("forwards role and triggerMemoryExists from the gateway response and passes includeIncognitoEvidence as string 'true' when true", async () => {
    mockServiceClient.lookupPersonalityFromMessage.mockResolvedValue(
      ok({
        personalityId: 'p-11',
        personalityName: 'Lila',
        personalitySlug: 'lila',
        role: 'assistant',
        incognito: null,
        triggerMemoryExists: true,
      })
    );
    const result = await lookupPersonalityFromMessage('msg-3', {
      includeIncognitoEvidence: true,
    });
    expect(result).toEqual({
      personalityId: 'p-11',
      personalityName: 'Lila',
      personalitySlug: 'lila',
      role: 'assistant',
      incognito: null,
      triggerMemoryExists: true,
    });
    expect(mockServiceClient.lookupPersonalityFromMessage).toHaveBeenCalledWith({
      discordMessageId: 'msg-3',
      includeIncognitoEvidence: 'true',
    });
  });

  it("passes includeIncognitoEvidence as string 'false' when false", async () => {
    mockServiceClient.lookupPersonalityFromMessage.mockResolvedValue(
      ok({
        personalityId: 'p-12',
        personalityName: 'Lila',
        personalitySlug: 'lila',
        role: 'assistant',
        incognito: null,
      })
    );
    await lookupPersonalityFromMessage('msg-4', {
      includeIncognitoEvidence: false,
    });
    expect(mockServiceClient.lookupPersonalityFromMessage).toHaveBeenCalledWith({
      discordMessageId: 'msg-4',
      includeIncognitoEvidence: 'false',
    });
  });

  it('returns null on a 404 / error', async () => {
    mockServiceClient.lookupPersonalityFromMessage.mockResolvedValue(makeErr(404, 'boom'));
    expect(await lookupPersonalityFromMessage('msg-x')).toBeNull();
  });
});

describe('fire-and-forget helpers', () => {
  it('updateDiagnosticResponseIds passes the ids and never throws on failure', async () => {
    mockServiceClient.updateDiagnosticResponseIds.mockResolvedValue(makeErr(500, 'boom'));
    await expect(updateDiagnosticResponseIds('req-1', ['m1', 'm2'])).resolves.toBeUndefined();
    expect(mockServiceClient.updateDiagnosticResponseIds).toHaveBeenCalledWith('req-1', {
      responseMessageIds: ['m1', 'm2'],
    });
  });

  it('stampUserActivity forwards the discordId as { discordId } and never throws on failure', async () => {
    mockServiceClient.stampUserActivity.mockResolvedValue(makeErr(500, 'boom'));
    // Seam assertion: the wrapper must forward the raw snowflake as the request
    // body shape the endpoint expects, and a failed stamp must not surface to
    // the fire-and-forget caller.
    await expect(stampUserActivity('123456789012345678')).resolves.toBeUndefined();
    expect(mockServiceClient.stampUserActivity).toHaveBeenCalledWith({
      discordId: '123456789012345678',
    });
  });

  it('filterPendingDeliveries THROWS on gateway failure (pre-send: BullMQ must retry)', async () => {
    mockServiceClient.releaseBroadcastPending.mockResolvedValue(makeErr(503, 'boom'));
    await expect(filterPendingDeliveries('release-1', ['a'])).rejects.toThrow(
      'Pending-delivery filter failed'
    );
  });

  it('filterPendingDeliveries returns the pending subset on success', async () => {
    mockServiceClient.releaseBroadcastPending.mockResolvedValue(
      ok({ pendingDeliveryLogIds: ['a'] })
    );
    await expect(filterPendingDeliveries('release-1', ['a', 'b'])).resolves.toEqual(['a']);
  });

  it('confirmDelivery never throws on failure', async () => {
    mockServiceClient.aiConfirmDelivery.mockResolvedValue(makeErr(404, 'boom'));
    await expect(confirmDelivery('job-1')).resolves.toBeUndefined();
    expect(mockServiceClient.aiConfirmDelivery).toHaveBeenCalledWith('job-1');
  });
});

describe('generate', () => {
  it('returns jobId + requestId + duplicate=false on fresh submit', async () => {
    mockServiceClient.aiGenerate.mockResolvedValue(
      ok({ jobId: 'j-1', requestId: 'r-1', status: JobStatus.Queued })
    );
    const result = await generate(
      { slug: 'lila' } as never,
      {
        messageContent: 'hi',
        userId: 'u-1',
      } as never
    );
    expect(result).toEqual({ jobId: 'j-1', requestId: 'r-1', duplicate: false });
    // `message` is hoisted from context.messageContent; the context object is
    // forwarded as the nested `context` payload.
    expect(mockServiceClient.aiGenerate).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'hi',
        context: expect.objectContaining({ userId: 'u-1' }),
      })
    );
  });

  it('propagates duplicate=true when the gateway matches an active deduplication entry', async () => {
    mockServiceClient.aiGenerate.mockResolvedValue(
      ok({ jobId: 'j-1', requestId: 'r-1', status: JobStatus.Queued, duplicate: true })
    );
    const result = await generate(
      { slug: 'lila' } as never,
      {
        messageContent: 'hi',
        userId: 'u-1',
      } as never
    );
    expect(result).toEqual({ jobId: 'j-1', requestId: 'r-1', duplicate: true });
  });

  it('gives up immediately on a non-retryable 4xx', async () => {
    mockServiceClient.aiGenerate.mockResolvedValue(makeErr(400, 'bad request'));
    await expect(
      generate({ slug: 'lila' } as never, { messageContent: 'hi' } as never)
    ).rejects.toThrow('Gateway request failed');
    expect(mockServiceClient.aiGenerate).toHaveBeenCalledTimes(1);
  });

  it('retries a transient failure, then succeeds', async () => {
    vi.useFakeTimers();
    try {
      mockServiceClient.aiGenerate
        .mockResolvedValueOnce({ ok: false, kind: 'network', error: 'x', status: 0 })
        .mockResolvedValueOnce(ok({ jobId: 'j-2', requestId: 'r-2', status: JobStatus.Queued }));

      const promise = generate({ slug: 'lila' } as never, { messageContent: 'hi' } as never);
      await vi.runAllTimersAsync();
      await expect(promise).resolves.toEqual({
        jobId: 'j-2',
        requestId: 'r-2',
        duplicate: false,
      });

      expect(mockServiceClient.aiGenerate).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('adopts a duplicate=true reply returned on a network retry as duplicate=false so the paid job is tracked', async () => {
    vi.useFakeTimers();
    try {
      mockServiceClient.aiGenerate
        .mockResolvedValueOnce({ ok: false, kind: 'network', error: 'ECONNRESET', status: 0 })
        .mockResolvedValueOnce(
          ok({ jobId: 'j-retry', requestId: 'r-retry', status: JobStatus.Queued, duplicate: true })
        );

      const promise = generate({ slug: 'lila' } as never, { messageContent: 'hi' } as never);
      await vi.runAllTimersAsync();
      await expect(promise).resolves.toEqual({
        jobId: 'j-retry',
        requestId: 'r-retry',
        duplicate: false,
      });

      expect(mockServiceClient.aiGenerate).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('throws after exhausting retries on a persistent connection failure (deploy window outlasts the backoff)', async () => {
    vi.useFakeTimers();
    try {
      mockServiceClient.aiGenerate.mockResolvedValue({
        ok: false,
        kind: 'network',
        error: 'fetch failed',
        status: 0,
      });

      const promise = generate({ slug: 'lila' } as never, { messageContent: 'hi' } as never);
      const assertion = expect(promise).rejects.toThrow('Gateway request failed');
      await vi.runAllTimersAsync();
      await assertion;

      // SUBMIT_MAX_ATTEMPTS = 4.
      expect(mockServiceClient.aiGenerate).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  // Submitting creates a paid job. A 5xx and a timeout both mean the request
  // reached a gateway that may already have created one, and the gateway's
  // request-dedup window is shorter than this backoff span — so repeating
  // either could bill twice and post two replies to one message.
  it.each([
    ['a 5xx', () => makeErr(500, 'boom')],
    ['a timeout', () => ({ ok: false, kind: 'timeout', error: 'timed out', status: 0 })],
  ])('does NOT retry %s — the job may already exist', async (_label, failure) => {
    mockServiceClient.aiGenerate.mockResolvedValue(failure());

    await expect(
      generate({ slug: 'lila' } as never, { messageContent: 'hi' } as never)
    ).rejects.toThrow('Gateway request failed');
    expect(mockServiceClient.aiGenerate).toHaveBeenCalledTimes(1);
  });
});

describe('raw-fetch helpers (allow-listed)', () => {
  it('transcribe posts to /api/internal/ai/transcribe?wait=true and returns the transcript', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        jobId: 'jt-1',
        status: JobStatus.Completed,
        result: { content: 'hello world', provider: 'whisper' },
      }),
    } as Response);

    const result = await transcribe([{ url: 'a', contentType: 'audio/ogg' }], 'user-1');

    expect(result.content).toBe('hello world');
    const url = fetchSpy.mock.calls[0][0] as string;
    expect(url).toContain('/api/internal/ai/transcribe?wait=true');
    const body = JSON.parse(String(fetchSpy.mock.calls[0][1]?.body)) as Record<string, unknown>;
    expect(body).not.toHaveProperty('channelId');
  });

  it('transcribe forwards channelId in the request body when provided', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        jobId: 'jt-chan',
        status: JobStatus.Completed,
        result: { content: 'hello channel', provider: 'whisper' },
      }),
    } as Response);

    await transcribe([{ url: 'a', contentType: 'audio/ogg' }], 'user-1', 'chan-42');

    const body = JSON.parse(String(fetchSpy.mock.calls[0][1]?.body)) as Record<string, unknown>;
    expect(body.channelId).toBe('chan-42');
    expect(body).not.toHaveProperty('enforceQuota');
  });

  it('transcribe sends enforceQuota: true in the JSON body when opted in and omits it otherwise', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        jobId: 'jt-quota',
        status: JobStatus.Completed,
        result: { content: 'hello quota', provider: 'voice-engine' },
      }),
    } as Response);

    await transcribe([{ url: 'a', contentType: 'audio/ogg' }], 'user-1', 'chan-42', {
      enforceQuota: true,
    });
    const optedInBody = JSON.parse(String(fetchSpy.mock.calls[0][1]?.body)) as Record<
      string,
      unknown
    >;
    expect(optedInBody.enforceQuota).toBe(true);

    await transcribe([{ url: 'a', contentType: 'audio/ogg' }], 'user-1', 'chan-42', {
      enforceQuota: false,
    });
    const optedOutBody = JSON.parse(String(fetchSpy.mock.calls[1][1]?.body)) as Record<
      string,
      unknown
    >;
    expect(optedOutBody).not.toHaveProperty('enforceQuota');
  });

  it('transcribe reconstructs a TimeoutError from failureReason=timeout', async () => {
    // A failed job RESOLVES (success:false) → arrives as Completed with empty content
    // + failureReason. transcribe must surface it as the typed error so the bot shows
    // "taking too long" rather than the generic message.
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        jobId: 'jt-timeout',
        status: JobStatus.Completed,
        result: { success: false, content: '', failureReason: 'timeout' },
      }),
    } as Response);

    await expect(transcribe([{ url: 'a', contentType: 'audio/ogg' }], 'user-1')).rejects.toThrow(
      TimeoutError
    );
  });

  it('transcribe reconstructs an AudioTooLongError from failureReason=too_long', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        jobId: 'jt-toolong',
        status: JobStatus.Completed,
        result: {
          success: false,
          content: '',
          failureReason: 'too_long',
          error: 'Audio too long (800s). Maximum is 720s.',
        },
      }),
    } as Response);

    await expect(transcribe([{ url: 'a', contentType: 'audio/ogg' }], 'user-1')).rejects.toThrow(
      AudioTooLongError
    );
  });

  it('transcribe reconstructs an AudioTooLargeError from failureReason=too_large', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        jobId: 'jt-toolarge',
        status: JobStatus.Completed,
        result: {
          success: false,
          content: '',
          failureReason: 'too_large',
          error: 'Attachment exceeds download byte cap',
        },
      }),
    } as Response);

    await expect(transcribe([{ url: 'a', contentType: 'audio/ogg' }], 'user-1')).rejects.toThrow(
      AudioTooLargeError
    );
  });

  it('transcribe reconstructs an UnsupportedAudioFormatError from failureReason=unsupported_format', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        jobId: 'jt-unsupported-format',
        status: JobStatus.Completed,
        result: {
          success: false,
          content: '',
          failureReason: 'unsupported_format',
          error: 'Audio format not recognised',
        },
      }),
    } as Response);

    await expect(transcribe([{ url: 'a', contentType: 'audio/ogg' }], 'user-1')).rejects.toThrow(
      UnsupportedAudioFormatError
    );
  });

  it('transcribe reconstructs an SttUnavailableError from failureReason=unavailable', async () => {
    // 'unavailable' means every retry layer already ran server-side — the
    // typed error lets the bot show a retry-aware message instead of the
    // generic "couldn't transcribe".
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        jobId: 'jt-unavailable',
        status: JobStatus.Completed,
        result: { success: false, content: '', failureReason: 'unavailable' },
      }),
    } as Response);

    await expect(transcribe([{ url: 'a', contentType: 'audio/ogg' }], 'user-1')).rejects.toThrow(
      SttUnavailableError
    );
  });

  it('transcribe reconstructs an SttRateLimitError from failureReason=rate_limited', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        jobId: 'jt-rate-limited',
        status: JobStatus.Completed,
        result: {
          success: false,
          content: '',
          failureReason: 'rate_limited',
          error: 'Hourly limit reached for free voice transcription',
        },
      }),
    } as Response);

    await expect(transcribe([{ url: 'a', contentType: 'audio/ogg' }], 'user-1')).rejects.toThrow(
      SttRateLimitError
    );
  });

  it('healthCheck returns true on a 2xx and false on throw', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true } as Response);
    expect(await healthCheck()).toBe(true);
    spy.mockRejectedValue(new Error('down'));
    expect(await healthCheck()).toBe(false);
  });

  it('transcribe keeps the response body out of the thrown Error', async () => {
    const sentinelBody = 'SENTINEL-BODY user said something private';
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: false,
      status: 500,
      text: async () => sentinelBody,
    } as Response);

    await expect(transcribe([{ url: 'a', contentType: 'audio/ogg' }], 'user-1')).rejects.toThrow(
      `Transcription request failed: 500 (${sentinelBody.length} chars)`
    );

    const rejection = await transcribe([{ url: 'a', contentType: 'audio/ogg' }], 'user-1').catch(
      (error: unknown) => error
    );
    expect((rejection as Error).message).not.toContain('SENTINEL-BODY');
  });
});

describe('transcribe — transient-network retry', () => {
  const completedResponse = {
    ok: true,
    json: async () => ({
      jobId: 'jt-1',
      status: JobStatus.Completed,
      result: { content: 'recovered transcript' },
    }),
  } as Response;

  const transientError = (code: string): Error =>
    Object.assign(new Error(`socket ${code}`), { cause: { code } });

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('retries on a transient network error and succeeds on a later attempt', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(transientError('ECONNRESET'))
      .mockResolvedValueOnce(completedResponse);

    const promise = transcribe([{ url: 'a', contentType: 'audio/ogg' }], 'user-1');
    await vi.runAllTimersAsync();
    const result = await promise;

    expect(result.content).toBe('recovered transcript');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('rethrows after exhausting all attempts on persistent transient errors', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(transientError('UND_ERR_SOCKET'));

    const promise = transcribe([{ url: 'a', contentType: 'audio/ogg' }], 'user-1');
    const assertion = expect(promise).rejects.toThrow();
    await vi.runAllTimersAsync();
    await assertion;

    // TRANSCRIBE_MAX_ATTEMPTS = 3 → two loop iterations + one final attempt.
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('does NOT retry a non-transient error (no transient cause code)', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('400 validation failed'));

    const promise = transcribe([{ url: 'a', contentType: 'audio/ogg' }], 'user-1');
    const assertion = expect(promise).rejects.toThrow('400 validation failed');
    await vi.runAllTimersAsync();
    await assertion;

    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('serializes bypassCache and targetMessageId, returns sttEngine/sttVersion, and rejects whitespace-only content', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          jobId: 'jt-meta',
          status: JobStatus.Completed,
          result: {
            content: 'fresh words',
            provider: 'voice-engine',
            sttEngine: 'parakeet-cpp',
            sttVersion: 'parakeet.cpp-v0.6.1/tdt-0.6b-v3-q8_0',
            footerStyle: 'compact',
          },
        }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          jobId: 'jt-blank',
          status: JobStatus.Completed,
          result: {
            content: '   \n\t ',
          },
        }),
      } as Response);

    const okResult = await transcribe([{ url: 'a', contentType: 'audio/ogg' }], 'user-1', 'ch-1', {
      enforceQuota: true,
      bypassCache: true,
      targetMessageId: 'target-123',
    });

    expect(okResult).toEqual({
      content: 'fresh words',
      provider: 'voice-engine',
      sttEngine: 'parakeet-cpp',
      sttVersion: 'parakeet.cpp-v0.6.1/tdt-0.6b-v3-q8_0',
      footerStyle: 'compact',
      metadata: undefined,
    });
    expect(JSON.parse(String(fetchSpy.mock.calls[0][1]?.body))).toEqual({
      attachments: [{ url: 'a', contentType: 'audio/ogg' }],
      userId: 'user-1',
      channelId: 'ch-1',
      enforceQuota: true,
      bypassCache: true,
      targetMessageId: 'target-123',
    });

    await expect(
      transcribe([{ url: 'a', contentType: 'audio/ogg' }], 'user-1', 'ch-1')
    ).rejects.toThrow('No transcript in job result');
  });
});

describe('requestTtsRegeneration', () => {
  const USER = { id: '900000000000000001', username: 'Lila Ü', displayName: 'Lila ✨', bot: false };
  const REQUEST = { messageId: '444444444444444444' };
  const REQUEST_ID = '5b1c0f7e-3a52-4d0e-9a39-0d2f6c1b7a10';
  // Captured at import time: the module builds its dispatcher once.
  const dispatcherOptions = undiciMocks.agentOptions[0] as {
    headersTimeout: number;
    bodyTimeout: number;
  };

  function respond(init: { ok: boolean; status?: number; body?: unknown; text?: string }): void {
    undiciMocks.fetch.mockResolvedValue({
      ok: init.ok,
      status: init.status ?? (init.ok ? 200 : 502),
      json: vi.fn().mockResolvedValue(init.body),
      text: vi.fn().mockResolvedValue(init.text ?? ''),
    });
  }

  it('posts the request body with forwarded-identity headers to the regen route', async () => {
    respond({ ok: true, body: { status: 'skipped' } });

    await expect(requestTtsRegeneration(USER, REQUEST, REQUEST_ID)).resolves.toEqual({
      status: 'skipped',
    });

    expect(undiciMocks.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = undiciMocks.fetch.mock.calls[0];
    expect(String(url)).toMatch(/\/api\/user\/history\/tts-regenerate$/);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual(REQUEST);
    expect(init.headers).toMatchObject({
      'X-Service-Auth': 'test-secret',
      'X-Request-ID': REQUEST_ID,
      'X-User-Id': USER.id,
      'X-User-Username': encodeURIComponent(USER.username),
      'X-User-DisplayName': encodeURIComponent(USER.displayName),
      'X-User-Is-Bot': 'false',
    });
  });

  it('returns a regenerated result that matches the contract', async () => {
    const body = {
      status: 'regenerated',
      key: 'tts-audio:job-1',
      contentType: 'audio/ogg',
      personalitySlug: 'my-char',
    };
    respond({ ok: true, body });

    await expect(requestTtsRegeneration(USER, REQUEST, REQUEST_ID)).resolves.toEqual(body);
  });

  it('throws on a non-2xx without echoing the response body', async () => {
    respond({ ok: false, status: 504, text: 'secret upstream detail' });

    const error = await requestTtsRegeneration(USER, REQUEST, REQUEST_ID).catch((e: Error) => e);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('504');
    expect((error as Error).message).not.toContain('secret upstream detail');
  });

  it('throws when the response does not match the contract', async () => {
    respond({ ok: true, body: { status: 'regenerated' } });

    await expect(requestTtsRegeneration(USER, REQUEST, REQUEST_ID)).rejects.toThrow(
      'did not match its contract'
    );
  });

  describe('long-poll timeout seam', () => {
    it('carries an AbortSignal created with the TTS_REGENERATE budget', async () => {
      // AbortSignal.timeout runs on an internal timer that fake timers do not
      // drive, so the budget is pinned through the argument it is created with.
      const realSignal = AbortSignal.timeout(GATEWAY_TIMEOUTS.TTS_REGENERATE);
      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(realSignal);
      respond({ ok: true, body: { status: 'skipped' } });

      await requestTtsRegeneration(USER, REQUEST, REQUEST_ID);

      expect(timeoutSpy).toHaveBeenCalledWith(GATEWAY_TIMEOUTS.TTS_REGENERATE);
      const signal = undiciMocks.fetch.mock.calls[0][1].signal as AbortSignal;
      expect(signal).toBe(realSignal);
      expect(signal.aborted).toBe(false);
      timeoutSpy.mockRestore();
    });

    it('passes a dispatcher whose socket timeouts outlast the abort budget', async () => {
      respond({ ok: true, body: { status: 'skipped' } });

      await requestTtsRegeneration(USER, REQUEST, REQUEST_ID);

      const init = undiciMocks.fetch.mock.calls[0][1];
      // The dispatcher in the call is the one built with the raised timeouts.
      expect(init.dispatcher).toBeDefined();
      expect(undiciMocks.agentOptions).toHaveLength(1);
      expect(dispatcherOptions.headersTimeout).toBeGreaterThan(GATEWAY_TIMEOUTS.TTS_REGENERATE);
      expect(dispatcherOptions.bodyTimeout).toBeGreaterThan(GATEWAY_TIMEOUTS.TTS_REGENERATE);
      // undici's defaults (300s) would kill a long synthesis; ours must exceed them.
      expect(dispatcherOptions.headersTimeout).toBeGreaterThan(300_000);
    });
  });
});
