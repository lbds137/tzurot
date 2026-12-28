/**
 * VoiceCleanupJob seam test. Runs the real chain: processVoiceCleanupJob,
 * findVoiceVersion, VoiceEngineClient.deleteVoices, the TTS provider registry
 * and VoiceRegistrationService. Only the global fetch, the env config and time
 * are faked. The assertions are on the HTTP calls the engine and gateway see.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Job } from 'bullmq';
import type { VoiceCleanupJobData } from '@tzurot/common-types/types/jobs';
import { JobType } from '@tzurot/common-types/constants/queue';
import * as configModule from '@tzurot/common-types/config/config';
import { type EnvConfig } from '@tzurot/common-types/config/config';
import { buildVoiceKey, computeVoiceVersion } from '@tzurot/common-types/utils/ttsVoiceKey';
import { resetVoiceEngineClient } from '../../services/voice/VoiceEngineClient.js';
import {
  resetTtsProviderRegistry,
  ttsProviderRegistry,
} from '../../services/voice/ttsProviderRegistry.js';
import type { SelfHostedTtsProvider } from '../../services/voice/providers/SelfHostedTtsProvider.js';
import { processVoiceCleanupJob } from './VoiceCleanupJob.js';

const GATEWAY = 'http://gateway.test';
const ENGINE = 'http://engine.test';
const VERSION = computeVoiceVersion(new Uint8Array(100));

type PrepareCtx = Parameters<SelfHostedTtsProvider['prepare']>[0];

/** What the gateway's /version route answers for the next call. */
let gatewayVersion: { status: number; body: unknown };

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Route one fetch by origin and pathname; anything unexpected fails loudly. */
function respond(input: string | URL | Request, init?: RequestInit): Response {
  const url = new URL(String(input));
  const method = init?.method ?? 'GET';

  if (url.origin === GATEWAY) {
    if (url.pathname.endsWith('/version')) {
      return jsonResponse(gatewayVersion.status, gatewayVersion.body);
    }
    if (url.pathname.startsWith('/voice-references/')) {
      return new Response(new Uint8Array(100), {
        status: 200,
        headers: { 'content-type': 'audio/wav' },
      });
    }
  }

  if (url.origin === ENGINE) {
    if (url.pathname === '/health') {
      return jsonResponse(200, { asr_loaded: true, tts_loaded: true });
    }
    if (url.pathname === '/v1/voices' && method === 'GET') {
      return jsonResponse(200, { voices: [] });
    }
    if (url.pathname === '/v1/voices/register' && method === 'POST') {
      return jsonResponse(200, {});
    }
    if (url.pathname.startsWith('/v1/voices/') && method === 'DELETE') {
      return jsonResponse(200, {});
    }
  }

  throw new Error(`unexpected fetch in seam test: ${method} ${url.href}`);
}

/** Engine-side HTTP calls made so far, as `METHOD path?query` strings. */
function engineCalls(fetchMock: ReturnType<typeof vi.fn>, method: string): string[] {
  return fetchMock.mock.calls
    .map(([input, init]) => {
      const url = new URL(String(input));
      return { url, method: init?.method ?? 'GET' };
    })
    .filter(({ url, method: m }) => url.origin === ENGINE && m === method)
    .map(({ url }) => `${url.pathname}${url.search}`);
}

function makeJob(slugs: string[]): Job<VoiceCleanupJobData> {
  return {
    id: 'voice-cleanup-seam-1',
    data: {
      requestId: 'req-1',
      jobType: JobType.VoiceCleanup,
      responseDestination: { type: 'api' },
      version: 1,
      slugs,
    },
  } as unknown as Job<VoiceCleanupJobData>;
}

/**
 * Run the job to completion. Fake timers are advanced so the gateway retry
 * backoff for 5xx responses fires. Resolves to the job's result or its error.
 */
async function runJob(slugs: string[]): Promise<unknown> {
  const outcome = processVoiceCleanupJob(makeJob(slugs)).then(
    result => result,
    (error: unknown) => error
  );
  await vi.runAllTimersAsync();
  return outcome;
}

describe('VoiceCleanupJob seam (real chain, fetch faked)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    fetchMock = vi.fn(respond);
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(configModule, 'getConfig').mockReturnValue({
      GATEWAY_URL: GATEWAY,
      INTERNAL_SERVICE_SECRET: 'seam-secret',
      VOICE_ENGINE_URL: ENGINE,
    } as unknown as EnvConfig);
    resetVoiceEngineClient();
    resetTtsProviderRegistry();
    gatewayVersion = { status: 200, body: { version: VERSION } };
  });

  afterEach(() => {
    resetTtsProviderRegistry();
    resetVoiceEngineClient();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('(a) gateway returns a version: DELETE keeps that versioned voice', async () => {
    const result = await runJob(['alpha']);

    expect(engineCalls(fetchMock, 'DELETE')).toEqual([
      `/v1/voices/alpha?keep=${buildVoiceKey('alpha', VERSION)}`,
    ]);
    expect(result).toEqual({ requestId: 'req-1', success: true, status: 'cleaned', slugCount: 1 });
  });

  it('(b) gateway 404 (no sample): DELETE carries no keep', async () => {
    gatewayVersion = { status: 404, body: { error: 'NOT_FOUND' } };

    const result = await runJob(['alpha']);

    expect(engineCalls(fetchMock, 'DELETE')).toEqual(['/v1/voices/alpha']);
    expect(result).toEqual({ requestId: 'req-1', success: true, status: 'cleaned', slugCount: 1 });
  });

  it('(c) gateway 500: no DELETE is sent and the job rejects', async () => {
    gatewayVersion = { status: 500, body: { error: 'INTERNAL' } };

    const outcome = await runJob(['alpha']);

    expect(engineCalls(fetchMock, 'DELETE')).toEqual([]);
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toContain('500');
  });

  it('(d) a slug registered before the job is registered with the engine again after it', async () => {
    const provider = ttsProviderRegistry.getProvider('self-hosted');
    if (provider === undefined) {
      throw new Error('self-hosted provider missing from registry; VOICE_ENGINE_URL not picked up');
    }
    const ctx = { slug: 'alpha', voiceVersion: VERSION } as unknown as PrepareCtx;

    await provider.prepare(ctx);
    expect(engineCalls(fetchMock, 'GET').filter(p => p === '/v1/voices')).toHaveLength(1);
    expect(engineCalls(fetchMock, 'POST')).toEqual(['/v1/voices/register']);

    await runJob(['alpha']);

    await provider.prepare(ctx);
    expect(engineCalls(fetchMock, 'GET').filter(p => p === '/v1/voices')).toHaveLength(2);
    expect(engineCalls(fetchMock, 'POST')).toEqual(['/v1/voices/register', '/v1/voices/register']);
  });
});
