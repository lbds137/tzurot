import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { TimeoutError } from '@tzurot/common-types/utils/errors';
import { synthesizeAndStoreTtsAudio } from './ttsSynthesisRunner.js';
import type { ResolvedTtsConfig } from '@tzurot/common-types/services/tts/TtsProvider';
import type { AudioProviderId } from '@tzurot/common-types/types/audio-provider';

const mocks = vi.hoisted(() => ({
  dispatchTts: vi.fn(),
  normalizeLoudness: vi.fn(),
  storeTTSAudio: vi.fn(),
  fetchVoiceVersion: vi.fn(),
}));

vi.mock('./TtsDispatcher.js', () => ({
  dispatchTts: mocks.dispatchTts,
  ttsProviderRegistry: {},
}));
vi.mock('./ttsProviderRegistry.js', () => ({ ttsProviderRegistry: {} }));
vi.mock('./audioNormalizer.js', () => ({ normalizeLoudness: mocks.normalizeLoudness }));
vi.mock('./voiceReferenceHelper.js', () => ({ fetchVoiceVersion: mocks.fetchVoiceVersion }));
vi.mock('../../redis.js', () => ({ redisService: { storeTTSAudio: mocks.storeTTSAudio } }));

const config = {
  modelId: 'model-1',
} as unknown as ResolvedTtsConfig;

const KEYS = new Map<AudioProviderId, string>([['elevenlabs', 'el-key']]);
const DISPATCH_RESULT = {
  audioBuffer: Buffer.from('raw-bytes'),
  outputFormat: 'wav',
  providerUsed: 'elevenlabs',
  usedFallback: false,
};

function makeInput(jobId: string | undefined) {
  return {
    text: 'hello',
    slug: 'lilith',
    resolvedConfig: config,
    audioProviderKeys: KEYS,
    jobId,
  };
}

describe('synthesizeAndStoreTtsAudio', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.normalizeLoudness.mockResolvedValue(Buffer.from('normalized-bytes'));
    mocks.storeTTSAudio.mockResolvedValue('tts-audio:job-1');
    mocks.dispatchTts.mockResolvedValue(DISPATCH_RESULT);
    mocks.fetchVoiceVersion.mockResolvedValue('abcdef12');
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('dispatches, normalizes to Opus-in-Ogg, stores and returns the full outcome', async () => {
    const outcome = await synthesizeAndStoreTtsAudio(makeInput('job-1'));

    expect(outcome).toEqual({
      key: 'tts-audio:job-1',
      audioSize: Buffer.from('normalized-bytes').length,
      contentType: 'audio/ogg',
      providerUsed: 'elevenlabs',
      usedFallback: false,
    });
    // Seam: the dispatcher receives the resolved config + the BYOK key map.
    expect(mocks.dispatchTts).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'hello',
        resolvedConfig: config,
        audioProviderKeys: KEYS,
        ctx: expect.objectContaining({ slug: 'lilith', modelId: 'model-1' }),
      })
    );
    expect(mocks.storeTTSAudio).toHaveBeenCalledWith('job-1', Buffer.from('normalized-bytes'));
  });

  it('puts the current sample version on the dispatch ctx', async () => {
    await synthesizeAndStoreTtsAudio(makeInput('job-1'));

    expect(mocks.fetchVoiceVersion).toHaveBeenCalledWith('lilith');
    expect(mocks.dispatchTts).toHaveBeenCalledWith(
      expect.objectContaining({
        ctx: expect.objectContaining({ slug: 'lilith', voiceVersion: 'abcdef12' }),
      })
    );
  });

  it('rejects without dispatching when the version cannot be read', async () => {
    mocks.fetchVoiceVersion.mockRejectedValue(new Error('no voice sample'));

    await expect(synthesizeAndStoreTtsAudio(makeInput('job-1'))).rejects.toThrow('no voice sample');
    expect(mocks.dispatchTts).not.toHaveBeenCalled();
  });

  it('puts existingVoiceOnly on the dispatch ctx', async () => {
    await synthesizeAndStoreTtsAudio({ ...makeInput('job-1'), existingVoiceOnly: true });

    expect(mocks.dispatchTts).toHaveBeenCalledWith(
      expect.objectContaining({
        ctx: expect.objectContaining({ existingVoiceOnly: true }),
      })
    );
  });

  it('attaches the dispatcher notices when the fallback walk produced any', async () => {
    mocks.dispatchTts.mockResolvedValue({
      ...DISPATCH_RESULT,
      usedFallback: true,
      notices: ['voice-engine fallback'],
    });

    const outcome = await synthesizeAndStoreTtsAudio(makeInput('job-1'));

    expect(outcome).toMatchObject({ usedFallback: true, notices: ['voice-engine fallback'] });
  });

  it('dispatches even with no stable job id, but stores nothing and returns null', async () => {
    const outcome = await synthesizeAndStoreTtsAudio(makeInput(undefined));

    expect(outcome).toBeNull();
    expect(mocks.dispatchTts).toHaveBeenCalledTimes(1);
    expect(mocks.storeTTSAudio).not.toHaveBeenCalled();
  });

  it('stores the unnormalized buffer with the format-mapped content type when normalization fails', async () => {
    mocks.normalizeLoudness.mockRejectedValue(new Error('ffmpeg missing'));
    mocks.dispatchTts.mockResolvedValue({ ...DISPATCH_RESULT, outputFormat: 'mp3' });

    const outcome = await synthesizeAndStoreTtsAudio(makeInput('job-1'));

    expect(outcome).toMatchObject({
      key: 'tts-audio:job-1',
      contentType: 'audio/mpeg',
      audioSize: Buffer.from('raw-bytes').length,
    });
    expect(mocks.storeTTSAudio).toHaveBeenCalledWith('job-1', Buffer.from('raw-bytes'));
  });

  it('rejects with TimeoutError when synthesis exceeds the 300s budget and stops new dispatches', async () => {
    vi.useFakeTimers();
    let releaseDispatch: (() => void) | undefined;
    mocks.dispatchTts.mockReturnValue(
      new Promise(resolve => {
        releaseDispatch = () =>
          resolve({
            ...DISPATCH_RESULT,
            audioBuffer: Buffer.from('late-bytes'),
          });
      })
    );

    const pending = synthesizeAndStoreTtsAudio(makeInput('job-1'));
    const assertion = expect(pending).rejects.toBeInstanceOf(TimeoutError);
    await vi.advanceTimersByTimeAsync(300_000);
    await assertion;

    // The abort signal stops NEW dispatches; the orphaned work still runs and
    // stores its (discarded-at-caller) result via the Redis TTL.
    releaseDispatch?.();
    // Flush the orphaned work's storage chain (several microtask hops).
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.storeTTSAudio).toHaveBeenCalledWith('job-1', Buffer.from('normalized-bytes'));
  });
});
