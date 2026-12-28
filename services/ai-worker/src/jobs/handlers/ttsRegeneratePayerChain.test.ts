/**
 * Real-chain test for who pays for a voice regeneration.
 *
 * Runs the job handler through key resolution, the synthesis runner, the
 * dispatcher, the provider registry, the real providers and their HTTP
 * clients. Only the outside world is faked: `fetch`, Redis, key storage, the
 * DB-backed resolvers, config, ffmpeg normalization and the logger.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Job } from 'bullmq';
import { AIProvider } from '@tzurot/common-types/constants/ai';
import { JobType } from '@tzurot/common-types/constants/queue';
import type { TtsRegenerateJobData, TtsRegenerateResult } from '@tzurot/common-types/types/jobs';
import {
  buildTtsVoiceName,
  buildVoiceKey,
  computeVoiceVersion,
} from '@tzurot/common-types/utils/ttsVoiceKey';
import { NoApiKeyAvailableError } from '../../services/ApiKeyResolver.js';
import { resetTtsProviderRegistry } from '../../services/voice/ttsProviderRegistry.js';
import { resetVoiceEngineClient } from '../../services/voice/VoiceEngineClient.js';
import { processTtsRegenerateJob, type TtsRegenerateJobDeps } from './TtsRegenerateJob.js';

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  };
});

vi.mock('@tzurot/common-types/config/config', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/config/config')>(
    '@tzurot/common-types/config/config'
  );
  return {
    ...actual,
    getConfig: () => ({
      GATEWAY_URL: 'http://gateway.test',
      INTERNAL_SERVICE_SECRET: 'service-secret',
      VOICE_ENGINE_URL: 'http://voice-engine.test',
    }),
  };
});

vi.mock('../../redis.js', () => ({
  redisService: {
    storeTTSAudio: async (jobId: string) => `tts-audio:${jobId}`,
  },
}));

vi.mock('../../services/voice/audioNormalizer.js', () => ({
  normalizeLoudness: async (audio: Buffer) => audio,
}));

type Provider = 'elevenlabs' | 'mistral';

const AUTHOR = '900000000000000101';
const PAYER = '900000000000000202';
const PERSONALITY_ID = '8d4f2a88-0000-4000-8000-00000000f201';
const CHANNEL_ID = '123456789012345671';
const SLUG = 'test-slug';
/** The bytes the gateway fake serves as the character's voice sample. */
const SAMPLE = new Uint8Array([9, 9, 9]);
const VOICE_VERSION = computeVoiceVersion(SAMPLE);
const VOICE_NAME = buildTtsVoiceName(SLUG, VOICE_VERSION);
const FOUND_VOICE_ID = 'found-voice-id';

const KEYS: Record<string, Record<Provider, string>> = {
  [AUTHOR]: { elevenlabs: 'author-elevenlabs-key', mistral: 'author-mistral-key' },
  [PAYER]: { elevenlabs: 'payer-elevenlabs-key', mistral: 'payer-mistral-key' },
};
const AUTHOR_KEYS = Object.values(KEYS[AUTHOR]);

const PROVIDER_HOSTS: Record<Provider, string> = {
  elevenlabs: 'api.elevenlabs.io',
  mistral: 'api.mistral.ai',
};

interface RecordedRequest {
  host: string;
  method: string;
  path: string;
  auth: string | null;
  body: unknown;
}

interface Voice {
  id: string;
  name: string;
}

let requests: RecordedRequest[] = [];
let unrouted: string[] = [];
/** Voices per account, keyed by the raw API key. */
let accounts = new Map<string, Voice[]>();
let listFails = false;

const audio = (): Response => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });

function voiceList(key: string, shape: (voice: Voice) => object, field: string): Response {
  if (listFails) {
    return Response.json({ detail: 'list unavailable' }, { status: 500 });
  }
  return Response.json({ [field]: (accounts.get(key) ?? []).map(shape) });
}

function route(request: RecordedRequest): Response | undefined {
  const { host, method, path, auth } = request;
  const key = (auth ?? '').replace('Bearer ', '');
  const call = `${method} ${path}`;

  if (host === PROVIDER_HOSTS.elevenlabs) {
    if (call === 'GET /v1/voices') {
      return voiceList(key, v => ({ voice_id: v.id, name: v.name }), 'voices');
    }
    if (call === 'POST /v1/voices/add') {
      return Response.json({ voice_id: 'cloned-voice-id' });
    }
    if (method === 'DELETE' && path.startsWith('/v1/voices/')) {
      return Response.json({});
    }
    if (method === 'POST' && path.startsWith('/v1/text-to-speech/')) {
      return audio();
    }
  }
  if (host === PROVIDER_HOSTS.mistral) {
    if (call === 'GET /v1/audio/voices') {
      return voiceList(key, v => ({ id: v.id, name: v.name, user_id: 'u' }), 'items');
    }
    if (call === 'POST /v1/audio/voices') {
      return Response.json({ id: 'cloned-voice-id' });
    }
    if (method === 'DELETE' && path.startsWith('/v1/audio/voices/')) {
      return Response.json({});
    }
    if (call === 'POST /v1/audio/speech') {
      return Response.json({ audio_data: Buffer.from('mistral-audio').toString('base64') });
    }
  }
  if (host === 'gateway.test' && call === `GET /voice-references/${SLUG}/version`) {
    return Response.json({ version: VOICE_VERSION });
  }
  if (host === 'gateway.test' && call === `GET /voice-references/${SLUG}`) {
    return new Response(SAMPLE, {
      status: 200,
      headers: { 'content-type': 'audio/mpeg' },
    });
  }
  if (host === 'voice-engine.test') {
    if (call === 'GET /health') {
      return Response.json({ asr_loaded: true, tts_loaded: true });
    }
    if (call === 'GET /v1/voices') {
      return Response.json({ voices: [{ id: buildVoiceKey(SLUG, VOICE_VERSION) }] });
    }
    if (call === 'POST /v1/tts') {
      return audio();
    }
  }
  return undefined;
}

async function fakeFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
  const url = new URL(input);
  const headers = new Headers(init.headers);
  const request: RecordedRequest = {
    host: url.hostname,
    method: init.method ?? 'GET',
    path: url.pathname,
    auth: headers.get('xi-api-key') ?? headers.get('authorization'),
    body: init.body,
  };
  requests.push(request);
  const response = route(request);
  if (response === undefined) {
    // Recorded as well as thrown: the dispatcher swallows provider errors.
    unrouted.push(`${request.method} ${url.href}`);
    throw new Error('unrouted request');
  }
  return response;
}

interface Scenario {
  provider: Provider;
  payerUserId: string;
  /** Keys each user holds; a missing entry means none for that provider. */
  keys: Record<string, Partial<Record<Provider, string>>>;
}

async function runJob(scenario: Scenario): Promise<{
  result: TtsRegenerateResult;
  askedIds: string[];
  configReaders: unknown[];
  overrideReaders: unknown[];
}> {
  const { provider, payerUserId, keys } = scenario;
  const resolveApiKey = vi.fn(async (userId: string, aiProvider: AIProvider) => {
    const id: Provider = aiProvider === AIProvider.ElevenLabs ? 'elevenlabs' : 'mistral';
    const apiKey = keys[userId]?.[id];
    if (apiKey === undefined) {
      throw new NoApiKeyAvailableError('no key');
    }
    return { apiKey, isGuestMode: false, source: 'user' };
  });
  const resolveConfig = vi.fn().mockResolvedValue({
    config: { provider, modelId: null, advancedParameters: {}, source: 'user-default' },
  });
  const resolveOverrides = vi.fn().mockResolvedValue({ voiceResponseMode: 'always' });
  const deps = {
    prisma: {
      personality: {
        findFirst: vi.fn().mockResolvedValue({ voiceEnabled: true, slug: SLUG }),
      },
    },
    ttsConfigResolver: { resolveConfig },
    apiKeyResolver: { resolveApiKey },
    cascadeResolver: { resolveOverrides },
  } as unknown as TtsRegenerateJobDeps;

  const data: TtsRegenerateJobData = {
    requestId: 'req-regen-1',
    jobType: JobType.TtsRegenerate,
    responseDestination: { type: 'api' },
    text: 'The edited reply text.',
    userId: AUTHOR,
    payerUserId,
    personalityId: PERSONALITY_ID,
    channelId: CHANNEL_ID,
  };
  // The handler reads only the id and the data of the BullMQ job.
  const job = { id: 'tts-regenerate-job-1', data } as unknown as Job<TtsRegenerateJobData>;

  let settled = false;
  const run = processTtsRegenerateJob(job, deps).finally(() => {
    settled = true;
  });
  run.catch(() => undefined);
  // Stepped rather than run-all: run-all would also fire the 300s budget timer.
  for (let step = 0; step < 100 && !settled; step++) {
    await vi.advanceTimersByTimeAsync(500);
  }
  if (!settled) {
    throw new Error('job did not settle');
  }
  return {
    result: await run,
    askedIds: [...new Set(resolveApiKey.mock.calls.map(call => call[0]))],
    configReaders: resolveConfig.mock.calls.map(call => call[0] as unknown),
    overrideReaders: resolveOverrides.mock.calls.map(call => call[0] as unknown),
  };
}

const requestsTo = (provider: Provider): RecordedRequest[] =>
  requests.filter(r => r.host === PROVIDER_HOSTS[provider]);

const cloneRequests = (): RecordedRequest[] =>
  requests.filter(
    r =>
      r.method === 'POST' &&
      ((r.host === PROVIDER_HOSTS.elevenlabs && r.path === '/v1/voices/add') ||
        (r.host === PROVIDER_HOSTS.mistral && r.path === '/v1/audio/voices'))
  );

const deleteRequests = (): RecordedRequest[] => requests.filter(r => r.method === 'DELETE');

/** The voice id each synthesis request named (path for one API, body for the other). */
function synthesizedVoiceIds(provider: Provider): string[] {
  return requestsTo(provider).flatMap(r => {
    if (provider === 'elevenlabs') {
      const prefix = '/v1/text-to-speech/';
      return r.path.startsWith(prefix) ? [r.path.slice(prefix.length)] : [];
    }
    return r.path === '/v1/audio/speech'
      ? [(JSON.parse(String(r.body)) as { voice_id: string }).voice_id]
      : [];
  });
}

function authorKeyRequests(): RecordedRequest[] {
  return requests.filter(r => AUTHOR_KEYS.some(key => r.auth?.endsWith(key) === true));
}

describe.each<Provider>(['elevenlabs', 'mistral'])(
  'voice regeneration payer, author configured for %s',
  provider => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.stubGlobal('fetch', fakeFetch);
      resetTtsProviderRegistry();
      resetVoiceEngineClient();
      requests = [];
      unrouted = [];
      accounts = new Map();
      listFails = false;
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    });

    /** Assertions every operator case shares; the key-id set comes first. */
    function expectPayerOnly(run: Awaited<ReturnType<typeof runJob>>): void {
      expect(run.askedIds).toEqual([PAYER]);
      expect(unrouted).toEqual([]);
      expect(run.configReaders).toEqual([AUTHOR]);
      expect(run.overrideReaders).toEqual([AUTHOR]);
      expect(authorKeyRequests()).toEqual([]);
      expect(cloneRequests()).toEqual([]);
      expect(deleteRequests()).toEqual([]);
    }

    it("uses a voice already in the operator's account, with the operator's key", async () => {
      accounts.set(KEYS[PAYER][provider], [{ id: FOUND_VOICE_ID, name: VOICE_NAME }]);

      const run = await runJob({ provider, payerUserId: PAYER, keys: KEYS });

      expectPayerOnly(run);
      expect(run.result.providerUsed).toBe(provider);
      expect(synthesizedVoiceIds(provider)).toEqual([FOUND_VOICE_ID]);
      expect([...new Set(requestsTo(provider).map(r => r.auth?.replace('Bearer ', '')))]).toEqual([
        KEYS[PAYER][provider],
      ]);
    });

    it("falls to self-hosted when the operator's account lacks the voice", async () => {
      accounts.set(KEYS[PAYER][provider], [{ id: 'other-id', name: 'tzurot-other-slug' }]);

      const run = await runJob({ provider, payerUserId: PAYER, keys: KEYS });

      expectPayerOnly(run);
      expect(run.result.providerUsed).toBe('self-hosted');
      expect(synthesizedVoiceIds(provider)).toEqual([]);
    });

    it('falls to self-hosted when listing voices fails', async () => {
      listFails = true;

      const run = await runJob({ provider, payerUserId: PAYER, keys: KEYS });

      expectPayerOnly(run);
      expect(run.result.providerUsed).toBe('self-hosted');
      expect(synthesizedVoiceIds(provider)).toEqual([]);
    });

    it("sends the provider nothing when only the author holds that provider's key", async () => {
      const other: Provider = provider === 'elevenlabs' ? 'mistral' : 'elevenlabs';

      const run = await runJob({
        provider,
        payerUserId: PAYER,
        keys: { [AUTHOR]: KEYS[AUTHOR], [PAYER]: { [other]: KEYS[PAYER][other] } },
      });

      expectPayerOnly(run);
      expect(requestsTo(provider)).toEqual([]);
      expect(run.result.providerUsed).toBe('self-hosted');
    });

    it('still clones when the author regenerates their own reply', async () => {
      const run = await runJob({ provider, payerUserId: AUTHOR, keys: KEYS });

      expect(run.askedIds).toEqual([AUTHOR]);
      expect(unrouted).toEqual([]);
      expect(cloneRequests()).toHaveLength(1);
      expect(deleteRequests()).toEqual([]);
      expect(run.result.providerUsed).toBe(provider);
      expect(synthesizedVoiceIds(provider)).toEqual(['cloned-voice-id']);
    });
  }
);
