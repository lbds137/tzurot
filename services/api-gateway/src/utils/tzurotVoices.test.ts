import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { type AudioProviderId } from '@tzurot/common-types/types/audio-provider';
import { ErrorCode } from '../types.js';
import { listElevenLabsTzurotVoices, deleteElevenLabsVoice } from './elevenLabsVoicesClient.js';
import { listMistralTzurotVoices, deleteMistralVoice } from './mistralVoicesClient.js';
import { describeProviderError, purgeProviderVoices } from './tzurotVoices.js';

vi.mock('./elevenLabsVoicesClient.js', () => ({
  listElevenLabsTzurotVoices: vi.fn(),
  deleteElevenLabsVoice: vi.fn(),
}));

vi.mock('./mistralVoicesClient.js', () => ({
  listMistralTzurotVoices: vi.fn(),
  deleteMistralVoice: vi.fn(),
}));

const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

vi.mock('@tzurot/common-types/utils/logger', () => ({
  createLogger: () => mockLogger,
}));

const ELEVENLABS_KEY = 'el-secret-key-1';
const MISTRAL_KEY = 'mi-secret-key-2';

function keys(...entries: [AudioProviderId, string][]): Map<AudioProviderId, string> {
  return new Map(entries);
}

describe('describeProviderError', () => {
  const baseStamp = '2026-05-03T17:00:00.000Z';

  it('classifies UNAUTHORIZED as "API key invalid or expired"', () => {
    expect(
      describeProviderError({
        error: ErrorCode.UNAUTHORIZED,
        message: 'whatever',
        timestamp: baseStamp,
      })
    ).toBe('API key invalid or expired');
  });

  it('classifies INTERNAL_ERROR as "Provider temporarily unavailable"', () => {
    expect(
      describeProviderError({
        error: ErrorCode.INTERNAL_ERROR,
        message: 'whatever',
        timestamp: baseStamp,
      })
    ).toBe('Provider temporarily unavailable');
  });

  it('falls back to "Couldn\'t load voices" for unrecognized error codes', () => {
    // NOT_FOUND isn't reachable through the current voice clients, but the
    // fallback exists as defense-in-depth — exercises the branch directly.
    expect(
      describeProviderError({
        error: ErrorCode.NOT_FOUND,
        message: 'whatever',
        timestamp: baseStamp,
      })
    ).toBe("Couldn't load voices");
  });
});

describe('purgeProviderVoices', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves done without any provider call when there are no keys', async () => {
    await expect(purgeProviderVoices(new Map())).resolves.toBe('done');

    expect(listElevenLabsTzurotVoices).not.toHaveBeenCalled();
    expect(listMistralTzurotVoices).not.toHaveBeenCalled();
    expect(deleteElevenLabsVoice).not.toHaveBeenCalled();
  });

  it('deletes every listed tzurot voice and resolves done', async () => {
    vi.mocked(listElevenLabsTzurotVoices).mockResolvedValue({
      voices: [{ voice_id: 'el-voice-1', name: 'tzurot-alpha-abcdef12' }],
      totalVoices: 1,
    } as Awaited<ReturnType<typeof listElevenLabsTzurotVoices>>);
    vi.mocked(deleteElevenLabsVoice).mockResolvedValue(new Response(null, { status: 200 }));

    await expect(purgeProviderVoices(keys(['elevenlabs', ELEVENLABS_KEY]))).resolves.toBe('done');

    expect(deleteElevenLabsVoice).toHaveBeenCalledWith(ELEVENLABS_KEY, 'el-voice-1');
  });

  it('resolves incomplete without deleting when a provider listing is refused (401)', async () => {
    vi.mocked(listElevenLabsTzurotVoices).mockResolvedValue({
      errorResponse: { error: ErrorCode.UNAUTHORIZED, message: 'bad', timestamp: 'x' },
    } as Awaited<ReturnType<typeof listElevenLabsTzurotVoices>>);

    await expect(purgeProviderVoices(keys(['elevenlabs', ELEVENLABS_KEY]))).resolves.toBe(
      'incomplete'
    );
    expect(deleteElevenLabsVoice).not.toHaveBeenCalled();
  });

  it('resolves incomplete when a delete fails (500) and still tries the other voices', async () => {
    vi.mocked(listMistralTzurotVoices).mockResolvedValue({
      voices: [
        { voiceId: 'mi-voice-1', name: 'tzurot-alpha-abcdef12' },
        { voiceId: 'mi-voice-2', name: 'tzurot-beta-abcdef13' },
      ],
      totalVoices: 2,
    } as Awaited<ReturnType<typeof listMistralTzurotVoices>>);
    vi.mocked(deleteMistralVoice)
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));

    await expect(purgeProviderVoices(keys(['mistral', MISTRAL_KEY]))).resolves.toBe('incomplete');
    expect(deleteMistralVoice).toHaveBeenCalledTimes(2);
  });

  it('resolves incomplete, never rejects, when the listing throws', async () => {
    vi.mocked(listElevenLabsTzurotVoices).mockRejectedValue(new Error('socket hang up'));

    await expect(purgeProviderVoices(keys(['elevenlabs', ELEVENLABS_KEY]))).resolves.toBe(
      'incomplete'
    );
  });

  it('resolves incomplete when the budget runs out before the work finishes', async () => {
    vi.mocked(listElevenLabsTzurotVoices).mockReturnValue(new Promise(() => undefined));

    const pending = purgeProviderVoices(keys(['elevenlabs', ELEVENLABS_KEY]));
    await vi.advanceTimersByTimeAsync(30_000);

    await expect(pending).resolves.toBe('incomplete');
  });

  it('keeps logs to counts and provider ids: no key and no voice name', async () => {
    vi.mocked(listElevenLabsTzurotVoices).mockResolvedValue({
      voices: [{ voice_id: 'el-voice-1', name: 'tzurot-alpha-abcdef12' }],
      totalVoices: 1,
    } as Awaited<ReturnType<typeof listElevenLabsTzurotVoices>>);
    vi.mocked(deleteElevenLabsVoice).mockResolvedValue(new Response(null, { status: 500 }));

    await purgeProviderVoices(keys(['elevenlabs', ELEVENLABS_KEY]));

    const logged = JSON.stringify([
      ...mockLogger.info.mock.calls,
      ...mockLogger.warn.mock.calls,
      ...mockLogger.error.mock.calls,
    ]);
    expect(logged).not.toContain(ELEVENLABS_KEY);
    expect(logged).not.toContain('tzurot-alpha-abcdef12');
    expect(logged).toContain('elevenlabs');
  });
});
