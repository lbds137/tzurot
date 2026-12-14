/**
 * Tests for the z.ai-direct body-timing fetch wrapper.
 *
 * Pins the three log lines (headers, body received, body read failed), that
 * the caller gets the original response with its body intact, and that no url
 * or body content reaches a log call.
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

const URL_WITH_SECRET = 'https://api.example.test/v1/chat?token=secret-token';
const BODY = '{"choices":[{"message":{"content":"hello"}}]}';

function stubFetch(response: Response): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn().mockResolvedValue(response);
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

/**
 * Let the non-awaited clone-read chain settle. Yields via real setImmediate
 * (only Date is faked) so the faked clock is not advanced the way
 * `vi.waitFor` would under fake timers.
 */
async function settle(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const logged = mockLogger.info.mock.calls.length + mockLogger.warn.mock.calls.length;
    if (logged > 1) return;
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

    const result = await createBodyTimingFetch()(URL_WITH_SECRET);

    expect(result).toBe(original);
    expect(await result.text()).toBe(BODY);
  });

  it('forwards url and init to the underlying fetch', async () => {
    const fetchMock = stubFetch(new Response(BODY));
    const init = { method: 'POST', body: '{}' };

    await createBodyTimingFetch()(URL_WITH_SECRET, init);

    expect(fetchMock).toHaveBeenCalledWith(URL_WITH_SECRET, init);
  });

  it('logs the headers line before the body completes', async () => {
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
    stubFetch(
      new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } })
    );

    await createBodyTimingFetch()(URL_WITH_SECRET);

    expect(mockLogger.info).toHaveBeenCalledTimes(1);
    expect(mockLogger.info).toHaveBeenCalledWith(
      { status: 200, ok: true, contentType: 'application/json' },
      'z.ai-direct fetch received response headers'
    );

    release();
    await settle();
  });

  it('logs bodyMs and bodyChars when the body is received', async () => {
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
    stubFetch(new Response(stream, { status: 200 }));

    await createBodyTimingFetch()(URL_WITH_SECRET);
    vi.setSystemTime(Date.now() + 250);
    release();
    await settle();

    expect(mockLogger.info).toHaveBeenCalledWith(
      { status: 200, bodyMs: 250, bodyChars: BODY.length },
      'z.ai-direct fetch body received'
    );
  });

  it('logs errName with bodyMs when the body read fails', async () => {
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

    await createBodyTimingFetch()(URL_WITH_SECRET);
    vi.setSystemTime(Date.now() + 600);
    release();
    await settle();

    expect(mockLogger.warn).toHaveBeenCalledWith(
      { status: 200, bodyMs: 600, errName: 'AbortError' },
      'z.ai-direct fetch body read failed'
    );
    expect(mockLogger.info).not.toHaveBeenCalledWith(
      expect.anything(),
      'z.ai-direct fetch body received'
    );
  });

  it('never logs the url or body content', async () => {
    stubFetch(new Response(BODY, { status: 200 }));

    await createBodyTimingFetch()(URL_WITH_SECRET);
    await settle();

    const everything = JSON.stringify([
      ...mockLogger.info.mock.calls,
      ...mockLogger.warn.mock.calls,
    ]);
    expect(everything).not.toContain('secret-token');
    expect(everything).not.toContain('hello');
  });
});
