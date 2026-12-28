/**
 * Real-chain test: an unreadable ElevenLabs voice list, through the real
 * dispatcher, the real ElevenLabsTtsProvider and the real ElevenLabsVoiceService.
 * Only the ElevenLabs HTTP client, the gateway fetch and the self-hosted
 * provider are faked. Pins that a failed list sends no clone or delete to the
 * account and that the reply is voiced by the self-hosted fallback.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  buildPreparedVoiceId,
  type ResolvedTtsConfig,
  type TtsProvider,
} from '@tzurot/common-types/services/tts/TtsProvider';
import { type AudioProviderId } from '@tzurot/common-types/types/audio-provider';
import { ElevenLabsApiError } from './ElevenLabsClient.js';
import { ElevenLabsVoiceService } from './ElevenLabsVoiceService.js';
import { ElevenLabsTtsProvider } from './providers/ElevenLabsTtsProvider.js';
import { dispatchTts, type TtsProviderRegistry } from './TtsDispatcher.js';

vi.mock('@tzurot/common-types/config/config', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/config/config')>(
    '@tzurot/common-types/config/config'
  );
  return {
    ...actual,
    getConfig: () => ({
      GATEWAY_URL: 'http://localhost:3000',
      INTERNAL_SERVICE_SECRET: 'test-secret',
    }),
  };
});

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      trace: vi.fn(),
      fatal: vi.fn(),
    }),
  };
});

const mockListVoices = vi.fn();
const mockCloneVoice = vi.fn();
const mockDeleteVoice = vi.fn();
const mockTTS = vi.fn();

vi.mock('./ElevenLabsClient.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./ElevenLabsClient.js')>();
  return {
    ...actual,
    elevenLabsListVoices: (...args: unknown[]) => mockListVoices(...args),
    elevenLabsCloneVoice: (...args: unknown[]) => mockCloneVoice(...args),
    elevenLabsDeleteVoice: (...args: unknown[]) => mockDeleteVoice(...args),
    elevenLabsTTS: (...args: unknown[]) => mockTTS(...args),
  };
});

const mockFetch = vi.fn();
global.fetch = mockFetch;

const elevenlabsConfig: ResolvedTtsConfig = {
  provider: 'elevenlabs',
  modelId: 'eleven_v3',
  advancedParameters: {},
  source: 'user-personality',
};

const audioKeys: ReadonlyMap<AudioProviderId, string> = new Map([['elevenlabs', 'sk-el']]);

/** Stand-in for the self-hosted voice engine: always available, fixed audio. */
function makeSelfHostedStub(): TtsProvider {
  return {
    id: 'self-hosted',
    displayName: 'self-hosted (stub)',
    capabilities: {
      maxCharacters: 5000,
      requiresPrepare: false,
      supportsReferenceAudio: false,
      outputFormat: 'wav',
    },
    isAvailable: () => true,
    canHandle: () => true,
    prepare: async () => buildPreparedVoiceId('self-hosted', 'stub-voice'),
    synthesize: async () => Buffer.from('self-hosted-audio'),
  };
}

function makeRegistry(providers: TtsProvider[]): TtsProviderRegistry {
  const byId = new Map(providers.map(p => [p.id, p]));
  return {
    getProvider: id => byId.get(id),
    listProviderIds: () => providers.map(p => p.id),
  };
}

describe('dispatchTts with an unreadable ElevenLabs voice list', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mockFetch.mockResolvedValue({
      ok: true,
      arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(100)),
      headers: { get: vi.fn().mockReturnValue('audio/wav') },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('falls back to the self-hosted voice with no clone, no delete and no reference fetch', async () => {
    mockListVoices.mockRejectedValue(new ElevenLabsApiError(503, 'Service Unavailable'));
    const elevenlabs = new ElevenLabsTtsProvider(new ElevenLabsVoiceService());
    const selfHosted = makeSelfHostedStub();

    const pending = dispatchTts({
      text: 'hello',
      resolvedConfig: elevenlabsConfig,
      ctx: { slug: 'emily', voiceVersion: 'abcdef12' },
      audioProviderKeys: audioKeys,
      registry: makeRegistry([elevenlabs, selfHosted]),
    });
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(result.providerUsed).toBe('self-hosted');
    expect(result.usedFallback).toBe(true);
    expect(result.audioBuffer.toString()).toBe('self-hosted-audio');
    expect(mockCloneVoice).not.toHaveBeenCalled();
    expect(mockDeleteVoice).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
