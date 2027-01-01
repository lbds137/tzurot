import { describe, it, expect, vi } from 'vitest';

import { AI_ENDPOINTS } from '@tzurot/common-types/constants/ai';

import { createZaiClient, mapLoggedThinking } from './client.js';
import type { CallResult, ReplayMessage } from './types.js';

const PLAN_URL = `${AI_ENDPOINTS.ZAI_CODING_BASE_URL}/chat/completions`;

function jsonResponse(ok: boolean, body: unknown, status = ok ? 200 : 429): Response {
  return { ok, status, json: async () => body } as unknown as Response;
}

/** Injected fetch seam: captures the (url, init) pairs and returns `response`. */
function captureFetch(response: Response | Error): {
  fn: typeof fetch;
  calls: { url: string; init: RequestInit }[];
} {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = vi.fn(async (url: string | URL, init: RequestInit) => {
    calls.push({ url: String(url), init });
    if (response instanceof Error) throw response;
    return response;
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const OK_BODY = {
  choices: [
    { message: { content: 'REPLY TEXT', reasoning_content: 'THINKING' }, finish_reason: 'stop' },
  ],
  usage: { prompt_tokens: 11, completion_tokens: 7 },
  model: 'glm-5.3',
};

describe('mapLoggedThinking', () => {
  it('maps a string effort to the object shape', () => {
    expect(mapLoggedThinking('high')).toEqual({ type: 'enabled', effort: 'high' });
  });

  it('maps a low string effort to the object shape', () => {
    expect(mapLoggedThinking('low')).toEqual({ type: 'enabled', effort: 'low' });
  });

  it('passes an object form through as the same reference', () => {
    const value = { type: 'disabled' };
    expect(mapLoggedThinking(value)).toBe(value);
  });

  it('returns non-string non-object values as-is', () => {
    expect(mapLoggedThinking(undefined)).toBeUndefined();
    expect(mapLoggedThinking(5)).toBe(5);
  });
});

describe('createZaiClient — the injected fetch seam', () => {
  const MESSAGES: ReplayMessage[] = [
    { role: 'system', content: 'S' },
    { role: 'user', content: 'U' },
  ];

  it('posts to the plan endpoint with the bearer header and the mapped body', async () => {
    const { fn, calls } = captureFetch(jsonResponse(true, OK_BODY));
    const client = createZaiClient('test-key', fn);
    const result = await client.call(
      {
        model: 'glm-5.3',
        temperature: 0.7,
        topP: 0.95,
        topK: 40,
        maxTokens: 512,
        thinking: 'high',
      },
      MESSAGES
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(PLAN_URL);
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer test-key');
    expect(headers['content-type']).toBe('application/json');
    const body = JSON.parse(String(calls[0]?.init.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      model: 'glm-5.3',
      temperature: 0.7,
      top_p: 0.95,
      top_k: 40,
      max_tokens: 512,
      thinking: { type: 'enabled', effort: 'high' }, // the logged string effort, mapped
    });
    expect(body.messages).toEqual(MESSAGES);
    expect(result).toMatchObject({
      ok: true,
      content: 'REPLY TEXT',
      reasoningChars: 8,
      finish: 'stop',
      usage: { prompt_tokens: 11, completion_tokens: 7 },
      servedModel: 'glm-5.3',
    });
    expect(typeof result.ms).toBe('number');
  });

  it('keeps the reasoning trace string the endpoint returned', async () => {
    const { fn } = captureFetch(jsonResponse(true, OK_BODY));
    const client = createZaiClient('test-key', fn);
    const result = await client.call({ model: 'glm-5.3' }, MESSAGES);
    expect(result.reasoning).toBe(OK_BODY.choices[0]?.message.reasoning_content);
  });

  it('leaves reasoning absent when the endpoint omits reasoning_content', async () => {
    const body = {
      ...OK_BODY,
      choices: [{ message: { content: 'REPLY TEXT' }, finish_reason: 'stop' }],
    };
    const { fn } = captureFetch(jsonResponse(true, body));
    const client = createZaiClient('test-key', fn);
    const result = await client.call({ model: 'glm-5.3' }, MESSAGES);
    expect(result.reasoning).toBeUndefined();
  });

  it('omits unset optional params and passes an object thinking through as-is', async () => {
    const { fn, calls } = captureFetch(jsonResponse(true, OK_BODY));
    const client = createZaiClient('test-key', fn);
    const thinking = { type: 'disabled' };
    await client.call({ model: 'glm-5.3', thinking }, MESSAGES);
    const body = JSON.parse(String(calls[0]?.init.body)) as Record<string, unknown>;
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('top_p');
    expect(body).not.toHaveProperty('top_k');
    expect(body).not.toHaveProperty('max_tokens');
    // The object thinking rides through JSON unchanged (the wire crossing
    // re-parses it — reference identity is pinned at mapLoggedThinking level).
    expect(body.thinking).toEqual(thinking);
  });

  it('a non-ok response returns ok:false with the API error code, status, and elapsed ms', async () => {
    const { fn } = captureFetch(
      jsonResponse(false, { error: { code: 'INSUFFICIENT_QUOTA', message: 'quota' } }, 429)
    );
    const client = createZaiClient('test-key', fn);
    const result = await client.call({ model: 'm' }, MESSAGES);
    expect(result).toMatchObject({
      ok: false,
      status: 429,
      error: 'INSUFFICIENT_QUOTA',
    });
    expect(typeof result.ms).toBe('number');
  });

  it('an unparseable error body falls back to the "http" error code', async () => {
    const { fn } = captureFetch(
      jsonResponse(false, { choices: 'garbage that is still valid json' }, 500)
    );
    const client = createZaiClient('test-key', fn);
    const result = await client.call({ model: 'm' }, MESSAGES);
    expect(result).toMatchObject({ ok: false, status: 500, error: 'http' });
  });

  it('an ok response with empty content is not ok', async () => {
    const { fn } = captureFetch(
      jsonResponse(true, { choices: [{ message: { content: '' }, finish_reason: 'stop' }] })
    );
    const client = createZaiClient('test-key', fn);
    const result = await client.call({ model: 'm' }, MESSAGES);
    expect(result.ok).toBe(false);
    expect(result.content).toBe('');
  });

  it('a non-JSON success body degrades to an empty result, not a crash', async () => {
    const { fn } = captureFetch({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error('Unexpected token in JSON');
      },
    } as unknown as Response);
    const client = createZaiClient('test-key', fn);
    const result: CallResult = await client.call({ model: 'm' }, MESSAGES);
    expect(result).toMatchObject({ ok: false, content: '' });
    expect(typeof result.ms).toBe('number');
  });

  it('an aborted/timed-out call surfaces name: message and the elapsed ms on the same clock', async () => {
    const abort = new Error('This operation was aborted');
    abort.name = 'AbortError';
    const { fn } = captureFetch(abort);
    const client = createZaiClient('test-key', fn);
    const result = await client.call({ model: 'm' }, MESSAGES);
    // The catch path records ms exactly like the success path — a timed-out
    // call's latency is as real as a completed one's.
    expect(result).toEqual({
      ok: false,
      error: 'AbortError: This operation was aborted',
      ms: expect.any(Number),
    });
  });

  it('an Error with an empty message surfaces the bare error name', async () => {
    const { fn } = captureFetch(new TypeError(''));
    const client = createZaiClient('test-key', fn);
    const result = await client.call({ model: 'm' }, MESSAGES);
    expect(result).toEqual({ ok: false, error: 'TypeError', ms: expect.any(Number) });
  });

  it('redacts the apiKey if a thrown error message echoes it', async () => {
    const secret = 'zai-secret-token-98765';
    const { fn } = captureFetch(
      new Error(`request failed with Bearer ${secret} and retry key ${secret}`)
    );
    const client = createZaiClient(secret, fn);
    const result = await client.call({ model: 'm' }, MESSAGES);
    expect(result.ok).toBe(false);
    expect(result.error).not.toContain(secret);
    expect(result.error).toBe(
      'Error: request failed with Bearer [REDACTED] and retry key [REDACTED]'
    );
  });

  it('collapses multiline thrown error messages to one line and caps message length at 200 chars', async () => {
    const longMsg = `first line\n   second\tline  ${'x'.repeat(250)}`;
    const { fn } = captureFetch(new Error(longMsg));
    const client = createZaiClient('test-key', fn);
    const result = await client.call({ model: 'm' }, MESSAGES);
    expect(result.ok).toBe(false);
    expect(result.error).not.toContain('\n');
    expect(result.error?.startsWith('Error: first line second line ')).toBe(true);
    const messagePart = (result.error ?? '').slice('Error: '.length);
    expect(messagePart.length).toBe(200);
  });

  it('a non-Error throw surfaces "unknown"', async () => {
    const fn = vi.fn(async () => {
      throw 'network string failure';
    }) as unknown as typeof fetch;
    const client = createZaiClient('test-key', fn);
    const result = await client.call({ model: 'm' }, MESSAGES);
    expect(result).toEqual({ ok: false, error: 'unknown', ms: expect.any(Number) });
  });
});
