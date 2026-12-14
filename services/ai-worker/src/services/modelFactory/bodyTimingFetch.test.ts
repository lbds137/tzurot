/**
 * Tests for the z.ai-direct body-timing fetch wrapper.
 *
 * Pins the five log lines (request sent, headers, failed before headers, body
 * received, body read failed), that every line of one call carries the same
 * `callSeq` and `model` while the next call gets the next `callSeq`, that the
 * caller gets the original response with its body intact (and the original
 * error on a rejection), and that no url or body content reaches a log call.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => mockLogger,
  };
});

import { createBodyTimingFetch } from './bodyTimingFetch.js';

const MODEL = 'glm-4.6v';
const URL_WITH_SECRET = 'https://api.example.test/v1/chat?token=secret-token';
const BODY = '{"choices":[{"message":{"content":"hello"}}]}';

function stubFetch(response: Response): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn().mockResolvedValue(response);
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

/** A response whose body is held until `release()` is called. */
function gatedResponse(init: ResponseInit): { response: Response; release: () => void } {
  let release: () => void = () => undefined;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      await gate;
      controller.enqueue(new TextEncoder().encode(BODY));
      controller.close();
    },
  });
  return { response: new Response(stream, init), release };
}

/** The `callSeq` the most recent request line carried. */
function lastRequestSeq(): number {
  const requestCalls = mockLogger.info.mock.calls.filter(
    call => call[1] === 'z.ai-direct fetch request sent'
  );
  const last = requestCalls.at(-1);
  if (last === undefined) {
    throw new Error('no request line logged');
  }
  return (last[0] as { callSeq: number }).callSeq;
}

/**
 * Let the non-awaited clone-read chain settle: waits until the request,
 * headers and body lines (three in all) are logged. Yields via real
 * setImmediate (only Date is faked) so the faked clock is not advanced the way
 * `vi.waitFor` would under fake timers.
 */
async function settle(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const logged = mockLogger.info.mock.calls.length + mockLogger.warn.mock.calls.length;
    if (logged > 2) return;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  throw new Error('body read never logged');
}

describe('createBodyTimingFetch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('returns the original response with the body intact for the caller', async () => {
    const original = new Response(BODY, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
    stubFetch(original);

    const result = await createBodyTimingFetch(MODEL)(URL_WITH_SECRET);

    expect(result).toBe(original);
    expect(await result.text()).toBe(BODY);
  });

  it('forwards url and init to the underlying fetch', async () => {
    const fetchMock = stubFetch(new Response(BODY));
    const init = { method: 'POST', body: '{}' };

    await createBodyTimingFetch(MODEL)(URL_WITH_SECRET, init);

    expect(fetchMock).toHaveBeenCalledWith(URL_WITH_SECRET, init);
  });

  it('logs the request line with callSeq and model before fetch is called', async () => {
    const fetchMock = vi.fn().mockImplementation(() => {
      // At the moment the request goes out, only the request line exists.
      expect(mockLogger.info).toHaveBeenCalledTimes(1);
      return Promise.resolve(new Response(BODY));
    });
    vi.stubGlobal('fetch', fetchMock);

    await createBodyTimingFetch(MODEL)(URL_WITH_SECRET);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mockLogger.info).toHaveBeenNthCalledWith(
      1,
      { callSeq: expect.any(Number), model: MODEL },
      'z.ai-direct fetch request sent'
    );
    await settle();
  });

  it('logs the headers line with headersMs before the body completes', async () => {
    const { response, release } = gatedResponse({
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
    const fetchMock = vi.fn().mockImplementation(() => {
      vi.setSystemTime(Date.now() + 40);
      return Promise.resolve(response);
    });
    vi.stubGlobal('fetch', fetchMock);

    await createBodyTimingFetch(MODEL)(URL_WITH_SECRET);

    const callSeq = lastRequestSeq();
    expect(mockLogger.info).toHaveBeenCalledTimes(2);
    expect(mockLogger.info).toHaveBeenNthCalledWith(
      2,
      {
        callSeq,
        model: MODEL,
        status: 200,
        ok: true,
        contentType: 'application/json',
        headersMs: 40,
      },
      'z.ai-direct fetch received response headers'
    );

    release();
    await settle();
  });

  it('logs bodyMs and bodyChars with the same callSeq when the body is received', async () => {
    const { response, release } = gatedResponse({ status: 200 });
    stubFetch(response);

    await createBodyTimingFetch(MODEL)(URL_WITH_SECRET);
    const callSeq = lastRequestSeq();
    vi.setSystemTime(Date.now() + 250);
    release();
    await settle();

    expect(mockLogger.info).toHaveBeenCalledWith(
      { callSeq, model: MODEL, status: 200, bodyMs: 250, bodyChars: BODY.length },
      'z.ai-direct fetch body received'
    );
  });

  it('logs errName with bodyMs and the same callSeq when the body read fails', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    let sentChunk = false;
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (!sentChunk) {
          sentChunk = true;
          controller.enqueue(new TextEncoder().encode('{"cho'));
          return;
        }
        await gate;
        controller.error(new DOMException('aborted', 'AbortError'));
      },
    });
    stubFetch(new Response(stream, { status: 200 }));

    await createBodyTimingFetch(MODEL)(URL_WITH_SECRET);
    const callSeq = lastRequestSeq();
    vi.setSystemTime(Date.now() + 600);
    release();
    await settle();

    expect(mockLogger.warn).toHaveBeenCalledWith(
      { callSeq, model: MODEL, status: 200, bodyMs: 600, errName: 'AbortError' },
      'z.ai-direct fetch body read failed'
    );
    expect(mockLogger.info).not.toHaveBeenCalledWith(
      expect.anything(),
      'z.ai-direct fetch body received'
    );
  });

  it('logs and rethrows the same error when fetch rejects before headers', async () => {
    const failure = new DOMException('timed out', 'TimeoutError');
    const fetchMock = vi.fn().mockImplementation(() => {
      vi.setSystemTime(Date.now() + 85_000);
      return Promise.reject(failure);
    });
    vi.stubGlobal('fetch', fetchMock);

    const outcome = createBodyTimingFetch(MODEL)(URL_WITH_SECRET);
    await expect(outcome).rejects.toBe(failure);

    const callSeq = lastRequestSeq();
    expect(mockLogger.warn).toHaveBeenCalledWith(
      { callSeq, model: MODEL, elapsedMs: 85_000, errName: 'TimeoutError' },
      'z.ai-direct fetch failed before headers'
    );
    expect(mockLogger.info).toHaveBeenCalledTimes(1);
  });

  it('gives each call the next callSeq, across wrapper instances', async () => {
    stubFetch(new Response(BODY));
    await createBodyTimingFetch(MODEL)(URL_WITH_SECRET);
    const first = lastRequestSeq();
    await settle();

    vi.clearAllMocks();
    stubFetch(new Response(BODY));
    await createBodyTimingFetch('other-model')(URL_WITH_SECRET);
    const second = lastRequestSeq();
    await settle();

    expect(second).toBe(first + 1);
    for (const call of [...mockLogger.info.mock.calls, ...mockLogger.warn.mock.calls]) {
      expect(call[0]).toMatchObject({ callSeq: second, model: 'other-model' });
    }
  });

  it('never logs the url or body content', async () => {
    stubFetch(new Response(BODY, { status: 200 }));

    await createBodyTimingFetch(MODEL)(URL_WITH_SECRET);
    await settle();

    const everything = JSON.stringify([
      ...mockLogger.info.mock.calls,
      ...mockLogger.warn.mock.calls,
    ]);
    expect(everything).not.toContain('secret-token');
    expect(everything).not.toContain('hello');
  });
});
