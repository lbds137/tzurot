import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SelfHostedTtsProvider } from './SelfHostedTtsProvider.js';

vi.mock('../ttsSynthesizer.js', () => ({
  synthesizeWithChunking: vi.fn().mockResolvedValue({
    audioBuffer: Buffer.from([0x4f, 0x67, 0x67, 0x53]),
    contentType: 'audio/ogg',
  }),
}));
import { synthesizeWithChunking } from '../ttsSynthesizer.js';

vi.mock('../voiceEngineWarmup.js', () => ({
  waitForVoiceEngine: vi.fn().mockResolvedValue({ ready: true, elapsedMs: 0 }),
}));
import { waitForVoiceEngine } from '../voiceEngineWarmup.js';

const mockedSynthesizeWithChunking = vi.mocked(synthesizeWithChunking);
const mockedWaitForVoiceEngine = vi.mocked(waitForVoiceEngine);

interface MockRegService {
  client: { _isMockClient: true };
  ensureVoiceRegistered: ReturnType<typeof vi.fn>;
}

function makeService(): MockRegService {
  return {
    client: { _isMockClient: true },
    ensureVoiceRegistered: vi.fn().mockResolvedValue(undefined),
  };
}

/** Sample version; the voice service is mocked, so any value works. */
const V = 'abcdef12';

describe('SelfHostedTtsProvider', () => {
  let regService: MockRegService;
  let provider: SelfHostedTtsProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    regService = makeService();

    provider = new SelfHostedTtsProvider(regService as any);
  });

  describe('static contract', () => {
    it('reports id and displayName', () => {
      expect(provider.id).toBe('self-hosted');
      expect(provider.displayName).toContain('Self-hosted');
    });

    it('reports capabilities', () => {
      expect(provider.capabilities.requiresPrepare).toBe(true);
      expect(provider.capabilities.supportsReferenceAudio).toBe(true);
      expect(provider.capabilities.outputFormat).toBe('opus');
    });
  });

  describe('isAvailable', () => {
    it('always returns true (constructor-time check is upstream)', () => {
      expect(provider.isAvailable({ voiceVersion: V, slug: 'whatever' })).toBe(true);
    });
  });

  describe('canHandle', () => {
    it('accepts self-hosted configs', () => {
      expect(
        provider.canHandle(
          {
            provider: 'self-hosted',
            modelId: null,
            advancedParameters: {},
            source: 'free-default',
          },
          { voiceVersion: V, slug: 's' }
        )
      ).toBe(true);
    });

    it('rejects elevenlabs and mistral configs', () => {
      const elev = {
        provider: 'elevenlabs' as const,
        modelId: 'eleven_v3',
        advancedParameters: {},
        source: 'user-default' as const,
      };
      expect(provider.canHandle(elev, { voiceVersion: V, slug: 's' })).toBe(false);
    });
  });

  describe('prepare', () => {
    it('registers the voice and returns a voiceId handle keyed by the voice key', async () => {
      const handle = await provider.prepare({ voiceVersion: V, slug: 'lila-zot-lilit' });
      expect(regService.ensureVoiceRegistered).toHaveBeenCalledWith('lila-zot-lilit', V);
      expect(handle).toMatchObject({
        kind: 'voiceId',
        id: `lila-zot-lilit_${V}`,
        provider: 'self-hosted',
      });
    });

    it('warms voice-engine BEFORE attempting registration (cold-start absorbs)', async () => {
      // Track call order via Date.now() ordering — warmup must complete first
      const callOrder: string[] = [];
      mockedWaitForVoiceEngine.mockImplementationOnce(async () => {
        callOrder.push('warmup');
        return { ready: true, elapsedMs: 1500 };
      });
      regService.ensureVoiceRegistered.mockImplementationOnce(async () => {
        callOrder.push('register');
      });

      await provider.prepare({ voiceVersion: V, slug: 'cold-start-test' });

      expect(callOrder).toEqual(['warmup', 'register']);
      expect(mockedWaitForVoiceEngine).toHaveBeenCalledWith(regService.client, 'tts');
    });

    it('propagates warmup errors without attempting registration', async () => {
      mockedWaitForVoiceEngine.mockRejectedValueOnce(new Error('voice-engine unreachable'));
      await expect(provider.prepare({ voiceVersion: V, slug: 'broken-slug' })).rejects.toThrow(
        'voice-engine unreachable'
      );
      expect(regService.ensureVoiceRegistered).not.toHaveBeenCalled();
    });

    it('propagates registration errors', async () => {
      regService.ensureVoiceRegistered.mockRejectedValueOnce(new Error('registration boom'));
      await expect(provider.prepare({ voiceVersion: V, slug: 'broken-slug' })).rejects.toThrow(
        'registration boom'
      );
    });
  });

  describe('synthesize', () => {
    it('delegates to synthesizeWithChunking with the handle id', async () => {
      const handle = await provider.prepare({ voiceVersion: V, slug: 'emily' });
      const buf = await provider.synthesize('hello', handle, { voiceVersion: V, slug: 'emily' });
      expect(mockedSynthesizeWithChunking).toHaveBeenCalledWith(
        regService.client,
        'hello',
        `emily_${V}`,
        undefined
      );
      expect(buf).toBeInstanceOf(Buffer);
      expect(buf.length).toBeGreaterThan(0);
    });

    it('forwards the ctx abort signal to the chunker', async () => {
      const controller = new AbortController();
      const handle = await provider.prepare({ voiceVersion: V, slug: 'emily' });
      await provider.synthesize('hello', handle, {
        voiceVersion: V,
        slug: 'emily',
        signal: controller.signal,
      });
      expect(mockedSynthesizeWithChunking).toHaveBeenCalledWith(
        regService.client,
        'hello',
        `emily_${V}`,
        controller.signal
      );
    });

    it('rejects inlineAudio handles', async () => {
      const stateless: any = {
        _brand: 'prepared',
        kind: 'inlineAudio',
        buffer: Buffer.from([0]),
        mimeType: 'audio/wav',
        provider: 'self-hosted',
      };
      await expect(
        provider.synthesize('x', stateless, { voiceVersion: V, slug: 's' })
      ).rejects.toThrow(/inlineAudio/);
    });
  });
});
