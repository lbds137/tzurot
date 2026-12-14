/**
 * Tests for the free-route stream reassembly (scope gate, SSE parsing,
 * reassembly fidelity, abnormal ends, and which chunks reach the telemetry as
 * progress). The telemetry's own timing and reporting rules are pinned by
 * `openRouterStreamTelemetry.test.ts`.
 *
 * The SSE fixture lines below are verbatim from a probe of a free OpenRouter
 * route. The mid-stream `error` event shape is NOT probed: it comes from
 * OpenRouter's documented error object, and its test names say so.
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
  return { ...actual, createLogger: () => mockLogger };
});

import { fetchMaybeStreamed } from './openRouterStreamReassembly.js';

const URL_CHAT = 'https://openrouter.ai/api/v1/chat/completions';
const FREE_MODEL = 'recursive/flint-v1.1:free';

const COMMENT = ': OPENROUTER PROCESSING';
const L1 =
  'data: {"id":"gen-1797229777-3KRzRy1hBeWKC3S6ES8b","object":"chat.completion.chunk","created":1797229777,"model":"recursive/flint-v1.1:free","provider":"Recursive","choices":[{"index":0,"delta":{"content":"","role":"assistant","reasoning":"The","reasoning_details":[{"type":"reasoning.text","text":"The","format":"unknown","index":0}]},"finish_reason":null,"native_finish_reason":null}]}';
const L2 =
  'data: {"id":"gen-1797229777-3KRzRy1hBeWKC3S6ES8b","object":"chat.completion.chunk","created":1797229777,"model":"recursive/flint-v1.1:free","provider":"Recursive","choices":[{"index":0,"delta":{"content":"","role":"assistant","reasoning":" user","reasoning_details":[{"type":"reasoning.text","text":" user","format":"unknown","index":0}]},"finish_reason":null,"native_finish_reason":null}]}';
const L3 =
  'data: {"id":"gen-1797229777-3KRzRy1hBeWKC3S6ES8b","object":"chat.completion.chunk","created":1797229777,"model":"recursive/flint-v1.1:free","provider":"Recursive","choices":[{"index":0,"delta":{"content":".","role":"assistant"},"finish_reason":null,"native_finish_reason":null}]}';
const L4 =
  'data: {"id":"gen-1797229777-3KRzRy1hBeWKC3S6ES8b","object":"chat.completion.chunk","created":1797229777,"model":"recursive/flint-v1.1:free","provider":"Recursive","choices":[{"index":0,"delta":{"content":"","role":"assistant","reasoning":null},"finish_reason":"stop","native_finish_reason":"stop"}]}';
const L5 =
  'data: {"id":"gen-1797229777-3KRzRy1hBeWKC3S6ES8b","object":"chat.completion.chunk","created":1797229777,"model":"recursive/flint-v1.1:free","provider":"Recursive","service_tier":null,"choices":[{"index":0,"delta":{"content":"","role":"assistant"},"finish_reason":"stop","native_finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":356,"total_tokens":368,"cost":0,"is_byok":false,"prompt_tokens_details":{"cached_tokens":0,"cache_write_tokens":0,"audio_tokens":0,"video_tokens":0},"completion_tokens_details":{"reasoning_tokens":401,"image_tokens":0}}}';
const DONE = 'data: [DONE]';

const USAGE = {
  prompt_tokens: 12,
  completion_tokens: 356,
  total_tokens: 368,
  cost: 0,
  is_byok: false,
  prompt_tokens_details: {
    cached_tokens: 0,
    cache_write_tokens: 0,
    audio_tokens: 0,
    video_tokens: 0,
  },
  completion_tokens_details: { reasoning_tokens: 401, image_tokens: 0 },
};

const FULL_STREAM = [COMMENT, '', L1, '', L2, '', L3, '', L4, '', L5, '', DONE, ''].join('\n');

const EXPECTED_FULL = {
  id: 'gen-1797229777-3KRzRy1hBeWKC3S6ES8b',
  object: 'chat.completion',
  created: 1797229777,
  model: FREE_MODEL,
  provider: 'Recursive',
  service_tier: null,
  choices: [
    {
      index: 0,
      message: {
        role: 'assistant',
        content: '.',
        reasoning: 'The user',
        reasoning_details: [
          { type: 'reasoning.text', text: 'The user', format: 'unknown', index: 0 },
        ],
      },
      finish_reason: 'stop',
      native_finish_reason: 'stop',
    },
  ],
  usage: USAGE,
};

const encoder = new TextEncoder();

interface Controlled {
  stream: ReadableStream<Uint8Array>;
  push: (data: string | Uint8Array) => void;
  close: () => void;
  fail: (err: unknown) => void;
}

/** A stream the test releases chunk by chunk. */
function controlledStream(): Controlled {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  return {
    stream,
    push: data => controller.enqueue(typeof data === 'string' ? encoder.encode(data) : data),
    close: () => controller.close(),
    fail: err => controller.error(err),
  };
}

function sseResponse(
  body: ReadableStream<Uint8Array> | string,
  extra: Record<string, string> = {}
): Response {
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream', ...extra },
  });
}

function chatInit(overrides: Record<string, unknown> = {}, init: RequestInit = {}): RequestInit {
  return {
    method: 'POST',
    body: JSON.stringify({
      model: FREE_MODEL,
      messages: [{ role: 'user', content: 'hi' }],
      provider: { data_collection: 'deny', only: ['Recursive'] },
      transforms: ['middle-out'],
      cache_control: { type: 'ephemeral' },
      ...overrides,
    }),
    ...init,
  };
}

describe('openRouterStreamReassembly', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** Run a request whose upstream returns the given SSE text, return the parsed body. */
  async function reassemble(text: string | Uint8Array[]): Promise<Record<string, unknown>> {
    const stream =
      typeof text === 'string'
        ? text
        : new ReadableStream<Uint8Array>({
            start(c) {
              text.forEach(part => c.enqueue(part));
              c.close();
            },
          });
    fetchMock.mockResolvedValueOnce(sseResponse(stream));
    const response = await fetchMaybeStreamed(URL_CHAT, chatInit());
    return JSON.parse(await response.text()) as Record<string, unknown>;
  }

  /** Start a request on a controlled stream and begin reading its body. */
  async function startControlled(init: RequestInit = chatInit()): Promise<{
    ctl: Controlled;
    response: Response;
    settled: Promise<{ text?: string; err?: unknown }>;
  }> {
    const ctl = controlledStream();
    fetchMock.mockResolvedValueOnce(sseResponse(ctl.stream));
    const response = await fetchMaybeStreamed(URL_CHAT, init);
    const settled = response.text().then(
      text => ({ text }),
      (err: unknown) => ({ err })
    );
    return { ctl, response, settled };
  }

  async function tick(ms: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(ms);
  }

  describe('reassembly fidelity', () => {
    it('reassembles the probed stream into one completion with no doubling from the usage chunk', async () => {
      expect(await reassemble(FULL_STREAM)).toEqual(EXPECTED_FULL);
    });

    it('survives a network chunk boundary that splits a data line mid-JSON', async () => {
      const cut = FULL_STREAM.indexOf('"reasoning":" user"') + 10;
      const parts = [FULL_STREAM.slice(0, cut), FULL_STREAM.slice(cut)].map(p => encoder.encode(p));
      expect(await reassemble(parts)).toEqual(EXPECTED_FULL);
    });

    it('survives an emoji split across network chunks', async () => {
      const text = L3.replace('"content":"."', '"content":"a😀b"');
      const bytes = encoder.encode([text, '', DONE, ''].join('\n'));
      const emojiStart = bytes.indexOf(0xf0);
      const parts = [bytes.slice(0, emojiStart + 2), bytes.slice(emojiStart + 2)];
      const body = (await reassemble(parts)) as {
        choices: { message: { content: string } }[];
      };
      expect(body.choices[0]?.message.content).toBe('a😀b');
    });

    it('ignores comment lines, blank lines and non-data fields', async () => {
      const text = [
        COMMENT,
        '',
        'event: ping',
        'id: 7',
        'retry: 5',
        L3,
        '',
        ': keepalive',
        DONE,
      ].join('\n');
      const body = (await reassemble(text)) as { choices: { message: { content: string } }[] };
      expect(body.choices[0]?.message.content).toBe('.');
    });

    it('handles CRLF line endings and a final line with no trailing newline', async () => {
      const text = [L3, '', DONE].join('\r\n');
      const body = (await reassemble(text)) as { choices: { message: { content: string } }[] };
      expect(body.choices[0]?.message.content).toBe('.');
    });

    it('keeps multiple choice indexes separate and ordered by index', async () => {
      const chunk = (index: number, content: string): string =>
        `data: ${JSON.stringify({
          id: 'g',
          model: 'm:free',
          choices: [{ index, delta: { content }, finish_reason: null }],
        })}`;
      const body = (await reassemble(
        [chunk(1, 'B1'), chunk(0, 'A1'), chunk(1, 'B2'), chunk(0, 'A2'), DONE].join('\n')
      )) as { choices: { index: number; message: { content: string } }[] };
      expect(body.choices.map(c => [c.index, c.message.content])).toEqual([
        [0, 'A1A2'],
        [1, 'B1B2'],
      ]);
    });

    it('merges reasoning_details by their own index, first-seen order, appending text', async () => {
      const chunk = (details: unknown[]): string =>
        `data: ${JSON.stringify({
          id: 'g',
          model: 'm:free',
          choices: [{ index: 0, delta: { reasoning_details: details } }],
        })}`;
      const body = (await reassemble(
        [
          chunk([{ type: 'reasoning.text', text: 'a', index: 1 }]),
          chunk([{ type: 'reasoning.text', text: 'x', index: 0, format: 'f' }]),
          chunk([{ text: 'b', index: 1, signature: null }]),
          chunk([{ text: 'y', index: 0, signature: 'sig' }]),
          DONE,
        ].join('\n')
      )) as { choices: { message: { reasoning_details: unknown[]; reasoning?: string } }[] };
      const message = body.choices[0]?.message;
      expect(message?.reasoning_details).toEqual([
        // a later null field never overwrites or seeds anything
        { type: 'reasoning.text', text: 'ab', index: 1 },
        { type: 'reasoning.text', text: 'xy', index: 0, format: 'f', signature: 'sig' },
      ]);
      expect(message).not.toHaveProperty('reasoning');
    });

    it('omits reasoning and reasoning_details when none arrived, and content is never null', async () => {
      const body = (await reassemble(
        `data: ${JSON.stringify({ id: 'g', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n${DONE}\n`
      )) as { choices: { message: Record<string, unknown> }[] };
      expect(body.choices[0]?.message).toEqual({ role: 'assistant', content: '' });
    });

    it('skips and counts a data line whose JSON does not parse', async () => {
      const body = (await reassemble([L3, 'data: {not json', DONE].join('\n'))) as {
        choices: { message: { content: string } }[];
      };
      expect(body.choices[0]?.message.content).toBe('.');
      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.objectContaining({ malformedChunks: 1, outcome: 'done' }),
        'Free-route stream completed'
      );
    });
  });

  describe('scope gate', () => {
    const outOfScope: [string, string | URL | Request, RequestInit][] = [
      ['a paid model', URL_CHAT, chatInit({ model: 'anthropic/claude-sonnet-4.5' })],
      ['tools present', URL_CHAT, chatInit({ tools: [{ type: 'function' }] })],
      ['stream already true', URL_CHAT, chatInit({ stream: true })],
      ['a non-POST method', URL_CHAT, chatInit({}, { method: 'GET' })],
      ['a non-chat-completions path', 'https://openrouter.ai/api/v1/embeddings', chatInit()],
      ['a non-string body', URL_CHAT, { method: 'POST', body: new Uint8Array([1, 2]) }],
      ['a non-JSON body', URL_CHAT, { method: 'POST', body: 'not json' }],
    ];

    it.each(outOfScope)('sends %s exactly as received', async (_name, url, init) => {
      const original = new Response('{}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
      fetchMock.mockResolvedValueOnce(original);
      const bodyBefore = init.body;

      const result = await fetchMaybeStreamed(url, init);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]?.[0]).toBe(url);
      expect(fetchMock.mock.calls[0]?.[1]).toBe(init);
      expect(init.body).toBe(bodyBefore);
      expect(result).toBe(original);
    });

    it('accepts a URL object and a Request url for the path check', async () => {
      fetchMock.mockImplementation(async () => sseResponse(`${L3}\n${DONE}\n`));
      await fetchMaybeStreamed(new URL(URL_CHAT), chatInit());
      await fetchMaybeStreamed(new Request(URL_CHAT, { method: 'POST' }), {
        body: chatInit().body,
      });
      for (const call of fetchMock.mock.calls) {
        expect(JSON.parse((call[1] as RequestInit).body as string)).toMatchObject({ stream: true });
      }
    });

    it('passes an undefined init straight through', async () => {
      const original = new Response('x');
      fetchMock.mockResolvedValueOnce(original);
      expect(await fetchMaybeStreamed(URL_CHAT, undefined)).toBe(original);
      expect(fetchMock).toHaveBeenCalledWith(URL_CHAT, undefined);
    });

    it('rewrites an in-scope body with stream and include_usage and keeps every other key', async () => {
      fetchMock.mockResolvedValueOnce(sseResponse(`${L3}\n${DONE}\n`));
      const init = chatInit();
      const original = JSON.parse(init.body as string) as Record<string, unknown>;

      await fetchMaybeStreamed(URL_CHAT, init);

      const sent = JSON.parse((fetchMock.mock.calls[0]?.[1] as RequestInit).body as string);
      expect(sent).toEqual({
        ...original,
        stream: true,
        stream_options: { include_usage: true },
      });
      expect(sent.provider).toEqual({ data_collection: 'deny', only: ['Recursive'] });
      expect(sent.transforms).toEqual(['middle-out']);
      expect(sent.cache_control).toEqual({ type: 'ephemeral' });
    });

    it('merges include_usage into an existing stream_options object', async () => {
      fetchMock.mockResolvedValueOnce(sseResponse(`${L3}\n${DONE}\n`));
      await fetchMaybeStreamed(URL_CHAT, chatInit({ stream_options: { other: 1 } }));
      const sent = JSON.parse((fetchMock.mock.calls[0]?.[1] as RequestInit).body as string);
      expect(sent.stream_options).toEqual({ other: 1, include_usage: true });
    });

    it('streams and round-trips a vision-shaped request on a free model', async () => {
      const messages = [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'describe' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
          ],
        },
      ];
      fetchMock.mockResolvedValueOnce(sseResponse(`${L3}\n${DONE}\n`));
      const response = await fetchMaybeStreamed(
        URL_CHAT,
        chatInit({ model: 'google/gemma-3-27b-it:free', messages })
      );
      const sent = JSON.parse((fetchMock.mock.calls[0]?.[1] as RequestInit).body as string);
      expect(sent).toMatchObject({ stream: true, messages });
      const body = JSON.parse(await response.text()) as {
        choices: { message: { content: string } }[];
      };
      expect(body.choices[0]?.message.content).toBe('.');
    });

    it('passes the caller signal to the upstream fetch', async () => {
      const ac = new AbortController();
      fetchMock.mockResolvedValueOnce(sseResponse(`${L3}\n${DONE}\n`));
      await fetchMaybeStreamed(URL_CHAT, chatInit({}, { signal: ac.signal }));
      expect((fetchMock.mock.calls[0]?.[1] as RequestInit).signal).toBe(ac.signal);
    });
  });

  describe('response handling', () => {
    it('passes a non-200 response through untouched', async () => {
      const original = new Response('{"error":{"message":"rate"}}', {
        status: 429,
        headers: { 'content-type': 'text/event-stream' },
      });
      fetchMock.mockResolvedValueOnce(original);
      expect(await fetchMaybeStreamed(URL_CHAT, chatInit())).toBe(original);
    });

    it('passes a 200 JSON response through untouched', async () => {
      const original = new Response('{"choices":[]}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
      fetchMock.mockResolvedValueOnce(original);
      expect(await fetchMaybeStreamed(URL_CHAT, chatInit())).toBe(original);
    });

    it('synthesizes application/json with no content-length and keeps the other headers', async () => {
      fetchMock.mockResolvedValueOnce(
        sseResponse(`${L3}\n${DONE}\n`, {
          'content-length': '999',
          'content-encoding': 'gzip',
          'x-generation-id': 'gen-9',
        })
      );
      const response = await fetchMaybeStreamed(URL_CHAT, chatInit());
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('application/json');
      expect(response.headers.get('content-length')).toBeNull();
      expect(response.headers.get('content-encoding')).toBeNull();
      expect(response.headers.get('x-generation-id')).toBe('gen-9');
      await response.text();
    });
  });

  describe('mid-stream error event (documentation-derived shape, not probed)', () => {
    const error = {
      code: 502,
      message: 'Provider disconnected',
      metadata: { provider_name: 'P' },
    };

    it('documentation-derived: an error event after output yields the completion finished with "error", error on choices[0] and top level', async () => {
      const text = [
        L1,
        `data: ${JSON.stringify({ id: 'gen-x', model: 'm:free', provider: 'P', error })}`,
        L3,
        DONE,
      ].join('\n');
      const body = await reassemble(text);
      // envelope fields: the latest value seen (the error chunk's) wins
      expect(body).toEqual({
        id: 'gen-x',
        created: 1797229777,
        model: 'm:free',
        provider: 'P',
        object: 'chat.completion',
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: '',
              reasoning: 'The',
              reasoning_details: [
                { type: 'reasoning.text', text: 'The', format: 'unknown', index: 0 },
              ],
            },
            finish_reason: 'error',
            native_finish_reason: null,
            error,
          },
        ],
        error,
      });
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: 'error_event' }),
        'Free-route stream ended abnormally'
      );
    });

    it('documentation-derived: an error chunk carrying choices yields a completion with every choice finished with "error"', async () => {
      const errorChunk = {
        id: 'gen-y',
        model: 'm:free',
        error,
        choices: [
          { index: 0, delta: { content: '' }, finish_reason: 'error' },
          { index: 1, delta: { content: '' }, finish_reason: null },
        ],
      };
      const body = (await reassemble(`data: ${JSON.stringify(errorChunk)}\n\n`)) as {
        choices: { finish_reason: unknown; error?: unknown }[];
        error: unknown;
      };
      expect(body.choices.map(choice => choice.finish_reason)).toEqual(['error', 'error']);
      expect(body.choices[0]?.error).toEqual(error);
      expect(body.choices[1]).not.toHaveProperty('error');
      expect(body.error).toEqual(error);
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: 'error_event' }),
        'Free-route stream ended abnormally'
      );
    });

    it('documentation-derived: an error event with no choices and no prior output yields { error } with no choices key', async () => {
      const text = [
        COMMENT,
        `data: ${JSON.stringify({ id: 'gen-x', model: 'm:free', provider: 'P', error })}`,
        L3,
        DONE,
      ].join('\n');
      const body = await reassemble(text);
      expect(body).toEqual({ id: 'gen-x', model: 'm:free', provider: 'P', error });
      expect(body).not.toHaveProperty('choices');
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: 'error_event' }),
        'Free-route stream ended abnormally'
      );
    });

    it('a non-object error field is assembled as ordinary data and its finish_reason propagates', async () => {
      const chunk = {
        id: 'gen-z',
        model: 'm:free',
        error: 'boom',
        choices: [{ index: 0, delta: { content: 'x' }, finish_reason: 'error' }],
      };
      const body = (await reassemble([`data: ${JSON.stringify(chunk)}`, DONE].join('\n'))) as {
        choices: { finish_reason: unknown; message: { content: string } }[];
      };
      expect(body.choices[0]?.finish_reason).toBe('error');
      expect(body.choices[0]?.message.content).toBe('x');
      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: 'done' }),
        'Free-route stream completed'
      );
    });

    it('documentation-derived: an error chunk with choices: [] and no prior output yields the error-only body', async () => {
      const chunk = { id: 'gen-e', model: 'm:free', choices: [], error: { message: 'boom' } };
      const body = await reassemble(`data: ${JSON.stringify(chunk)}\n\n`);
      expect(body).toEqual({ id: 'gen-e', model: 'm:free', error: { message: 'boom' } });
    });

    it('documentation-derived: a classified code (402) after output keeps the error-only body, so its status survives', async () => {
      const credits = { code: 402, message: 'Insufficient credits' };
      const text = [
        L1,
        L3,
        `data: ${JSON.stringify({ id: 'gen-x', model: 'm:free', provider: 'P', error: credits })}`,
      ].join('\n');
      const body = await reassemble(text);
      expect(body).toEqual({ id: 'gen-x', model: 'm:free', provider: 'P', error: credits });
      expect(body).not.toHaveProperty('choices');
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: 'error_event' }),
        'Free-route stream ended abnormally'
      );
    });

    it('documentation-derived: a classified code (429) on a chunk carrying choices keeps the error-only body', async () => {
      const rateLimit = { code: 429, message: 'Rate limited' };
      const chunk = {
        id: 'gen-r',
        model: 'm:free',
        error: rateLimit,
        choices: [{ index: 0, delta: { content: '' }, finish_reason: 'error' }],
      };
      const body = await reassemble([L3, `data: ${JSON.stringify(chunk)}`].join('\n'));
      expect(body).toEqual({
        id: 'gen-r',
        model: 'm:free',
        provider: 'Recursive',
        error: rateLimit,
      });
    });

    it('strips metadata.flagged_input from the completion body', async () => {
      const flagged = { ...error, metadata: { provider_name: 'P', flagged_input: 'secret words' } };
      const body = (await reassemble(
        [L3, `data: ${JSON.stringify({ id: 'gen-x', error: flagged })}`].join('\n')
      )) as { error: unknown; choices: { error?: unknown }[] };
      expect(body.error).toEqual(error);
      expect(body.choices[0]?.error).toEqual(error);
      expect(JSON.stringify(body)).not.toContain('secret words');
    });

    it('strips metadata.flagged_input from the error-only body', async () => {
      const flagged = {
        code: 403,
        message: 'Flagged',
        metadata: { reasons: ['x'], flagged_input: 'secret words' },
      };
      const body = await reassemble(`data: ${JSON.stringify({ id: 'gen-f', error: flagged })}\n\n`);
      expect(body).toEqual({
        id: 'gen-f',
        error: { code: 403, message: 'Flagged', metadata: { reasons: ['x'] } },
      });
    });

    it('documentation-derived: details-only output then an error chunk with no choices and no code yields the completion', async () => {
      const details = `data: ${JSON.stringify({
        id: 'gen-d',
        model: 'm:free',
        choices: [{ index: 0, delta: { reasoning_details: [{ text: 'Thinking', index: 0 }] } }],
      })}`;
      const noCode = { message: 'Provider disconnected' };
      const body = (await reassemble(
        [details, `data: ${JSON.stringify({ error: noCode })}`].join('\n')
      )) as {
        choices: { finish_reason: unknown; message: { reasoning_details?: unknown } }[];
        error: unknown;
      };
      expect(body.choices[0]?.finish_reason).toBe('error');
      expect(body.choices[0]?.message.reasoning_details).toEqual([{ text: 'Thinking', index: 0 }]);
      expect(body.error).toEqual(noCode);
    });

    it('documentation-derived: stops reading upstream after the error event', async () => {
      const { ctl, settled } = await startControlled();
      ctl.push(`data: ${JSON.stringify({ error: { code: 500, message: 'boom' } })}\n\n`);
      const result = await settled;
      expect(JSON.parse(result.text ?? '{}')).toEqual({ error: { code: 500, message: 'boom' } });
      // the upstream was cancelled, so the source stream no longer accepts chunks
      expect(() => ctl.push('data: late\n\n')).toThrow();
    });
  });

  describe('abnormal ends', () => {
    it('(5a) rejects the body read with the SAME error object when the upstream read rejects', async () => {
      const { ctl, settled } = await startControlled();
      ctl.push(`${L3}\n\n`);
      await tick(0);
      const failure = new Error('socket hang up');
      ctl.fail(failure);
      const result = await settled;
      expect(result.err).toBe(failure);
      expect(result.text).toBeUndefined();
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: 'aborted', progressEvents: 1 }),
        'Free-route stream ended abnormally'
      );
    });

    it('(5a) an abort through init.signal surfaces as a BODY-read rejection, not a fetch rejection', async () => {
      const ac = new AbortController();
      fetchMock.mockImplementationOnce(async (_url: unknown, init?: RequestInit) => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason));
          },
        });
        return sseResponse(stream);
      });
      const response = await fetchMaybeStreamed(URL_CHAT, chatInit({}, { signal: ac.signal }));
      const reading = response.text().then(
        () => undefined,
        (err: unknown) => err
      );
      const reason = new DOMException('aborted by test', 'AbortError');
      ac.abort(reason);
      expect(await reading).toBe(reason);
    });

    it('(5b) a clean EOF without [DONE] but with content completes with finish_reason "error"', async () => {
      const body = (await reassemble([L1, '', L3, ''].join('\n'))) as {
        choices: { finish_reason: string; message: { content: string; reasoning: string } }[];
      };
      expect(body.choices[0]?.finish_reason).toBe('error');
      expect(body.choices[0]?.message.content).toBe('.');
      expect(body.choices[0]?.message.reasoning).toBe('The');
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: 'truncated' }),
        'Free-route stream ended abnormally'
      );
    });

    it('(5b) a clean EOF after reasoning_details-only output completes with finish_reason "error"', async () => {
      const chunk = `data: ${JSON.stringify({
        id: 'g',
        model: 'm:free',
        choices: [
          {
            index: 0,
            delta: { reasoning_details: [{ type: 'reasoning.summary', summary: 'Hm', index: 0 }] },
          },
        ],
      })}`;
      const body = (await reassemble(`${chunk}\n\n`)) as {
        choices: { finish_reason: unknown; message: { reasoning_details?: unknown } }[];
      };
      expect(body.choices[0]?.finish_reason).toBe('error');
      expect(body.choices[0]?.message.reasoning_details).toEqual([
        { type: 'reasoning.summary', summary: 'Hm', index: 0 },
      ]);
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: 'truncated' }),
        'Free-route stream ended abnormally'
      );
    });

    it('(5c) a clean EOF after only encrypted (data-only) reasoning_details still errors the body', async () => {
      const chunk = `data: ${JSON.stringify({
        id: 'g',
        model: 'm:free',
        choices: [
          {
            index: 0,
            delta: { reasoning_details: [{ type: 'reasoning.encrypted', data: 'xyz', index: 0 }] },
          },
        ],
      })}`;
      fetchMock.mockResolvedValueOnce(sseResponse(`${chunk}\n\n`));
      const response = await fetchMaybeStreamed(URL_CHAT, chatInit());
      await expect(response.text()).rejects.toThrow('OpenRouter stream ended before any data');
    });

    it('(5c) a clean EOF with nothing arrived errors the body with the exact message', async () => {
      fetchMock.mockResolvedValueOnce(sseResponse(`${COMMENT}\n\n`));
      const response = await fetchMaybeStreamed(URL_CHAT, chatInit());
      await expect(response.text()).rejects.toThrow('OpenRouter stream ended before any data');
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: 'truncated', progressEvents: 0 }),
        'Free-route stream ended abnormally'
      );
    });
  });

  describe('telemetry', () => {
    it('logs exact progress timing for a completed stream', async () => {
      const { ctl, settled } = await startControlled();
      ctl.push(`${COMMENT}\n\n`);
      await tick(100);
      ctl.push(`${L1}\n\n`); // progress at 100
      await tick(250);
      ctl.push(`${L2}\n\n`); // progress at 350 (gap 250)
      await tick(50);
      ctl.push(`${L3}\n\n`); // progress at 400 (gap 50)
      await tick(10);
      ctl.push(`${L4}\n\n`); // no progress
      await tick(5);
      ctl.push(`${L5}\n\n${DONE}\n\n`); // no progress, total 415
      await settled;

      expect(mockLogger.info).toHaveBeenCalledWith(
        {
          model: FREE_MODEL,
          routedModel: FREE_MODEL,
          timeToFirstProgressMs: 100,
          maxProgressGapMs: 250,
          totalMs: 415,
          progressEvents: 3,
          malformedChunks: 0,
          outcome: 'done',
        },
        'Free-route stream completed'
      );
      expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    it('does not count whitespace-only content or reasoning as progress', async () => {
      const chunk = (delta: Record<string, unknown>): string =>
        `data: ${JSON.stringify({ id: 'g', model: 'm:free', choices: [{ index: 0, delta }] })}`;
      await reassemble(
        [
          chunk({ content: '  \n' }),
          chunk({ reasoning: ' ' }),
          chunk({ reasoning_details: [{ text: '\t', index: 0 }] }),
          DONE,
        ].join('\n')
      );
      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.objectContaining({
          progressEvents: 0,
          timeToFirstProgressMs: null,
          maxProgressGapMs: null,
        }),
        'Free-route stream completed'
      );
    });

    it('counts summary-only reasoning_details fragments as progress', async () => {
      const chunk = (fragment: Record<string, unknown>): string =>
        `data: ${JSON.stringify({
          id: 'g',
          model: 'm:free',
          choices: [{ index: 0, delta: { reasoning_details: [fragment] } }],
        })}`;
      await reassemble(
        [
          chunk({ type: 'reasoning.summary', summary: 'Thinking', index: 0 }),
          chunk({ type: 'reasoning.summary', summary: ' more', index: 0 }),
          chunk({ type: 'reasoning.summary', summary: '  ', index: 0 }),
          DONE,
        ].join('\n')
      );
      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.objectContaining({ progressEvents: 2 }),
        'Free-route stream completed'
      );
    });

    it('logs one "cancelled" warn line when the consumer cancels the body mid-stream', async () => {
      const ctl = controlledStream();
      fetchMock.mockResolvedValueOnce(sseResponse(ctl.stream));
      const response = await fetchMaybeStreamed(URL_CHAT, chatInit());
      ctl.push(`${L3}\n\n`);
      await tick(0);
      await response.body?.cancel('consumer gave up');
      expect(mockLogger.warn).toHaveBeenCalledTimes(1);
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: 'cancelled', progressEvents: 1 }),
        'Free-route stream ended abnormally'
      );
      expect(mockLogger.info).not.toHaveBeenCalled();
      // the upstream was cancelled too
      expect(() => ctl.push('data: late\n\n')).toThrow();
    });

    it('does not report again when the body is cancelled after the stream already reported', async () => {
      fetchMock.mockResolvedValueOnce(sseResponse(FULL_STREAM));
      const response = await fetchMaybeStreamed(URL_CHAT, chatInit());
      // the stream pulls eagerly: wait until the completed outcome is logged,
      // with the synthesized body still queued and unread
      await vi.waitFor(() => expect(mockLogger.info).toHaveBeenCalledTimes(1));
      await response.body?.cancel('consumer gave up');
      expect(mockLogger.info).toHaveBeenCalledTimes(1);
      expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    it('logs no content, prompt or url', async () => {
      await reassemble(FULL_STREAM);
      const serialized = JSON.stringify(mockLogger.info.mock.calls);
      expect(serialized).not.toContain('The user');
      expect(serialized).not.toContain('openrouter.ai');
    });
  });
});
