/**
 * Free-route stream reassembly — WIRING / seam test.
 *
 * Runs the REAL chain — `createOpenRouterFetch` -> real `ChatOpenAI` (built as
 * the canary and ModelFactory build it) -> `invoke` -> the reasoning extractor
 * -> `parseApiError` — and fakes only the global `fetch` (the network).
 *
 * Pins three seams the unit suites cannot see:
 * 1. an upstream SSE stream arrives at LangChain as a normal completion, with
 *    reasoning, usage and the routed model intact;
 * 2. error classification parity: an abort that kills a streamed free-route
 *    body classifies the same as the same abort killing a non-streamed paid
 *    body, with exactly one upstream fetch each (no retry, no abort of our own);
 * 3. what a stream that ends with nothing arrived classifies as.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ChatOpenAI } from '@langchain/openai';
import { ApiErrorCategory } from '@tzurot/common-types/constants/error';
import { parseApiError } from '../../utils/apiErrorParser.js';

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { createOpenRouterFetch } from './OpenRouterFetch.js';
import { extractAndPopulateOpenRouterReasoning } from './extractOpenRouterReasoning.js';

const FREE_MODEL = 'recursive/flint-v1.1:free';
const PAID_MODEL = 'anthropic/claude-sonnet-4.5';

const CHUNK_BASE =
  '"id":"gen-1797229777-3KRzRy1hBeWKC3S6ES8b","object":"chat.completion.chunk","created":1797229777,"model":"recursive/flint-v1.1:free","provider":"Recursive"';
const SSE_FIXTURE = [
  ': OPENROUTER PROCESSING',
  `data: {${CHUNK_BASE},"choices":[{"index":0,"delta":{"content":"","role":"assistant","reasoning":"The","reasoning_details":[{"type":"reasoning.text","text":"The","format":"unknown","index":0}]},"finish_reason":null,"native_finish_reason":null}]}`,
  `data: {${CHUNK_BASE},"choices":[{"index":0,"delta":{"content":"","role":"assistant","reasoning":" user","reasoning_details":[{"type":"reasoning.text","text":" user","format":"unknown","index":0}]},"finish_reason":null,"native_finish_reason":null}]}`,
  `data: {${CHUNK_BASE},"choices":[{"index":0,"delta":{"content":".","role":"assistant"},"finish_reason":null,"native_finish_reason":null}]}`,
  `data: {${CHUNK_BASE},"choices":[{"index":0,"delta":{"content":"","role":"assistant","reasoning":null},"finish_reason":"stop","native_finish_reason":"stop"}]}`,
  `data: {${CHUNK_BASE},"service_tier":null,"choices":[{"index":0,"delta":{"content":"","role":"assistant"},"finish_reason":"stop","native_finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":356,"total_tokens":368,"cost":0}}`,
  'data: [DONE]',
  '',
].join('\n\n');

function buildModel(modelName: string): ChatOpenAI {
  return new ChatOpenAI({
    modelName,
    apiKey: 'sk-seam-test',
    maxRetries: 0,
    configuration: {
      baseURL: 'https://openrouter.ai/api/v1',
      fetch: createOpenRouterFetch({ transforms: ['middle-out'] }),
    },
    __includeRawResponse: true,
  });
}

const MESSAGES = [{ role: 'user', content: 'hi' }];

describe('free-route stream reassembly (wiring / seam test)', () => {
  let originalFetch: typeof globalThis.fetch;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('delivers a streamed free-route reply through the real ChatOpenAI as a normal completion', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(SSE_FIXTURE, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    );

    const result = await buildModel(FREE_MODEL).invoke(MESSAGES);

    // The wire request was rewritten to stream, with the injected params kept.
    const sent = JSON.parse((fetchMock.mock.calls[0]?.[1] as RequestInit).body as string);
    expect(sent).toMatchObject({
      model: FREE_MODEL,
      stream: true,
      stream_options: { include_usage: true },
      transforms: ['middle-out'],
    });

    expect(result.content).toBe('.');

    // The raw response LangChain surfaces carries the REASSEMBLED reasoning.
    const raw = (result.additional_kwargs as Record<string, unknown>).__raw_response as {
      choices: { message: { reasoning: string; reasoning_details: unknown[] } }[];
    };
    expect(raw.choices[0]?.message.reasoning).toBe('The user');

    extractAndPopulateOpenRouterReasoning(result);
    expect(result.additional_kwargs.reasoning).toBe('The user');
    expect(result.response_metadata.reasoning_details).toEqual([
      { type: 'reasoning.text', text: 'The user', format: 'unknown', index: 0 },
    ]);
    expect(result.response_metadata.model_name).toBe(FREE_MODEL);
    expect(result.response_metadata.openrouter).toMatchObject({
      provider: 'Recursive',
      model: FREE_MODEL,
    });
    expect(result.usage_metadata).toMatchObject({
      input_tokens: 12,
      output_tokens: 356,
      total_tokens: 368,
    });
  });

  describe('error classification parity', () => {
    /** An upstream body that errors with the request signal's reason when aborted. */
    function abortableBody(init: RequestInit | undefined, started: { pulled: boolean }) {
      return new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason));
        },
        pull() {
          started.pulled = true;
          return new Promise<void>(() => undefined);
        },
      });
    }

    async function invokeAbortedMidBody(modelName: string, contentType: string): Promise<unknown> {
      const started = { pulled: false };
      fetchMock.mockImplementationOnce(async (_url: unknown, init?: RequestInit) => {
        return new Response(abortableBody(init, started), {
          status: 200,
          headers: { 'content-type': contentType },
        });
      });
      const ac = new AbortController();
      const outcome = buildModel(modelName)
        .invoke(MESSAGES, { signal: ac.signal })
        .then(
          () => undefined,
          (err: unknown) => err
        );
      await vi.waitFor(() => expect(started.pulled).toBe(true));
      ac.abort();
      return outcome;
    }

    it('classifies a mid-body abort the same for a streamed free route and a non-streamed paid body', async () => {
      const freeError = await invokeAbortedMidBody(FREE_MODEL, 'text/event-stream');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const freeCategory = parseApiError(freeError).category;

      fetchMock.mockClear();
      const paidError = await invokeAbortedMidBody(PAID_MODEL, 'application/json');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const paidCategory = parseApiError(paidError).category;

      expect(freeError).toBeDefined();
      expect(paidError).toBeDefined();
      expect(freeCategory).toBe(paidCategory);
      expect(freeCategory).toBe(ApiErrorCategory.TIMEOUT);
      expect(parseApiError(freeError).shouldRetry).toBe(parseApiError(paidError).shouldRetry);
    });
  });

  it('a stream that ends with nothing arrived rejects the invoke and classifies as retryable UNKNOWN, not a silent empty reply', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(': OPENROUTER PROCESSING\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    );

    const error = await buildModel(FREE_MODEL)
      .invoke(MESSAGES)
      .then(
        () => undefined,
        (err: unknown) => err
      );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(error).toBeInstanceOf(Error);
    const parsed = parseApiError(error);
    expect(parsed.category).toBe(ApiErrorCategory.UNKNOWN);
    // UNKNOWN is a retryable type: the LLMInvoker ladder retries it.
    expect(parsed.shouldRetry).toBe(true);
  });
});
