import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROXY_REPOST } from '../constants/timing.js';

const log = vi.hoisted(() => ({
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
}));
vi.mock('../utils/logger.js', () => ({ createLogger: () => log }));

import { lookupPluralKitMessage } from './pluralKitMessageLookup.js';

const COPY = '1400000000000000002';
const ORIGINAL = '1400000000000000001';
/** Stands in for anything personal in the answer. */
const MARKER = 'ZZPRIVATEZZ';

const fetchMock = vi.fn<typeof fetch>();

function answer(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: COPY,
    original: ORIGINAL,
    sender: `${MARKER}-sender`,
    member: { name: `${MARKER}-member` },
    system: { name: `${MARKER}-system` },
    ...overrides,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

/** Every logger call of the test, errors spelled out. */
function loggedText(): string {
  return Object.values(log)
    .flatMap(fn => fn.mock.calls.flat())
    .map(value =>
      JSON.stringify(value, (_key, part: unknown) =>
        part instanceof Error ? `${part.name} ${part.message} ${part.stack ?? ''}` : part
      )
    )
    .join('\n');
}

function loggedCalls(): number {
  return Object.values(log).reduce((total, fn) => total + fn.mock.calls.length, 0);
}

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('lookupPluralKitMessage', () => {
  it('returns both ids of a known message, and only them', async () => {
    fetchMock.mockResolvedValue(json(answer()));

    expect(await lookupPluralKitMessage(COPY)).toEqual({
      kind: 'found',
      copyId: COPY,
      originalId: ORIGINAL,
    });
  });

  it('sends the id, the public user agent and a timeout, and nothing else', async () => {
    const signal = new AbortController().signal;
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(signal);
    fetchMock.mockResolvedValue(json(answer()));

    await lookupPluralKitMessage(COPY);

    expect(timeout).toHaveBeenCalledWith(PROXY_REPOST.LOOKUP_TIMEOUT_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(`https://api.pluralkit.me/v2/messages/${COPY}`, {
      headers: { 'User-Agent': 'Tzurot (https://tzurot.org)' },
      signal,
    });
  });

  it('encodes the id into one path segment', async () => {
    fetchMock.mockResolvedValue(json({}, 404));

    await lookupPluralKitMessage('../systems/@me?x=1#y');

    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://api.pluralkit.me/v2/messages/..%2Fsystems%2F%40me%3Fx%3D1%23y'
    );
  });

  it('reports a 404 as not found', async () => {
    fetchMock.mockResolvedValue(json({ message: 'Message not found.' }, 404));

    expect(await lookupPluralKitMessage(COPY)).toEqual({ kind: 'not-found' });
  });

  it('reports a 429 as rate limited', async () => {
    fetchMock.mockResolvedValue(json({ retry_after: 1 }, 429));

    expect(await lookupPluralKitMessage(COPY)).toEqual({ kind: 'unavailable', rateLimited: true });
  });

  it.each([201, 204, 400, 403, 500, 503])('reports a %i as unavailable', async status => {
    fetchMock.mockResolvedValue(new Response(null, { status }));

    expect(await lookupPluralKitMessage(COPY)).toEqual({ kind: 'unavailable', rateLimited: false });
    expect(log.warn).toHaveBeenCalledWith({ status }, expect.any(String));
  });

  it.each([
    ['a missing original', answer({ original: undefined })],
    ['a null original', answer({ original: null })],
    ['an original that is not a snowflake', answer({ original: 'abc' })],
    ['a numeric id', answer({ id: 1400000000000 })],
    ['a missing id', answer({ id: undefined })],
    ['a body that is not an object', 'found'],
    ['a null body', null],
  ])('reports %s as unavailable', async (_label, body) => {
    fetchMock.mockResolvedValue(json(body));

    expect(await lookupPluralKitMessage(COPY)).toEqual({ kind: 'unavailable', rateLimited: false });
    expect(log.warn).toHaveBeenCalledWith({ failure: 'invalid-shape' }, expect.any(String));
  });

  it('reports invalid JSON as unavailable', async () => {
    fetchMock.mockResolvedValue(new Response('<html>', { status: 200 }));

    expect(await lookupPluralKitMessage(COPY)).toEqual({ kind: 'unavailable', rateLimited: false });
    expect(log.warn).toHaveBeenCalledWith({ failure: 'invalid-json' }, expect.any(String));
  });

  it('reports a timeout as unavailable, on the request and on the body', async () => {
    const timedOut = new DOMException('timed out', 'TimeoutError');
    const slowBody = json(answer());
    vi.spyOn(slowBody, 'json').mockRejectedValue(timedOut);
    fetchMock.mockRejectedValueOnce(timedOut).mockResolvedValueOnce(slowBody);

    for (let call = 1; call <= 2; call++) {
      expect(await lookupPluralKitMessage(COPY)).toEqual({
        kind: 'unavailable',
        rateLimited: false,
      });
      expect(log.warn).toHaveBeenNthCalledWith(call, { failure: 'timeout' }, expect.any(String));
    }
  });

  it('reports a network error as unavailable', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));

    expect(await lookupPluralKitMessage(COPY)).toEqual({ kind: 'unavailable', rateLimited: false });
    expect(log.warn).toHaveBeenCalledWith({ failure: 'network' }, expect.any(String));
  });

  describe('keeps the answer out of the logs', () => {
    it('for a good answer', async () => {
      fetchMock.mockResolvedValue(json(answer()));

      const result = await lookupPluralKitMessage(COPY);

      expect(JSON.stringify(result)).not.toContain(MARKER);
      expect(loggedText()).not.toContain(MARKER);
    });

    it('for an answer that fails validation', async () => {
      fetchMock.mockResolvedValue(json(answer({ original: `${MARKER}-original` })));

      await lookupPluralKitMessage(COPY);

      expect(loggedCalls()).toBe(1);
      expect(loggedText()).not.toContain(MARKER);
    });

    it('for invalid JSON', async () => {
      // Short, so the parser quotes the whole text in its error message.
      fetchMock.mockResolvedValue(new Response(MARKER, { status: 200 }));

      await lookupPluralKitMessage(COPY);

      expect(loggedCalls()).toBe(1);
      expect(loggedText()).not.toContain(MARKER);
    });

    it('for a server error, whose body is not read', async () => {
      const response = json({ message: MARKER }, 500);
      fetchMock.mockResolvedValue(response);

      await lookupPluralKitMessage(COPY);

      expect(response.bodyUsed).toBe(false);
      expect(loggedCalls()).toBe(1);
      expect(loggedText()).not.toContain(MARKER);
    });
  });
});
