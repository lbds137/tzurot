/**
 * A replaced or removed voice sample takes effect on the next reply.
 *
 * Runs the synthesis runner, the dispatcher and the providers for real, with
 * the same provider instances across replies, so their 30-minute caches are
 * warm when the sample changes. Only HTTP, Redis and ffmpeg are faked. The
 * fakes are stateful: each voice id is backed by the bytes it was made from,
 * and synthesis records which bytes it spoke with.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { TtsProviderId } from '@tzurot/common-types/services/tts/TtsProvider';
import type { AudioProviderId } from '@tzurot/common-types/types/audio-provider';
import { computeVoiceVersion } from '@tzurot/common-types/utils/ttsVoiceKey';
import { synthesizeAndStoreTtsAudio } from './ttsSynthesisRunner.js';
import { resetTtsProviderRegistry } from './ttsProviderRegistry.js';
import { resetVoiceEngineClient } from './VoiceEngineClient.js';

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
  redisService: { storeTTSAudio: async (jobId: string) => `tts-audio:${jobId}` },
}));

vi.mock('./audioNormalizer.js', () => ({
  normalizeLoudness: async (audio: Buffer) => audio,
}));

const SLUG = 'emily';
const SAMPLE_A = 'sample-A';
const SAMPLE_B = 'sample-B';

/** The character's stored sample; `null` once removed. */
let storedSample: string | null = SAMPLE_A;
/** Provider and engine voices: id to name and the sample each was made from. */
let voices = new Map<string, { name: string; sample: string }>();
/** The sample behind each synthesis request, in order. */
let spoken: (string | undefined)[] = [];
let unrouted: string[] = [];
let cloneCount = 0;

function addVoice(name: string, sample: string): string {
  cloneCount += 1;
  const id = `voice-${cloneCount}`;
  voices.set(id, { name, sample });
  return id;
}

function speak(voiceId: string): Response | undefined {
  const voice = voices.get(voiceId);
  if (voice === undefined) {
    return Response.json({ detail: 'unknown voice' }, { status: 404 });
  }
  spoken.push(voice.sample);
  return undefined;
}

const audio = (): Response => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });

function gateway(path: string): Response {
  if (storedSample === null) {
    return Response.json({ error: 'NOT_FOUND' }, { status: 404 });
  }
  if (path === `/voice-references/${SLUG}/version`) {
    return Response.json({ version: computeVoiceVersion(Buffer.from(storedSample)) });
  }
  return new Response(Buffer.from(storedSample), {
    status: 200,
    headers: { 'content-type': 'audio/mpeg' },
  });
}

async function engine(call: string, body: unknown): Promise<Response | undefined> {
  const form = body as FormData;
  if (call === 'GET /health') {
    return Response.json({ asr_loaded: true, tts_loaded: true });
  }
  if (call === 'GET /v1/voices') {
    return Response.json({ voices: [...voices.keys()].map(id => ({ id })) });
  }
  if (call === 'POST /v1/voices/register') {
    const id = String(form.get('voice_id'));
    voices.set(id, { name: id, sample: await (form.get('audio') as Blob).text() });
    return Response.json({ status: 'ok', voice_id: id });
  }
  if (call === 'POST /v1/tts') {
    return speak(String(form.get('voice_id'))) ?? audio();
  }
  return undefined;
}

async function elevenLabs(
  method: string,
  path: string,
  body: unknown
): Promise<Response | undefined> {
  if (method === 'GET' && path === '/v1/voices') {
    return Response.json({
      voices: [...voices].map(([id, v]) => ({ voice_id: id, name: v.name })),
    });
  }
  if (method === 'POST' && path === '/v1/voices/add') {
    const form = body as FormData;
    const sample = await (form.get('files') as Blob).text();
    return Response.json({ voice_id: addVoice(String(form.get('name')), sample) });
  }
  if (method === 'DELETE' && path.startsWith('/v1/voices/')) {
    voices.delete(path.slice('/v1/voices/'.length));
    return Response.json({});
  }
  const speech = '/v1/text-to-speech/';
  if (method === 'POST' && path.startsWith(speech)) {
    return speak(path.slice(speech.length)) ?? audio();
  }
  return undefined;
}

function mistral(method: string, path: string, body: unknown): Response | undefined {
  if (method === 'GET' && path === '/v1/audio/voices') {
    return Response.json({
      items: [...voices].map(([id, v]) => ({ id, name: v.name, user_id: 'u' })),
    });
  }
  if (method === 'POST' && path === '/v1/audio/voices') {
    const sent = JSON.parse(String(body)) as { name: string; sample_audio: string };
    const sample = Buffer.from(sent.sample_audio, 'base64').toString();
    return Response.json({ id: addVoice(sent.name, sample) });
  }
  if (method === 'DELETE' && path.startsWith('/v1/audio/voices/')) {
    voices.delete(path.slice('/v1/audio/voices/'.length));
    return Response.json({});
  }
  if (method === 'POST' && path === '/v1/audio/speech') {
    const { voice_id: voiceId } = JSON.parse(String(body)) as { voice_id: string };
    return (
      speak(voiceId) ?? Response.json({ audio_data: Buffer.from('speech').toString('base64') })
    );
  }
  return undefined;
}

async function fakeFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
  const url = new URL(input);
  const method = init.method ?? 'GET';
  let response: Response | undefined;
  if (url.hostname === 'gateway.test') {
    response = gateway(url.pathname);
  } else if (url.hostname === 'voice-engine.test') {
    response = await engine(`${method} ${url.pathname}`, init.body);
  } else if (url.hostname === 'api.elevenlabs.io') {
    response = await elevenLabs(method, url.pathname, init.body);
  } else if (url.hostname === 'api.mistral.ai') {
    response = mistral(method, url.pathname, init.body);
  }
  if (response === undefined) {
    // Recorded as well as thrown: the dispatcher swallows provider errors.
    unrouted.push(`${method} ${url.href}`);
    throw new Error('unrouted request');
  }
  return response;
}

async function reply(provider: TtsProviderId): Promise<string | undefined> {
  const keys = new Map<AudioProviderId, string>(
    provider === 'self-hosted' ? [] : [[provider as AudioProviderId, 'byok-key']]
  );
  const run = synthesizeAndStoreTtsAudio({
    text: 'Hello there.',
    slug: SLUG,
    resolvedConfig: { provider, modelId: null, advancedParameters: {}, source: 'user-default' },
    audioProviderKeys: keys,
    jobId: 'job-1',
  }).then(outcome => outcome?.providerUsed);
  run.catch(() => undefined);
  // Stepped rather than run-all: run-all would also fire the 300s budget timer.
  await vi.advanceTimersByTimeAsync(5_000);
  return run;
}

describe.each<TtsProviderId>(['self-hosted', 'elevenlabs', 'mistral'])(
  'voice sample replacement on %s',
  provider => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.stubGlobal('fetch', fakeFetch);
      resetTtsProviderRegistry();
      resetVoiceEngineClient();
      storedSample = SAMPLE_A;
      voices = new Map();
      spoken = [];
      unrouted = [];
      cloneCount = 0;
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    it('speaks the new sample on the next reply, and nothing once removed', async () => {
      await expect(reply(provider)).resolves.toBe(provider);

      storedSample = SAMPLE_B;
      await expect(reply(provider)).resolves.toBe(provider);

      expect(spoken).toEqual([SAMPLE_A, SAMPLE_B]);

      storedSample = null;
      await expect(reply(provider)).rejects.toThrow('404');

      expect(spoken).toEqual([SAMPLE_A, SAMPLE_B]);
      expect(unrouted).toEqual([]);
    });
  }
);
