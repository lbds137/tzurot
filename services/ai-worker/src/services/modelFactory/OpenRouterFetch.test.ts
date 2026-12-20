/**
 * Tests for OpenRouterFetch
 *
 * Verifies custom fetch wrapper behavior:
 * - Request-side OpenRouter param injection (transforms, route, verbosity)
 * - Fail-closed request side when `provider` routing is carried: a POST body
 *   that cannot carry the routing object (non-string, non-JSON, non-object,
 *   Request-wrapped) rejects before any fetch; tuning-only params keep the
 *   historical fail-open
 * - 400-class JSON error recovery (synthesizing 200 from error responses
 *   that contain valid `choices[0].message.content` or reasoning-as-response)
 * - Pass-through behavior (non-JSON, 5xx, unparseable bodies)
 *
 * Reasoning extraction itself happens downstream via
 * `extractAndPopulateOpenRouterReasoning` after LangChain produces an AIMessage —
 * not at the HTTP layer. Tests for that helper live in
 * `extractOpenRouterReasoning.test.ts`. Contract tests for the
 * `__includeRawResponse` LangChain option live in
 * `extractOpenRouterReasoning.canary.test.ts`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ApiErrorCategory, MAX_ERROR_MESSAGE_LENGTH } from '@tzurot/common-types/constants/error';
import { parseApiError } from '../../utils/apiErrorParser.js';

// Stable hoisted mock object — the file's createLogger factory used to return
// a NEW object per call, so no test could reach the module-level logger.
// `vi.clearAllMocks()` in `beforeEach` resets it between tests.
const mockLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

// Mock @tzurot/common-types
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => mockLogger,
  };
});

import { createOpenRouterFetch } from './OpenRouterFetch.js';
import type { OpenRouterExtraParams } from './OpenRouterFetch.js';

// Compile-time pin for the graduated rollback lever: dropping `ttl` must
// typecheck, so a mid-incident rollback can be the one-line
// `OPENROUTER_PROMPT_CACHE_CONTROL` -> `{ type: 'ephemeral' }`. OpenRouter's
// default for ttl-less ephemeral is the 5-minute tier.
const rollbackCacheControl: OpenRouterExtraParams['cacheControl'] = { type: 'ephemeral' };
void rollbackCacheControl;

describe('OpenRouterFetch', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  /** Create a mock Response */
  function mockResponse(body: unknown, status: number, contentType = 'application/json'): Response {
    return new Response(JSON.stringify(body), {
      status,
      statusText: status === 200 ? 'OK' : 'Error',
      headers: { 'content-type': contentType },
    });
  }

  /** Create a custom fetch from createOpenRouterFetch (empty params for response-only tests) */
  function createFetch(): (url: string | URL | Request, init?: RequestInit) => Promise<Response> {
    return createOpenRouterFetch({});
  }

  it('should pass through 200 responses unchanged (no reasoning mutation)', async () => {
    const customFetch = createFetch();

    const responseBody = {
      choices: [
        {
          message: {
            content: 'Hello world',
            reasoning: 'I thought carefully',
          },
        },
      ],
    };

    globalThis.fetch = vi.fn().mockResolvedValueOnce(mockResponse(responseBody, 200));

    const result = await customFetch('https://api.test.com/v1/chat', {
      method: 'GET',
    });
    const resultBody = (await result.json()) as Record<string, unknown>;
    const choices = resultBody.choices as Array<{
      message: { content: string; reasoning: string };
    }>;

    expect(result.status).toBe(200);
    // Body should be unchanged — reasoning extraction happens downstream now
    expect(choices[0].message.content).toBe('Hello world');
    expect(choices[0].message.reasoning).toBe('I thought carefully');
    expect(choices[0].message.content).not.toContain('<reasoning>');
  });

  it('should return original response when JSON parse fails (clone preserves body)', async () => {
    const customFetch = createFetch();

    globalThis.fetch = vi.fn().mockResolvedValueOnce(
      new Response('not valid json', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );

    const result = await customFetch('https://api.test.com/v1/chat', {
      method: 'GET',
    });

    // Should return original response with body intact (since we cloned)
    expect(result.status).toBe(200);
    const text = await result.text();
    expect(text).toBe('not valid json');

    // The failed parse is named rather than swallowed, so a body that never
    // arrived is distinguishable from one that arrived malformed. `bodyChars`
    // is the field carrying that distinction: the body text DID arrive here,
    // all 14 characters of `not valid json`, and only the parse failed.
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 200,
        errName: 'SyntaxError',
        bodyMs: expect.any(Number),
        bodyChars: 14,
      }),
      'Custom fetch body inspection failed — passing the response through'
    );
  });

  it('should recover valid content from 400 response', async () => {
    const customFetch = createFetch();

    const responseBody = {
      choices: [
        {
          message: {
            content: 'Valid response content',
          },
        },
      ],
      error: { message: 'Some provider error' },
    };

    globalThis.fetch = vi.fn().mockResolvedValueOnce(mockResponse(responseBody, 400));

    const result = await customFetch('https://api.test.com/v1/chat', {
      method: 'GET',
    });

    // Should synthesize a 200 response with the recovered content
    expect(result.status).toBe(200);
    const body = (await result.json()) as Record<string, unknown>;
    const choices = body.choices as Array<{ message: { content: string } }>;
    expect(choices[0].message.content).toBe('Valid response content');
  });

  it('should pass through 400 response when no valid content', async () => {
    const customFetch = createFetch();

    const responseBody = {
      error: { message: 'Context length exceeded' },
    };

    globalThis.fetch = vi.fn().mockResolvedValueOnce(mockResponse(responseBody, 400));

    const result = await customFetch('https://api.test.com/v1/chat', {
      method: 'GET',
    });

    // Should pass through the error response unchanged
    expect(result.status).toBe(400);
  });

  it('should pass through 400 response with empty content', async () => {
    const customFetch = createFetch();

    const responseBody = {
      choices: [
        {
          message: {
            content: '',
          },
        },
      ],
    };

    globalThis.fetch = vi.fn().mockResolvedValueOnce(mockResponse(responseBody, 400));

    const result = await customFetch('https://api.test.com/v1/chat', {
      method: 'GET',
    });

    expect(result.status).toBe(400);
  });

  it('should pass through 400 response with unparseable JSON body', async () => {
    const customFetch = createFetch();

    globalThis.fetch = vi.fn().mockResolvedValueOnce(
      new Response('not json at all', {
        status: 400,
        headers: { 'content-type': 'application/json' },
      })
    );

    const result = await customFetch('https://api.test.com/v1/chat', {
      method: 'GET',
    });

    // Should fall through and return original error response
    expect(result.status).toBe(400);
  });

  it('should NOT attempt content recovery for 500/502 errors', async () => {
    const customFetch = createFetch();

    const responseBody = {
      choices: [
        {
          message: {
            content: 'This should not be recovered',
          },
        },
      ],
    };

    globalThis.fetch = vi.fn().mockResolvedValueOnce(mockResponse(responseBody, 502));

    const result = await customFetch('https://api.test.com/v1/chat', {
      method: 'GET',
    });

    // 502 is NOT in the 400-499 range, so no recovery attempted
    expect(result.status).toBe(502);
  });

  it('should preserve reasoning untouched in recovered 400 content (extraction happens downstream)', async () => {
    const customFetch = createFetch();

    const responseBody = {
      choices: [
        {
          message: {
            content: 'Hello world',
            reasoning: 'Deep thinking here',
          },
        },
      ],
    };

    globalThis.fetch = vi.fn().mockResolvedValueOnce(mockResponse(responseBody, 400));

    const result = await customFetch('https://api.test.com/v1/chat', {
      method: 'GET',
    });

    expect(result.status).toBe(200);
    const body = (await result.json()) as Record<string, unknown>;
    const choices = body.choices as Array<{ message: { content: string; reasoning: string } }>;
    // Recovery preserves both fields verbatim — extraction happens in the
    // downstream extractAndPopulateOpenRouterReasoning helper after LangChain parse
    expect(choices[0].message.content).toBe('Hello world');
    expect(choices[0].message.reasoning).toBe('Deep thinking here');
    expect(choices[0].message.content).not.toContain('<reasoning>');
  });

  it('should NOT attempt content recovery for non-JSON 400 responses', async () => {
    const customFetch = createFetch();

    globalThis.fetch = vi.fn().mockResolvedValueOnce(
      new Response('Bad Request', {
        status: 400,
        headers: { 'content-type': 'text/plain' },
      })
    );

    const result = await customFetch('https://api.test.com/v1/chat', {
      method: 'GET',
    });

    expect(result.status).toBe(400);
  });

  it('should recover reasoning-as-response from 400 (relocates to content, clears reasoning)', async () => {
    const customFetch = createFetch();

    const responseBody = {
      choices: [
        {
          message: {
            content: '',
            reasoning: 'Model put dialogue here by mistake',
            reasoning_details: [
              { type: 'reasoning.text', text: 'Model put dialogue here by mistake' },
            ],
          },
        },
      ],
      error: { message: 'Some provider error' },
    };

    globalThis.fetch = vi.fn().mockResolvedValueOnce(mockResponse(responseBody, 400));

    const result = await customFetch('https://api.test.com/v1/chat', {
      method: 'GET',
    });

    // Synthesizes a 200; relocates reasoning text into `content` and clears
    // `reasoning` + `reasoning_details` so the downstream extractor doesn't
    // ALSO surface the same text as thinking content (which would duplicate the
    // actual response into the audit-trail)
    expect(result.status).toBe(200);
    const body = (await result.json()) as Record<string, unknown>;
    const choices = body.choices as Array<{
      message: { content: string; reasoning?: string; reasoning_details?: unknown };
    }>;
    expect(choices[0].message.content).toBe('Model put dialogue here by mistake');
    expect(choices[0].message.reasoning).toBeUndefined();
    expect(choices[0].message.reasoning_details).toBeUndefined();
  });

  it('should recover reasoning_details-only response from 400 (no string `reasoning` field)', async () => {
    const customFetch = createFetch();

    // Some providers emit the response only via reasoning_details, omitting
    // the convenience `reasoning` string. Empty content + reasoning_details
    // only must still be recoverable.
    const responseBody = {
      choices: [
        {
          message: {
            content: '',
            reasoning_details: [{ type: 'reasoning.text', text: 'Recovered from details only' }],
          },
        },
      ],
      error: { message: 'Some provider error' },
    };

    globalThis.fetch = vi.fn().mockResolvedValueOnce(mockResponse(responseBody, 400));

    const result = await customFetch('https://api.test.com/v1/chat', {
      method: 'GET',
    });

    expect(result.status).toBe(200);
    const body = (await result.json()) as Record<string, unknown>;
    const choices = body.choices as Array<{
      message: { content: string; reasoning?: string; reasoning_details?: unknown };
    }>;
    expect(choices[0].message.content).toBe('Recovered from details only');
    expect(choices[0].message.reasoning).toBeUndefined();
    expect(choices[0].message.reasoning_details).toBeUndefined();
  });

  it('should NOT synthesize 200 when 400 has empty content + empty reasoning_details', async () => {
    const customFetch = createFetch();

    const responseBody = {
      choices: [
        {
          message: {
            content: '',
            reasoning_details: [],
          },
        },
      ],
      error: { message: 'Genuine error, nothing to recover' },
    };

    globalThis.fetch = vi.fn().mockResolvedValueOnce(mockResponse(responseBody, 400));

    const result = await customFetch('https://api.test.com/v1/chat', {
      method: 'GET',
    });

    // Empty reasoning_details = no recovery possible; passes through as 400
    expect(result.status).toBe(400);
  });

  it('should inject OpenRouter params into POST request body', async () => {
    const customFetch = createOpenRouterFetch({
      transforms: ['middle-out'],
      route: 'fallback',
    });

    const requestBody = { model: 'test-model', messages: [] };
    let capturedBody: string | undefined;

    globalThis.fetch = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
      capturedBody = init?.body as string;
      return Promise.resolve(mockResponse({ choices: [] }, 200));
    });

    await customFetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify(requestBody),
    });

    expect(capturedBody).toBeDefined();
    const parsed = JSON.parse(capturedBody!) as Record<string, unknown>;
    expect(parsed.transforms).toEqual(['middle-out']);
    expect(parsed.route).toBe('fallback');
  });

  it('copies the provider routing object onto the request body exactly as extraParams carries it', async () => {
    const providerRouting: NonNullable<OpenRouterExtraParams['provider']> = {
      only: ['z-ai', 'fireworks', 'together'],
      allow_fallbacks: false,
      data_collection: 'deny',
    };
    const customFetch = createOpenRouterFetch({ provider: providerRouting });

    const requestBody = { model: 'z-ai/glm-5.3-flash', messages: [] };
    let capturedBody: string | undefined;

    globalThis.fetch = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
      capturedBody = init?.body as string;
      return Promise.resolve(mockResponse({ choices: [] }, 200));
    });

    await customFetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify(requestBody),
    });

    expect(capturedBody).toBeDefined();
    const parsed = JSON.parse(capturedBody!) as Record<string, unknown>;
    // The wire object is the SAME shape the resolver produced — field names
    // verbatim, nothing renamed or dropped at the injection seam.
    expect(parsed.provider).toEqual({
      only: ['z-ai', 'fireworks', 'together'],
      allow_fallbacks: false,
      data_collection: 'deny',
    });
  });

  it('omits the provider key from the body when extraParams does not carry one', async () => {
    const customFetch = createFetch();

    let capturedBody: string | undefined;
    globalThis.fetch = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
      capturedBody = init?.body as string;
      return Promise.resolve(mockResponse({ choices: [] }, 200));
    });

    await customFetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'test-model', messages: [] }),
    });

    const parsed = JSON.parse(capturedBody!) as Record<string, unknown>;
    expect(parsed).not.toHaveProperty('provider');
  });

  it('leaves a POST body untouched when extraParams is empty', async () => {
    const customFetch = createFetch();

    const requestBody = JSON.stringify({ model: 'test-model', messages: [] });
    let capturedBody: string | undefined;

    globalThis.fetch = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
      capturedBody = init?.body as string;
      return Promise.resolve(mockResponse({ choices: [{ message: { content: 'ok' } }] }, 200));
    });

    await customFetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      body: requestBody,
    });

    expect(capturedBody).toBe(requestBody);
    const parsed = JSON.parse(capturedBody!) as Record<string, unknown>;
    expect(parsed).not.toHaveProperty('transforms');
    expect(parsed).not.toHaveProperty('route');
    expect(parsed).not.toHaveProperty('verbosity');
  });

  it('should pass body through unchanged when it is not a JSON-parseable string', async () => {
    // Defensive guard: LangChain's ChatOpenAI always passes a string body today,
    // but we don't want a future LangChain version that uses Uint8Array /
    // ReadableStream to crash the fetch — silently skipping param injection
    // is the safe fallback (a debug log breadcrumb makes the skip diagnosable).
    const customFetch = createOpenRouterFetch({
      transforms: ['middle-out'],
      route: 'fallback',
    });

    let capturedBody: unknown;
    globalThis.fetch = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
      capturedBody = init?.body;
      return Promise.resolve(mockResponse({ choices: [] }, 200));
    });

    const nonJsonBody = 'this is not json';
    await customFetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      body: nonJsonBody,
    });

    // Body passes through unchanged — params NOT injected (would have required parsing)
    expect(capturedBody).toBe(nonJsonBody);
  });

  describe('fail-closed provider routing (unroutable POST bodies)', () => {
    const ROUTING: NonNullable<OpenRouterExtraParams['provider']> = {
      only: ['z-ai', 'fireworks', 'together'],
      allow_fallbacks: false,
      data_collection: 'deny',
    };
    const CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions';

    /** Swap in a fetch mock that must never fire on the fail-closed path; returns it for the not-called assertion. */
    function neverFireFetch(): ReturnType<typeof vi.fn> {
      const fetchMock = vi.fn().mockResolvedValue(mockResponse({ choices: [] }, 200));
      globalThis.fetch = fetchMock;
      return fetchMock;
    }

    it('rejects a non-string body (Uint8Array) when provider routing is set; fetch is not called', async () => {
      const customFetch = createOpenRouterFetch({ provider: ROUTING });
      const fetchMock = neverFireFetch();

      await expect(
        customFetch(CHAT_URL, { method: 'POST', body: new Uint8Array([1]) })
      ).rejects.toThrow(
        /OpenRouter request body could not carry provider routing; refusing to send unrouted \(body type: Uint8Array/
      );
      // The root cause is logged at error level at the refusal site itself,
      // before the throw: body type + reason, never body content.
      expect(mockLogger.error).toHaveBeenCalledWith(
        { bodyType: 'Uint8Array', reason: 'POST body is not a JSON string' },
        'Refusing to send OpenRouter request without provider routing'
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('rejects a string body that is not JSON when provider routing is set; fetch is not called', async () => {
      const customFetch = createOpenRouterFetch({ provider: ROUTING });
      const fetchMock = neverFireFetch();

      await expect(customFetch(CHAT_URL, { method: 'POST', body: 'not json' })).rejects.toThrow(
        /refusing to send unrouted \(body type: String/
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('rejects a POST with no body at all when provider routing is set; fetch is not called', async () => {
      const customFetch = createOpenRouterFetch({ provider: ROUTING });
      const fetchMock = neverFireFetch();

      await expect(customFetch(CHAT_URL, { method: 'POST' })).rejects.toThrow(
        /refusing to send unrouted \(body type: undefined/
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('rejects a JSON array body when provider routing is set; fetch is not called', async () => {
      const customFetch = createOpenRouterFetch({ provider: ROUTING });
      const fetchMock = neverFireFetch();

      await expect(customFetch(CHAT_URL, { method: 'POST', body: '[]' })).rejects.toThrow(
        /refusing to send unrouted \(body type: Array/
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('rejects a Request POST as the url with no init when provider routing is set', async () => {
      const customFetch = createOpenRouterFetch({ provider: ROUTING });
      const fetchMock = neverFireFetch();
      const request = new Request(CHAT_URL, {
        method: 'POST',
        body: JSON.stringify({ model: 'test-model', messages: [] }),
      });

      await expect(customFetch(request)).rejects.toThrow(
        /refusing to send unrouted \(body type: Request/
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('passes a Request POST with no init and tuning-only params (no routing) to fetch untouched', async () => {
      const customFetch = createOpenRouterFetch({ transforms: ['middle-out'] });
      const fetchMock = vi.fn().mockResolvedValue(mockResponse({ choices: [] }, 200));
      globalThis.fetch = fetchMock;
      const request = new Request(CHAT_URL, {
        method: 'POST',
        body: JSON.stringify({ model: 'test-model', messages: [] }),
      });

      await customFetch(request);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][0]).toBe(request);
      expect(fetchMock.mock.calls[0][1]).toBeUndefined();
    });

    it('overwrites a provider object already on the body with the routing object', async () => {
      const customFetch = createOpenRouterFetch({ provider: ROUTING });
      let capturedBody: string | undefined;
      globalThis.fetch = vi.fn().mockImplementation((_url: unknown, init?: RequestInit) => {
        capturedBody = init?.body as string;
        return Promise.resolve(mockResponse({ choices: [] }, 200));
      });

      await customFetch(CHAT_URL, {
        method: 'POST',
        body: JSON.stringify({
          model: 'm',
          messages: [],
          provider: { order: ['caller-host'], allow_fallbacks: true },
        }),
      });

      const parsed = JSON.parse(capturedBody!) as Record<string, unknown>;
      expect(parsed.provider).toEqual(ROUTING);
    });

    it('injects routing when the POST method comes from a Request url and init omits method', async () => {
      const customFetch = createOpenRouterFetch({ provider: ROUTING });
      let capturedBody: string | undefined;
      const fetchMock = vi.fn().mockImplementation((_url: unknown, init?: RequestInit) => {
        capturedBody = init?.body as string;
        return Promise.resolve(mockResponse({ choices: [] }, 200));
      });
      globalThis.fetch = fetchMock;

      // Per the Fetch standard, `fetch(request, init)` without `init.method`
      // sends the Request's own POST — so the routing must inject even though
      // `init.method` is absent.
      const request = new Request(CHAT_URL, { method: 'POST' });
      await customFetch(request, { body: JSON.stringify({ model: 'm', messages: [] }) });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(capturedBody).toBeDefined();
      const parsed = JSON.parse(capturedBody!) as Record<string, unknown>;
      expect(parsed.provider).toEqual(ROUTING);
    });

    it('the injection log summarizes provider routing instead of dumping the host list', async () => {
      const customFetch = createOpenRouterFetch({
        transforms: ['middle-out'],
        provider: ROUTING,
      });
      globalThis.fetch = vi.fn().mockResolvedValue(mockResponse({ choices: [] }, 200));

      await customFetch(CHAT_URL, {
        method: 'POST',
        body: JSON.stringify({ model: 'm', messages: [] }),
      });

      const fields = mockLogger.info.mock.calls.find(
        call => call[1] === 'Custom fetch injecting OpenRouter params'
      )?.[0] as Record<string, unknown>;
      const injected = fields.injectedParams as Record<string, unknown>;
      // Every non-provider param survives verbatim.
      expect(injected.transforms).toEqual(['middle-out']);
      // The routing object is a summary — shape + host counts + scalars —
      // never the full host list.
      expect(injected.provider).toEqual({
        shape: 'only',
        allowedHostCount: 3,
        ignoredHostCount: 0,
        allowFallbacks: false,
        dataCollection: 'deny',
      });
      expect(injected.provider).not.toHaveProperty('only');
    });

    it('rejects a non-string init body when the POST method comes from a Request url; fetch is not called', async () => {
      const customFetch = createOpenRouterFetch({ provider: ROUTING });
      const fetchMock = neverFireFetch();

      const request = new Request(CHAT_URL, { method: 'POST' });
      await expect(customFetch(request, { body: new Uint8Array([1]) })).rejects.toThrow(
        /OpenRouter request body could not carry provider routing; refusing to send unrouted \(body type: Uint8Array/
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('negative control: the same non-string body with tuning-only params passes through unchanged', async () => {
      const customFetch = createOpenRouterFetch({ transforms: ['x'] });
      let capturedBody: unknown;
      const fetchMock = vi.fn().mockImplementation((_url: unknown, init?: RequestInit) => {
        capturedBody = init?.body;
        return Promise.resolve(mockResponse({ choices: [] }, 200));
      });
      globalThis.fetch = fetchMock;

      const uint8Body = new Uint8Array([1]);
      await customFetch(CHAT_URL, { method: 'POST', body: uint8Body });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(capturedBody).toBe(uint8Body);
      // The fail-open breadcrumb still fires, naming the body's runtime type.
      expect(mockLogger.debug).toHaveBeenCalledWith(
        expect.objectContaining({ bodyType: 'Uint8Array' }),
        'injectOpenRouterParams: body is not JSON-parseable, skipping param injection'
      );
    });
  });

  it('sends NO request-root cache_control when extraParams carries it (breakpoints are per-block)', async () => {
    const customFetch = createOpenRouterFetch({
      cacheControl: { type: 'ephemeral', ttl: '1h' },
    });

    const requestBody = {
      model: 'anthropic/claude-sonnet-4',
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'hi' },
      ],
    };
    let capturedBody: string | undefined;
    globalThis.fetch = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
      capturedBody = init?.body as string;
      return Promise.resolve(mockResponse({ choices: [] }, 200));
    });

    await customFetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify(requestBody),
    });

    expect(capturedBody).toBeDefined();
    const parsed = JSON.parse(capturedBody!) as Record<string, unknown>;
    expect(parsed).not.toHaveProperty('cache_control');
    const system = (parsed.messages as Array<{ content: Array<Record<string, unknown>> }>)[0];
    expect(system.content[0].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
    expect(parsed.model).toBe('anthropic/claude-sonnet-4');
  });

  it('omits cache_control from the body when extraParams does not carry it (gate lives upstream)', async () => {
    const customFetch = createOpenRouterFetch({
      transforms: ['middle-out'],
    });

    let capturedBody: string | undefined;
    globalThis.fetch = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
      capturedBody = init?.body as string;
      return Promise.resolve(mockResponse({ choices: [] }, 200));
    });

    await customFetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'openai/gpt-5.1', messages: [] }),
    });

    const parsed = JSON.parse(capturedBody!) as Record<string, unknown>;
    expect(parsed).not.toHaveProperty('cache_control');
    // The 4th key composes: existing injection still runs
    expect(parsed.transforms).toEqual(['middle-out']);
  });

  it('injects verbosity into the body when extraParams carries it', async () => {
    const customFetch = createOpenRouterFetch({ verbosity: 'high' });

    let capturedBody: string | undefined;
    globalThis.fetch = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
      capturedBody = init?.body as string;
      return Promise.resolve(mockResponse({ choices: [] }, 200));
    });

    await customFetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'openai/gpt-5.1', messages: [] }),
    });

    const parsed = JSON.parse(capturedBody!) as Record<string, unknown>;
    expect(parsed.verbosity).toBe('high');
  });

  it('skips cache_control silently on a non-JSON body (same fail-open breadcrumb as the other keys)', async () => {
    const customFetch = createOpenRouterFetch({
      cacheControl: { type: 'ephemeral', ttl: '1h' },
    });

    let capturedBody: unknown;
    globalThis.fetch = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
      capturedBody = init?.body;
      return Promise.resolve(mockResponse({ choices: [] }, 200));
    });

    const nonJsonBody = 'this is not json';
    await customFetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      body: nonJsonBody,
    });

    expect(capturedBody).toBe(nonJsonBody);
    expect(mockLogger.debug).toHaveBeenCalledWith(
      expect.objectContaining({ bodyType: 'String' }),
      'injectOpenRouterParams: body is not JSON-parseable, skipping param injection'
    );
  });

  describe('explicit cache breakpoints + session id', () => {
    /** POST a chat-completions body through a fetch built from extraParams, capture the parsed wire body. */
    async function postAndCapture(
      extraParams: OpenRouterExtraParams,
      requestBody: Record<string, unknown>
    ): Promise<Record<string, unknown>> {
      const customFetch = createOpenRouterFetch(extraParams);
      let capturedBody: string | undefined;
      globalThis.fetch = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
        capturedBody = init?.body as string;
        return Promise.resolve(mockResponse({ choices: [] }, 200));
      });

      await customFetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify(requestBody),
      });

      expect(capturedBody).toBeDefined();
      return JSON.parse(capturedBody!) as Record<string, unknown>;
    }

    type TextBlock = { type: string; text: string; cache_control?: Record<string, unknown> };

    it('wraps a string-content system message into a one-block array carrying cache_control', async () => {
      const parsed = await postAndCapture(
        { cacheControl: { type: 'ephemeral', ttl: '1h' } },
        {
          model: 'anthropic/claude-sonnet-4',
          messages: [
            { role: 'system', content: 'You are a test bot' },
            { role: 'user', content: 'hi' },
          ],
        }
      );

      const system = (parsed.messages as Array<{ content: unknown }>)[0];
      expect(system.content).toEqual([
        {
          type: 'text',
          text: 'You are a test bot',
          cache_control: { type: 'ephemeral', ttl: '1h' },
        },
      ]);
      // Later messages are untouched
      expect((parsed.messages as Array<{ content: unknown }>)[1].content).toBe('hi');
    });

    it('attaches cache_control to the LAST text block of an array-content system message', async () => {
      const parsed = await postAndCapture(
        { cacheControl: { type: 'ephemeral', ttl: '1h' } },
        {
          model: 'anthropic/claude-sonnet-4',
          messages: [
            {
              role: 'system',
              content: [
                { type: 'text', text: 'first section' },
                { type: 'text', text: 'second section' },
              ],
            },
            { role: 'user', content: 'hi' },
          ],
        }
      );

      const blocks = (parsed.messages as Array<{ content: TextBlock[] }>)[0].content as TextBlock[];
      expect(blocks[0]).toEqual({ type: 'text', text: 'first section' });
      expect(blocks[1]).toEqual({
        type: 'text',
        text: 'second section',
        cache_control: { type: 'ephemeral', ttl: '1h' },
      });
    });

    /**
     * Which message indices carry a cache_control block mark: a content block
     * that is an object with an OWN `cache_control` property. A text that
     * merely contains the literal string is not a mark.
     */
    function markedIndices(parsed: Record<string, unknown>): number[] {
      return (parsed.messages as unknown[]).flatMap((message, index) => {
        const content = (message as { content?: unknown } | null)?.content;
        const marked =
          Array.isArray(content) &&
          content.some(
            block =>
              typeof block === 'object' && block !== null && Object.hasOwn(block, 'cache_control')
          );
        return marked ? [index] : [];
      });
    }

    const CC = { cacheControl: { type: 'ephemeral', ttl: '1h' } } as const;

    it('first turn [system, user]: marks only the system message, no root directive', async () => {
      const parsed = await postAndCapture(CC, {
        model: 'anthropic/claude-sonnet-4',
        messages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: 'current' },
        ],
      });

      expect(markedIndices(parsed)).toEqual([0]);
      expect((parsed.messages as Array<{ content: unknown }>)[1].content).toBe('current');
      expect(parsed).not.toHaveProperty('cache_control');
    });

    it('[system, crossChannel, user]: marks [0] and [1], never the final message', async () => {
      const parsed = await postAndCapture(CC, {
        model: 'anthropic/claude-sonnet-4',
        messages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: '<prior_conversations>x</prior_conversations>' },
          { role: 'user', content: 'current' },
        ],
      });

      expect(markedIndices(parsed)).toEqual([0, 1]);
      expect((parsed.messages as Array<{ content: unknown }>)[2].content).toBe('current');
      expect(parsed).not.toHaveProperty('cache_control');
    });

    it('[system, cc, u1, a1, u2]: marks exactly [0], [1] and [3]', async () => {
      const parsed = await postAndCapture(CC, {
        model: 'anthropic/claude-sonnet-4',
        messages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: 'cc' },
          { role: 'user', content: 'u1' },
          { role: 'assistant', content: 'a1' },
          { role: 'user', content: 'u2' },
        ],
      });

      expect(markedIndices(parsed)).toEqual([0, 1, 3]);
      const messages = parsed.messages as Array<{ content: unknown }>;
      expect(messages[2].content).toBe('u1');
      expect(messages[4].content).toBe('u2');
      expect(parsed).not.toHaveProperty('cache_control');
    });

    it('logs the number of marked blocks as cacheBreakpoints when cacheControl is set', async () => {
      await postAndCapture(CC, {
        model: 'anthropic/claude-sonnet-4',
        messages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: 'cc' },
          { role: 'user', content: 'u1' },
          { role: 'assistant', content: 'a1' },
          { role: 'user', content: 'u2' },
        ],
      });

      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.objectContaining({ cacheBreakpoints: 3 }),
        'Custom fetch injecting OpenRouter params'
      );
    });

    it('omits cacheBreakpoints from the log when cacheControl is not set', async () => {
      await postAndCapture(
        { transforms: ['middle-out'] },
        {
          model: 'anthropic/claude-sonnet-4',
          messages: [{ role: 'system', content: 'sys' }],
        }
      );

      const fields = mockLogger.info.mock.calls.find(
        call => call[1] === 'Custom fetch injecting OpenRouter params'
      )?.[0] as Record<string, unknown>;
      expect(fields).toBeDefined();
      expect(fields).not.toHaveProperty('cacheBreakpoints');
    });

    it('marks nothing when messages[0] is a user message, whatever the length', async () => {
      const parsed = await postAndCapture(CC, {
        model: 'anthropic/claude-sonnet-4',
        messages: [
          { role: 'user', content: 'u1' },
          { role: 'assistant', content: 'a1' },
          { role: 'user', content: 'u2' },
          { role: 'assistant', content: 'a2' },
          { role: 'user', content: 'u3' },
        ],
      });

      expect(markedIndices(parsed)).toEqual([]);
      expect(parsed).not.toHaveProperty('cache_control');
    });

    it('[system, u1, a1, u2]: marks [0], [1] and [2] ([1] and length-2 are distinct)', async () => {
      const parsed = await postAndCapture(CC, {
        model: 'anthropic/claude-sonnet-4',
        messages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: 'u1' },
          { role: 'assistant', content: 'a1' },
          { role: 'user', content: 'u2' },
        ],
      });

      expect(markedIndices(parsed)).toEqual([0, 1, 2]);
    });

    it('skips a target whose text is empty while marking the others', async () => {
      const parsed = await postAndCapture(CC, {
        model: 'anthropic/claude-sonnet-4',
        messages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: 'u1' },
          { role: 'assistant', content: '' },
          { role: 'user', content: 'u2' },
        ],
      });

      expect(markedIndices(parsed)).toEqual([0, 1]);
      expect((parsed.messages as Array<{ content: unknown }>)[2].content).toBe('');
    });

    it('skips an array-content target whose last text block is empty (no search further back)', async () => {
      const parsed = await postAndCapture(CC, {
        model: 'anthropic/claude-sonnet-4',
        messages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: 'u1' },
          {
            role: 'assistant',
            content: [
              { type: 'text', text: 'earlier' },
              { type: 'text', text: '' },
            ],
          },
          { role: 'user', content: 'u2' },
        ],
      });

      expect(markedIndices(parsed)).toEqual([0, 1]);
    });

    it('marks the LAST text block of an assistant target with array content', async () => {
      const parsed = await postAndCapture(CC, {
        model: 'anthropic/claude-sonnet-4',
        messages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: 'u1' },
          {
            role: 'assistant',
            content: [
              { type: 'text', text: 'part one' },
              { type: 'text', text: 'part two' },
            ],
          },
          { role: 'user', content: 'u2' },
        ],
      });

      const blocks = (parsed.messages as Array<{ content: TextBlock[] }>)[2].content;
      expect(blocks[0]).toEqual({ type: 'text', text: 'part one' });
      expect(blocks[1]).toEqual({
        type: 'text',
        text: 'part two',
        cache_control: { type: 'ephemeral', ttl: '1h' },
      });
    });

    it('skips a target with no text block but still marks the others', async () => {
      const parsed = await postAndCapture(CC, {
        model: 'anthropic/claude-sonnet-4',
        messages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: 'u1' },
          { role: 'assistant', content: [{ type: 'image_url', image_url: { url: 'x' } }] },
          { role: 'user', content: 'u2' },
        ],
      });

      expect(markedIndices(parsed)).toEqual([0, 1]);
    });

    it('never marks the only message of a one-message request (the final message is excluded)', async () => {
      const parsed = await postAndCapture(CC, {
        model: 'anthropic/claude-sonnet-4',
        messages: [{ role: 'system', content: 'sys' }],
      });

      expect(markedIndices(parsed)).toEqual([]);
    });

    it('leaves a string-content system message untouched when no cacheControl is set', async () => {
      const parsed = await postAndCapture(
        { transforms: ['middle-out'] },
        {
          model: 'anthropic/claude-sonnet-4',
          messages: [{ role: 'system', content: 'You are a test bot' }],
        }
      );

      expect((parsed.messages as Array<{ content: unknown }>)[0].content).toBe(
        'You are a test bot'
      );
      expect(parsed).not.toHaveProperty('session_id');
    });

    it('skips the wrap when messages is empty (no system block to mark)', async () => {
      const parsed = await postAndCapture(
        { cacheControl: { type: 'ephemeral', ttl: '1h' } },
        { model: 'anthropic/claude-sonnet-4', messages: [] }
      );

      expect(parsed.messages).toEqual([]);
      expect(parsed).not.toHaveProperty('cache_control');
    });

    it('a text that merely mentions cache_control is not a mark', async () => {
      const parsed = await postAndCapture(CC, {
        model: 'anthropic/claude-sonnet-4',
        messages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: 'u1' },
          { role: 'user', content: 'the literal cache_control here, with no mark' },
        ],
      });

      expect(markedIndices(parsed)).toEqual([0, 1]);
    });

    it('skips a non-object entry at a target index and still marks the others', async () => {
      const parsed = await postAndCapture(CC, {
        model: 'anthropic/claude-sonnet-4',
        messages: [
          { role: 'system', content: 'sys' },
          null,
          { role: 'user', content: 'u1' },
          { role: 'user', content: 'current' },
        ],
      });

      const messages = parsed.messages as unknown[];
      expect(markedIndices(parsed)).toEqual([0, 2]);
      expect(messages[1]).toBeNull();
      expect(messages[3]).toEqual({ role: 'user', content: 'current' });
    });

    it('sends session_id at the request root when extraParams carries it', async () => {
      const parsed = await postAndCapture(
        { cacheControl: { type: 'ephemeral', ttl: '1h' }, sessionId: 'channel-123' },
        {
          model: 'anthropic/claude-sonnet-4',
          messages: [
            { role: 'system', content: 'You are a test bot' },
            { role: 'user', content: 'hi' },
          ],
        }
      );

      expect(parsed.session_id).toBe('channel-123');
      // Sibling of `model`, not a message field
      expect(parsed.model).toBe('anthropic/claude-sonnet-4');
    });

    it('omits session_id when extraParams does not carry it (gate lives upstream)', async () => {
      const parsed = await postAndCapture(
        { cacheControl: { type: 'ephemeral', ttl: '1h' } },
        {
          model: 'anthropic/claude-sonnet-4',
          messages: [{ role: 'system', content: 'You are a test bot' }],
        }
      );

      expect(parsed).not.toHaveProperty('session_id');
    });

    it('does not wrap when the first message is a USER message (no system prompt on the path)', async () => {
      // A promptCaching caller with no system prompt must not get its first
      // user message cache-marked — that prefix changes every turn and could
      // never produce a read.
      const parsed = await postAndCapture(
        { cacheControl: { type: 'ephemeral', ttl: '1h' } },
        {
          model: 'anthropic/claude-sonnet-4',
          messages: [
            { role: 'user', content: 'hi there' },
            { role: 'assistant', content: 'hello' },
          ],
        }
      );

      expect((parsed.messages as Array<{ content: unknown }>)[0].content).toBe('hi there');
      // No cache_control anywhere in the message array
      expect(JSON.stringify(parsed.messages)).not.toContain('cache_control');
      expect(parsed).not.toHaveProperty('cache_control');
    });

    it('wraps a developer-role first message like a system one', async () => {
      const parsed = await postAndCapture(
        { cacheControl: { type: 'ephemeral', ttl: '1h' } },
        {
          model: 'anthropic/claude-sonnet-4',
          messages: [
            { role: 'developer', content: 'Instructions for the model' },
            { role: 'user', content: 'hi' },
          ],
        }
      );

      const first = (parsed.messages as Array<{ content: unknown }>)[0];
      expect(first.content).toEqual([
        {
          type: 'text',
          text: 'Instructions for the model',
          cache_control: { type: 'ephemeral', ttl: '1h' },
        },
      ]);
    });
  });

  describe('200 with an error body and no choices', () => {
    it('synthesizes an error status from body.error.code, round-tripping the body minus flagged_input', async () => {
      const customFetch = createFetch();

      const responseBody = {
        error: {
          code: 403,
          message: 'Moderation flagged the input',
          metadata: {
            reasons: ['harassment'],
            flagged_input: 'SECRET_USER_TEXT',
            provider_name: 'ProviderX',
            model_slug: 'vendor/model-y',
          },
        },
      };

      globalThis.fetch = vi.fn().mockResolvedValueOnce(mockResponse(responseBody, 200));

      const result = await customFetch('https://api.test.com/v1/chat', { method: 'GET' });

      expect(result.status).toBe(403);
      const body = (await result.json()) as {
        error: { message: string; code: number; metadata: Record<string, unknown> };
      };
      // Asserts on the RETURNED response's JSON, which is the object the OpenAI
      // SDK hangs off APIError.error — this is what a consumer actually sees.
      expect(body.error.metadata.flagged_input).toBeUndefined();
      expect(body.error.metadata.provider_name).toBe('ProviderX');
      expect(body.error.metadata.reasons).toEqual(['harassment']);
      expect(body.error.message).toBe('Moderation flagged the input');
      expect(body.error.code).toBe(403);
      expect(mockLogger.warn).toHaveBeenCalledTimes(1);
    });

    it('caps the logged errorMessage at MAX_ERROR_MESSAGE_LENGTH while the forwarded body keeps the full string', async () => {
      const customFetch = createFetch();
      const longMessage = 'x'.repeat(MAX_ERROR_MESSAGE_LENGTH + 250);

      const responseBody = {
        error: {
          code: 403,
          message: longMessage,
        },
      };

      globalThis.fetch = vi.fn().mockResolvedValueOnce(mockResponse(responseBody, 200));

      const result = await customFetch('https://api.test.com/v1/chat', { method: 'GET' });

      // Log copy: capped at MAX_ERROR_MESSAGE_LENGTH.
      const loggedErrorMessage = (mockLogger.warn.mock.calls[0]?.[0] as { errorMessage: string })
        .errorMessage;
      expect(loggedErrorMessage).toHaveLength(MAX_ERROR_MESSAGE_LENGTH);
      expect(loggedErrorMessage).toBe(longMessage.slice(0, MAX_ERROR_MESSAGE_LENGTH));

      // Forwarded body: the full, untruncated string survives to the consumer.
      const body = (await result.json()) as { error: { message: string } };
      expect(body.error.message).toBe(longMessage);
    });

    it('never logs the flagged_input PII excerpt, but does log the safe diagnosis fields', async () => {
      const customFetch = createFetch();

      const responseBody = {
        error: {
          code: 403,
          message: 'Moderation flagged the input',
          metadata: {
            reasons: ['harassment'],
            flagged_input: 'SECRET_USER_TEXT',
            provider_name: 'ProviderX',
            model_slug: 'vendor/model-y',
          },
        },
      };

      globalThis.fetch = vi.fn().mockResolvedValueOnce(mockResponse(responseBody, 200));

      await customFetch('https://api.test.com/v1/chat', { method: 'GET' });

      // Negative half: the user-input excerpt never reaches the log payload.
      expect(JSON.stringify(mockLogger.warn.mock.calls)).not.toContain('SECRET_USER_TEXT');
      // Positive half: the safe diagnosis fields ARE present — a warn that logged
      // nothing at all would trivially pass the negative assertion above alone.
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          providerName: 'ProviderX',
          modelSlug: 'vendor/model-y',
          reasons: ['harassment'],
          errorCode: 403,
        }),
        expect.any(String)
      );
    });

    it.each([
      ['a non-HTTP low code', 0],
      ['a non-HTTP high code', 200],
      ['a non-numeric code', 'x'],
    ])('falls back to 502 for %s', async (_label, code) => {
      const customFetch = createFetch();

      const responseBody = { error: { code, message: 'Something went sideways' } };
      globalThis.fetch = vi.fn().mockResolvedValueOnce(mockResponse(responseBody, 200));

      const result = await customFetch('https://api.test.com/v1/chat', { method: 'GET' });

      expect(result.status).toBe(502);
    });

    it('passes through unchanged when choices is an empty array and there is no error field', async () => {
      const customFetch = createFetch();

      const responseBody = { choices: [] };
      globalThis.fetch = vi.fn().mockResolvedValueOnce(mockResponse(responseBody, 200));

      const result = await customFetch('https://api.test.com/v1/chat', { method: 'GET' });

      expect(result.status).toBe(200);
    });

    it('passes through unchanged when choices is populated even alongside an error field', async () => {
      const customFetch = createFetch();

      const responseBody = {
        choices: [{ message: { content: 'still usable' } }],
        error: { code: 403, message: 'irrelevant — choices already usable' },
      };
      globalThis.fetch = vi.fn().mockResolvedValueOnce(mockResponse(responseBody, 200));

      const result = await customFetch('https://api.test.com/v1/chat', { method: 'GET' });

      expect(result.status).toBe(200);
    });

    it('never parses a non-JSON 200 (text/event-stream) — the branch never runs', async () => {
      const customFetch = createFetch();

      globalThis.fetch = vi
        .fn()
        .mockResolvedValueOnce(mockResponse({ error: { code: 403 } }, 200, 'text/event-stream'));

      const result = await customFetch('https://api.test.com/v1/chat', { method: 'GET' });

      expect(result.status).toBe(200);
      // The only observable of the surface-error branch running is the warn log —
      // a non-JSON content-type must short-circuit before any parse is attempted.
      expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    it('passes through unchanged when the 200 JSON-content-type body is not valid JSON', async () => {
      const customFetch = createFetch();

      globalThis.fetch = vi.fn().mockResolvedValueOnce(
        new Response('this is not json', {
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'application/json' },
        })
      );

      const result = await customFetch('https://api.test.com/v1/chat', { method: 'GET' });

      expect(result.status).toBe(200);
      // Scoped to the surfacing message rather than to `warn` as a whole: warn has
      // two producers (the surfacing branch and the body-inspection diagnostic),
      // and this case pins only the surfacing branch.
      expect(mockLogger.warn).not.toHaveBeenCalledWith(
        expect.anything(),
        'OpenRouter returned 200 with an error body and no choices — synthesizing error status'
      );
      // The positive half, so the case cannot pass vacuously if the surfacing
      // message text drifts: the warn that did fire is the body-inspection line.
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ errName: 'SyntaxError' }),
        'Custom fetch body inspection failed — passing the response through'
      );
    });

    it('strips flagged_input as a no-op when body.error has no metadata object', async () => {
      const customFetch = createFetch();

      const responseBody = { error: { code: 503, message: 'Provider fell over' } };
      globalThis.fetch = vi.fn().mockResolvedValueOnce(mockResponse(responseBody, 200));

      const result = await customFetch('https://api.test.com/v1/chat', { method: 'GET' });

      expect(result.status).toBe(503);
    });

    it('treats choices: null the same as choices: undefined — no generations', async () => {
      const customFetch = createFetch();

      const responseBody = {
        choices: null,
        error: { code: 403, message: 'Moderation flagged the input' },
      };
      globalThis.fetch = vi.fn().mockResolvedValueOnce(mockResponse(responseBody, 200));

      const result = await customFetch('https://api.test.com/v1/chat', { method: 'GET' });

      // @langchain/openai's converter builds generations from `choices ?? []`,
      // so a null choices array is empty there too.
      expect(result.status).toBe(403);
    });

    it('synthesizes the HTTP status with a default message when body.error has a valid 400-599 code and no message', async () => {
      const customFetch = createFetch();

      const responseBody = {
        error: {
          code: 429,
          metadata: { provider_name: 'ProviderX', flagged_input: 'SECRET_USER_TEXT' },
        },
      };
      globalThis.fetch = vi.fn().mockResolvedValueOnce(mockResponse(responseBody, 200));

      const result = await customFetch('https://api.test.com/v1/chat', { method: 'GET' });

      expect(result.status).toBe(429);
      const body = (await result.json()) as {
        error: { code: number; message: string; metadata: Record<string, unknown> };
      };
      expect(body.error.code).toBe(429);
      expect(body.error.message).toBe('OpenRouter error (status 429)');
      expect(body.error.metadata.flagged_input).toBeUndefined();
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 429,
          errorCode: 429,
          errorMessage: 'OpenRouter error (status 429)',
        }),
        'OpenRouter returned 200 with an error body and no choices — synthesizing error status'
      );
    });

    it.each([
      ['an empty error object', {}],
      ['an out-of-range code without message', { code: 200 }],
      ['an array error field', []],
    ])('passes through unchanged for %s', async (_label, errorValue) => {
      const customFetch = createFetch();

      globalThis.fetch = vi.fn().mockResolvedValueOnce(mockResponse({ error: errorValue }, 200));

      const result = await customFetch('https://api.test.com/v1/chat', { method: 'GET' });

      expect(result.status).toBe(200);
      expect(mockLogger.warn).not.toHaveBeenCalledWith(
        expect.anything(),
        'OpenRouter returned 200 with an error body and no choices — synthesizing error status'
      );
    });
  });

  describe('body-arrival timing diagnostic', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    /** A chat-completions-shaped 200 body, the same shape the pass-through cases use. */
    const okBody = {
      choices: [{ message: { content: 'Hello world' } }],
    };

    it('logs how long the body took to arrive and parse after the headers', async () => {
      const customFetch = createFetch();

      const response = mockResponse(okBody, 200);
      // The clone is the only thing parseClonedBody reads, so advancing the
      // fake clock inside its `text()` simulates a body that lags its headers.
      (response as { clone: () => Response }).clone = (): Response =>
        ({
          text: async (): Promise<string> => {
            vi.advanceTimersByTime(1234);
            return JSON.stringify(okBody);
          },
        }) as unknown as Response;

      globalThis.fetch = vi.fn().mockResolvedValueOnce(response);

      const result = await customFetch('https://api.test.com/v1/chat', { method: 'GET' });

      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 200,
          bodyMs: 1234,
          bodyChars: JSON.stringify(okBody).length,
        }),
        'Custom fetch body parsed'
      );
      expect(result).toBe(response);
    });

    it('names an abort mid-body and passes the original response through', async () => {
      const customFetch = createFetch();

      const response = mockResponse(okBody, 200);
      // The prod specimen: headers arrived, then the caller's timeout fired
      // while the body was still streaming.
      (response as { clone: () => Response }).clone = (): Response =>
        ({
          text: (): Promise<string> =>
            Promise.reject(new DOMException('This operation was aborted', 'AbortError')),
        }) as unknown as Response;

      globalThis.fetch = vi.fn().mockResolvedValueOnce(response);

      const result = await customFetch('https://api.test.com/v1/chat', { method: 'GET' });

      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 200,
          errName: 'AbortError',
          bodyMs: expect.any(Number),
        }),
        'Custom fetch body inspection failed — passing the response through'
      );
      // No body text arrived at all, so `bodyChars` is absent rather than 0 —
      // that is the half of the distinction the malformed-JSON case cannot
      // show. `objectContaining` treats an undefined expectation as a wildcard,
      // so the field is read off the recorded call instead.
      const warnCall = mockLogger.warn.mock.calls.find(
        ([, message]) =>
          message === 'Custom fetch body inspection failed — passing the response through'
      );
      const fields = warnCall?.[0] as Record<string, unknown>;
      expect(fields.bodyChars).toBeUndefined();
      // The SDK's own read is what surfaces the abort to the caller; the
      // inspection hands back the untouched original rather than masking it.
      expect(result).toBe(response);
    });

    it('falls back to the typeof when a non-Error value rejects the body read', async () => {
      const customFetch = createFetch();

      const response = mockResponse(okBody, 200);
      // A rejection that is not an Error at all — `err.name` does not exist, so
      // the log has nothing to name the failure with except the value's type.
      (response as { clone: () => Response }).clone = (): Response =>
        ({
          text: (): Promise<string> => Promise.reject('boom'),
        }) as unknown as Response;

      globalThis.fetch = vi.fn().mockResolvedValueOnce(response);

      const result = await customFetch('https://api.test.com/v1/chat', { method: 'GET' });

      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ status: 200, errName: 'string' }),
        'Custom fetch body inspection failed — passing the response through'
      );
      expect(result).toBe(response);
    });

    it('logs the body-parsed line on the 400 recovery path too', async () => {
      const customFetch = createFetch();

      // The 400-recovery fixture shape: a client error whose body still carries
      // usable content. The timing line has to fire on this path as well —
      // the ok path is not the only caller of parseClonedBody.
      const recoveredBody = {
        choices: [{ message: { content: 'recovered' } }],
      };

      globalThis.fetch = vi.fn().mockResolvedValueOnce(mockResponse(recoveredBody, 400));

      const result = await customFetch('https://api.test.com/v1/chat', { method: 'GET' });

      // Pinned to the exact serialized length rather than any-number: the
      // helper measures the text `mockResponse` handed to `new Response`, so a
      // wrong-but-numeric length would otherwise pass.
      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 400,
          bodyChars: JSON.stringify(recoveredBody).length,
        }),
        'Custom fetch body parsed'
      );
      // Same synthesized-200 outcome the dedicated recovery case asserts.
      expect(result.status).toBe(200);
      const body = (await result.json()) as Record<string, unknown>;
      const choices = body.choices as Array<{ message: { content: string } }>;
      expect(choices[0].message.content).toBe('recovered');
    });
  });

  describe('synthesized 403 error-body classification (seam test)', () => {
    it('classifies as CONTENT_POLICY at parseApiError', () => {
      // The `openai` package is not resolvable from services/ai-worker (pnpm strict;
      // node_modules here carries @langchain/openai but not openai directly), so
      // importing it would be an undeclared dependency. This constructs the equivalent
      // error shape the OpenAI SDK's `APIError.generate` produces for a 403 body —
      // probed against the installed SDK version: status/message/error mirror
      // `APIError.generate(403, body, undefined, new Headers())`. The SDK attaches
      // the body's `error` object as an own enumerable property on the constructed
      // error, which is why flagged_input must be stripped upstream in
      // trySurfaceOkErrorBody rather than at any log site.
      const body = {
        error: {
          code: 403,
          message: 'Moderation flagged the input',
          metadata: { reasons: ['harassment'] },
        },
      };
      const constructedApiError = Object.assign(new Error('403 Moderation flagged the input'), {
        status: 403,
        error: body.error,
      });

      const parsed = parseApiError(constructedApiError);

      expect(parsed.category).toBe(ApiErrorCategory.CONTENT_POLICY);
    });
  });

  describe('free-route stream reassembly (through the real createOpenRouterFetch)', () => {
    const CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions';
    const FREE = 'recursive/flint-v1.1:free';
    const PAID = 'anthropic/claude-sonnet-4.5';
    const providerParams: OpenRouterExtraParams = {
      transforms: ['middle-out'],
      provider: { data_collection: 'deny', only: ['Recursive'] } as never,
    };
    const sseLine = (obj: unknown): string => `data: ${JSON.stringify(obj)}\n\n`;
    const contentChunk = (content: string): string =>
      sseLine({
        id: 'gen-1',
        model: FREE,
        provider: 'Recursive',
        choices: [{ index: 0, delta: { content, role: 'assistant' }, finish_reason: null }],
      });
    const sseResponse = (body: string | ReadableStream<Uint8Array>): Response =>
      new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    const postInit = (model: string): RequestInit => ({
      method: 'POST',
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
    });

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('sends a free-model request with the injected params AND stream:true', async () => {
      globalThis.fetch = vi
        .fn()
        .mockResolvedValueOnce(sseResponse(`${contentChunk('ok')}data: [DONE]\n\n`));

      const response = await createOpenRouterFetch(providerParams)(CHAT_URL, postInit(FREE));

      const sent = JSON.parse(
        ((globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as RequestInit)
          .body as string
      );
      expect(sent).toMatchObject({
        model: FREE,
        transforms: ['middle-out'],
        provider: { data_collection: 'deny', only: ['Recursive'] },
        stream: true,
        stream_options: { include_usage: true },
      });
      expect(response.headers.get('content-type')).toBe('application/json');
      const body = JSON.parse(await response.text()) as {
        choices: { message: { content: string } }[];
      };
      expect(body.choices[0]?.message.content).toBe('ok');
    });

    it('sends a paid-model request body byte-identical to the injected body (no stream rewrite)', async () => {
      globalThis.fetch = vi.fn().mockResolvedValueOnce(mockResponse({ choices: [] }, 200));
      const init = postInit(PAID);

      await createOpenRouterFetch(providerParams)(CHAT_URL, init);

      const expected = JSON.stringify({
        model: PAID,
        messages: [{ role: 'user', content: 'hi' }],
        transforms: ['middle-out'],
        provider: { data_collection: 'deny', only: ['Recursive'] },
      });
      const call = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(call?.[0]).toBe(CHAT_URL);
      expect((call?.[1] as RequestInit).body).toBe(expected);
    });

    it('routes the synthesized response through recoverResponse: a mid-stream error event with no choices and no prior output becomes an error STATUS', async () => {
      // documentation-derived error object shape (not probed)
      globalThis.fetch = vi
        .fn()
        .mockResolvedValueOnce(
          sseResponse(
            sseLine({ error: { code: 503, message: 'Provider disconnected', metadata: {} } })
          )
        );

      const response = await createOpenRouterFetch({})(CHAT_URL, postInit(FREE));

      expect(response.status).toBe(503);
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ status: 503, errorMessage: 'Provider disconnected' }),
        'OpenRouter returned 200 with an error body and no choices — synthesizing error status'
      );
    });

    it('still recovers content from an upstream 4xx JSON error on a free model, untouched by the rewrite', async () => {
      globalThis.fetch = vi
        .fn()
        .mockResolvedValueOnce(
          mockResponse({ choices: [{ message: { content: 'recovered text' } }] }, 400)
        );

      const response = await createOpenRouterFetch({})(CHAT_URL, postInit(FREE));

      expect(response.status).toBe(200);
      const body = JSON.parse(await response.text()) as {
        choices: { message: { content: string } }[];
      };
      expect(body.choices[0]?.message.content).toBe('recovered text');
    });

    it('bodyMs measures the WHOLE stream for a reassembled free route (the clone read waits for the stream to end)', async () => {
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
        },
      });
      globalThis.fetch = vi.fn().mockResolvedValueOnce(sseResponse(stream));
      const encoder = new TextEncoder();

      // The custom fetch only resolves once the body inspection's clone read
      // finishes, so the stream is released while the call is still pending.
      const pending = createOpenRouterFetch({})(CHAT_URL, postInit(FREE));
      await vi.advanceTimersByTimeAsync(1500);
      controller.enqueue(encoder.encode(`${contentChunk('late')}data: [DONE]\n\n`));
      controller.close();
      const response = await pending;
      await response.text();

      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.objectContaining({ status: 200, bodyMs: 1500 }),
        'Custom fetch body parsed'
      );
    });
  });
});
