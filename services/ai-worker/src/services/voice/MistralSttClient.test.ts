import { Writable } from 'node:stream';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createLogger } from '@tzurot/common-types/utils/logger';
import {
  mistralTranscribeAudio,
  MistralSttApiError,
  MistralSttResponseShapeError,
} from './MistralSttClient.js';
import { MISTRAL_ERROR_LIMITS } from './mistralErrorFormatting.js';

const SECRET_MARKER = 'SECRET_MARKER_1993';

function serializeViaPino(err: unknown): string {
  const lines: string[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _encoding: string, callback: () => void) {
      lines.push(chunk.toString().trim());
      callback();
    },
  });
  const testLogger = createLogger('test', { destination });
  testLogger.error({ err }, 'mistral stt error test');
  return lines.join('\n');
}

// Same mocking pattern as MistralTtsClient.test.ts — stub global fetch.
const mockFetch = vi.fn();

beforeEach(() => {
  vi.stubGlobal('fetch', mockFetch);
  mockFetch.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function jsonResponse(status: number, body: unknown, statusText = ''): globalThis.Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    text: async () => JSON.stringify(body),
    json: async () => body,
    headers: new Headers(),
  } as unknown as globalThis.Response;
}

function textResponse(status: number, body: string, statusText = ''): globalThis.Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    text: async () => body,
    json: async () => {
      throw new Error('not json');
    },
    headers: new Headers(),
  } as unknown as globalThis.Response;
}

const baseOpts = {
  audioBuffer: Buffer.from('fake-audio'),
  filename: 'voice-message.ogg',
  contentType: 'audio/ogg',
  apiKey: 'sk-test',
};

describe('mistralTranscribeAudio', () => {
  it('returns the text and resolved modelId on a 200 with valid shape', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, { text: 'Hello, this is a test.' }));

    const result = await mistralTranscribeAudio(baseOpts);

    expect(result).toEqual({
      text: 'Hello, this is a test.',
      modelId: 'voxtral-mini-latest',
    });
  });

  it('prefers the response model field when returned by Mistral', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(200, { text: 'Pinned model reply', model: 'voxtral-mini-26-02' })
    );

    const result = await mistralTranscribeAudio(baseOpts);

    expect(result).toEqual({
      text: 'Pinned model reply',
      modelId: 'voxtral-mini-26-02',
    });
  });

  it('POSTs to /v1/audio/transcriptions with Bearer auth and multipart body', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, { text: 'ok' }));

    await mistralTranscribeAudio(baseOpts);

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toContain('/audio/transcriptions');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer sk-test');
    // Critical: do NOT set Content-Type explicitly — fetch derives the
    // multipart boundary from FormData. Setting it manually breaks the upload.
    expect(init.headers['Content-Type']).toBeUndefined();
    expect(init.body).toBeInstanceOf(FormData);
  });

  it('uses the default model when modelId omitted', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, { text: 'ok' }));

    await mistralTranscribeAudio(baseOpts);

    const init = mockFetch.mock.calls[0][1];
    const body = init.body as FormData;
    expect(body.get('model')).toBe('voxtral-mini-latest');
  });

  it('respects an explicit modelId override', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, { text: 'ok' }));

    // Pinned dated model ID for the dedicated transcription endpoint
    // (*-latest aliases live on the broader voxtral-mini family;
    // voxtral-mini-transcribe-* only ships dated IDs).
    await mistralTranscribeAudio({ ...baseOpts, modelId: 'voxtral-mini-transcribe-26-02' });

    const init = mockFetch.mock.calls[0][1];
    const body = init.body as FormData;
    expect(body.get('model')).toBe('voxtral-mini-transcribe-26-02');
  });

  it('throws MistralSttApiError on a 401 with raw body kept off message on non-enumerable detail', async () => {
    mockFetch.mockResolvedValue(textResponse(401, 'invalid api key', 'Unauthorized'));

    const err = (await mistralTranscribeAudio(baseOpts).catch(e => e)) as MistralSttApiError;
    expect(err).toMatchObject({
      name: 'MistralSttApiError',
      status: 401,
    });
    expect(err.message).not.toContain('invalid api key');
    expect(err.message).toContain('Unauthorized');
    expect(Object.getOwnPropertyDescriptor(err, 'detail')?.enumerable).toBe(false);
    expect(err.detail).toBe('invalid api key');
  });

  it('isAuthError true for 401 and 403, false for others', async () => {
    // Pattern: capture-the-error rather than try/catch with assertions in
    // the catch block. The earlier shape silently passed if the function
    // didn't throw — `expect` ran zero times. `.catch(e => e)` forces the
    // test to surface either the real error or a clearly-typed undefined.
    mockFetch.mockResolvedValueOnce(textResponse(401, 'auth'));
    const err401 = (await mistralTranscribeAudio(baseOpts).catch(e => e)) as MistralSttApiError;
    expect(err401).toBeInstanceOf(MistralSttApiError);
    expect(err401.isAuthError).toBe(true);

    mockFetch.mockResolvedValueOnce(textResponse(403, 'forbidden'));
    const err403 = (await mistralTranscribeAudio(baseOpts).catch(e => e)) as MistralSttApiError;
    expect(err403).toBeInstanceOf(MistralSttApiError);
    expect(err403.isAuthError).toBe(true);

    mockFetch.mockResolvedValueOnce(textResponse(500, 'server'));
    const err500 = (await mistralTranscribeAudio(baseOpts).catch(e => e)) as MistralSttApiError;
    expect(err500).toBeInstanceOf(MistralSttApiError);
    expect(err500.isAuthError).toBe(false);
  });

  it('isTransient true for 429 and 5xx, false for 4xx other than 429', async () => {
    mockFetch.mockResolvedValueOnce(textResponse(429, 'rate limited'));
    const err429 = (await mistralTranscribeAudio(baseOpts).catch(e => e)) as MistralSttApiError;
    expect(err429).toBeInstanceOf(MistralSttApiError);
    expect(err429.isTransient).toBe(true);

    mockFetch.mockResolvedValueOnce(textResponse(503, 'service unavailable'));
    const err503 = (await mistralTranscribeAudio(baseOpts).catch(e => e)) as MistralSttApiError;
    expect(err503).toBeInstanceOf(MistralSttApiError);
    expect(err503.isTransient).toBe(true);

    mockFetch.mockResolvedValueOnce(textResponse(400, 'bad request'));
    const err400 = (await mistralTranscribeAudio(baseOpts).catch(e => e)) as MistralSttApiError;
    expect(err400).toBeInstanceOf(MistralSttApiError);
    expect(err400.isTransient).toBe(false);
  });

  it('throws MistralSttResponseShapeError on a 200 missing the text field', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, { unexpected: 'body' }));

    await expect(mistralTranscribeAudio(baseOpts)).rejects.toMatchObject({
      name: 'MistralSttResponseShapeError',
    });
  });

  it('throws MistralSttResponseShapeError when text is not a string', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, { text: 42 }));

    await expect(mistralTranscribeAudio(baseOpts)).rejects.toMatchObject({
      name: 'MistralSttResponseShapeError',
    });
  });

  it('wraps AbortError into MistralSttTimeoutError', async () => {
    const abortError = new Error('aborted');
    abortError.name = 'AbortError';
    mockFetch.mockRejectedValue(abortError);

    await expect(mistralTranscribeAudio(baseOpts)).rejects.toMatchObject({
      name: 'MistralSttTimeoutError',
    });
  });

  it('rethrows non-abort fetch errors unwrapped', async () => {
    const networkError = new Error('socket reset');
    mockFetch.mockRejectedValue(networkError);

    await expect(mistralTranscribeAudio(baseOpts)).rejects.toThrow('socket reset');
  });

  it('excludes raw non-JSON body, extra JSON keys, FastAPI input, and overlong message tails from Pino output', async () => {
    const rawBody = `raw error: ${SECRET_MARKER}`;
    mockFetch.mockResolvedValueOnce(textResponse(502, rawBody, 'Bad Gateway'));
    const nonJsonErr = (await mistralTranscribeAudio(baseOpts).catch(e => e)) as MistralSttApiError;
    expect(nonJsonErr).toBeInstanceOf(MistralSttApiError);
    expect(Object.getOwnPropertyDescriptor(nonJsonErr, 'detail')?.enumerable).toBe(false);
    expect(Object.keys(nonJsonErr)).not.toContain('detail');
    expect(nonJsonErr.detail).toBe(rawBody);
    const nonJsonLogged = serializeViaPino(nonJsonErr);
    expect(nonJsonLogged).toContain('502');
    expect(nonJsonLogged).toContain('Bad Gateway');
    expect(nonJsonLogged).not.toContain(SECRET_MARKER);

    const extraKeysErr = new MistralSttApiError(
      400,
      JSON.stringify({
        type: 'invalid_audio',
        message: 'Unsupported codec',
        extra: SECRET_MARKER,
      })
    );
    const extraLogged = serializeViaPino(extraKeysErr);
    expect(extraLogged).toContain('400');
    expect(extraLogged).toContain('invalid_audio: Unsupported codec');
    expect(extraLogged).not.toContain(SECRET_MARKER);
    expect(Object.getOwnPropertyDescriptor(extraKeysErr, 'detail')?.enumerable).toBe(false);
    expect(Object.keys(extraKeysErr)).not.toContain('detail');
    expect(extraKeysErr.detail).toContain(SECRET_MARKER);

    const fastApiErr = new MistralSttApiError(
      422,
      JSON.stringify({
        detail: [
          {
            type: 'value_error',
            msg: 'Invalid audio file',
            input: SECRET_MARKER,
            ctx: { detail: SECRET_MARKER },
          },
        ],
      })
    );
    const fastApiLogged = serializeViaPino(fastApiErr);
    expect(fastApiLogged).toContain('422');
    expect(fastApiLogged).toContain('value_error: Invalid audio file');
    expect(fastApiLogged).not.toContain(SECRET_MARKER);
    expect(fastApiErr.detail).toContain(SECRET_MARKER);

    const overlongErr = new MistralSttApiError(
      500,
      JSON.stringify({
        type: 'server_error',
        message: `${'m'.repeat(MISTRAL_ERROR_LIMITS.MAX_MESSAGE_LENGTH + 20)}${SECRET_MARKER}`,
      })
    );
    const overlongLogged = serializeViaPino(overlongErr);
    expect(overlongLogged).toContain('500');
    expect(overlongLogged).toContain('server_error');
    expect(overlongLogged).not.toContain(SECRET_MARKER);
    expect(overlongErr.detail).toContain(SECRET_MARKER);
  });

  it('summarizes malformed 200 shapes in MistralSttResponseShapeError without body property or value leakage', async () => {
    const malformedCases: {
      payload: unknown;
      expectedSummary: string;
      expectedKeys: string[];
    }[] = [
      {
        payload: { unexpected: SECRET_MARKER, extra: 'value' },
        expectedSummary: 'keys: unexpected, extra',
        expectedKeys: ['unexpected', 'extra'],
      },
      {
        payload: [SECRET_MARKER],
        expectedSummary: 'non-object: array',
        expectedKeys: [],
      },
      {
        payload: SECRET_MARKER,
        expectedSummary: 'non-object: string',
        expectedKeys: [],
      },
    ];

    for (const { payload, expectedSummary, expectedKeys } of malformedCases) {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, payload));
      const err = (await mistralTranscribeAudio(baseOpts).catch(
        e => e
      )) as MistralSttResponseShapeError;
      expect(err).toBeInstanceOf(MistralSttResponseShapeError);
      expect(err.responseKeys).toEqual(expectedKeys);
      expect('body' in err).toBe(false);

      const logged = serializeViaPino(err);
      expect(logged).toContain(expectedSummary);
      expect(logged).not.toContain(SECRET_MARKER);
    }
  });
});
