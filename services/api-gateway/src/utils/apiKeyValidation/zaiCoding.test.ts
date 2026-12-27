import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { validateZaiCodingKey } from './zaiCoding.js';

const mockFetch = vi.fn();
global.fetch = mockFetch;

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

describe('validateZaiCodingKey', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns valid=true for 200 response', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: 'h' } }] }),
    });

    const result = await validateZaiCodingKey('zai-valid-key');
    expect(result.valid).toBe(true);
    expect(result.errorCode).toBeUndefined();
  });

  it('returns INVALID_KEY for 401', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 401 });
    const result = await validateZaiCodingKey('zai-bad-key');
    expect(result.valid).toBe(false);
    expect(result.errorCode).toBe('INVALID_KEY');
  });

  it('returns INVALID_KEY for 403', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 403 });
    const result = await validateZaiCodingKey('zai-forbidden');
    expect(result.valid).toBe(false);
    expect(result.errorCode).toBe('INVALID_KEY');
  });

  it.each([
    ['1302', { error: { code: '1302', message: 'High concurrency' } }],
    ['1305', { error: { code: 1305, message: 'Server busy' } }],
    ['1313', { code: '1313', message: 'Rate pressure' }],
  ])('returns UNKNOWN (HTTP 429) for busy 429 code %s', async (_code, body) => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 429,
      text: async () => JSON.stringify(body),
    });
    const result = await validateZaiCodingKey('zai-busy');
    expect(result).toEqual({
      valid: false,
      errorCode: 'UNKNOWN',
      error: 'HTTP 429',
    });
  });

  it.each([
    ['1308', { error: { code: '1308', message: '5h window exhausted' } }],
    ['1316', { code: 1316, message: 'Weekly window exhausted' }],
  ])('returns QUOTA_EXCEEDED for window-exhausted 429 code %s', async (_code, body) => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 429,
      text: async () => JSON.stringify(body),
    });
    const result = await validateZaiCodingKey('zai-quota-out');
    expect(result).toEqual({
      valid: false,
      errorCode: 'QUOTA_EXCEEDED',
      error: 'z.ai coding-plan quota exhausted for the current period',
    });
  });

  it.each([
    ['1113', { error: { code: '1113', message: 'Arrears' } }],
    ['1309', { code: 1309, message: 'Account disabled' }],
  ])('returns ACCOUNT_PROBLEM for structured 429 account code %s', async (_code, body) => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 429,
      text: async () => JSON.stringify(body),
    });
    const result = await validateZaiCodingKey('zai-account-issue');
    expect(result).toEqual({
      valid: false,
      errorCode: 'ACCOUNT_PROBLEM',
      error: 'z.ai reports an account billing or status issue — check your z.ai account',
    });
  });

  it('returns UNKNOWN (HTTP 429) for content-refused 429 code 1301', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 429,
      text: async () => JSON.stringify({ error: { code: '1301', message: 'Refused' } }),
    });
    const result = await validateZaiCodingKey('zai-refused');
    expect(result).toEqual({
      valid: false,
      errorCode: 'UNKNOWN',
      error: 'HTTP 429',
    });
  });

  it.each([
    ['empty body', ''],
    ['non-JSON unrecognized body', 'Too Many Requests'],
    ['non-JSON text mentioning code 1113', 'upstream error {"code":"1113"}'],
  ])('returns UNKNOWN (HTTP 429) for 429 with %s', async (_label, rawBody) => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 429,
      text: async () => rawBody,
    });
    const result = await validateZaiCodingKey('zai-opaque-429');
    expect(result).toEqual({
      valid: false,
      errorCode: 'UNKNOWN',
      error: 'HTTP 429',
    });
  });

  it('returns TIMEOUT when reading a 429 body aborts', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 429,
      text: async () => {
        const error = new Error('Aborted');
        error.name = 'AbortError';
        throw error;
      },
    });
    const result = await validateZaiCodingKey('zai-slow-429');
    expect(result.valid).toBe(false);
    expect(result.errorCode).toBe('TIMEOUT');
  });

  it('returns UNKNOWN (HTTP 429) when reading a 429 body fails with a non-abort error', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 429,
      text: async () => {
        throw new Error('stream reset');
      },
    });
    const result = await validateZaiCodingKey('zai-broken-body');
    expect(result).toEqual({
      valid: false,
      errorCode: 'UNKNOWN',
      error: 'HTTP 429',
    });
  });

  it('returns UNKNOWN for other non-2xx responses', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 500 });
    const result = await validateZaiCodingKey('zai-server-err');
    expect(result.valid).toBe(false);
    expect(result.errorCode).toBe('UNKNOWN');
    expect(result.error).toContain('500');
  });

  it('returns TIMEOUT for aborted request', async () => {
    mockFetch.mockImplementation(() => {
      const error = new Error('Aborted');
      error.name = 'AbortError';
      return Promise.reject(error);
    });

    const result = await validateZaiCodingKey('zai-slow');
    expect(result.valid).toBe(false);
    expect(result.errorCode).toBe('TIMEOUT');
  });

  it('POSTs to the coding endpoint (not pay-as-you-go)', async () => {
    // Critical: this is the architectural distinction between pay-as-you-go
    // (`/api/paas/v4`) and the coding-plan subscription endpoint
    // (`/api/coding/paas/v4`). Validating the wrong endpoint would silently
    // bill against the wrong tier.
    mockFetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });

    await validateZaiCodingKey('zai-key');

    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.z.ai/api/coding/paas/v4/chat/completions',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Authorization: 'Bearer zai-key',
        }),
      })
    );
  });

  it('requests only 1 token to minimize quota cost', async () => {
    mockFetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });

    await validateZaiCodingKey('zai-key');

    const fetchCall = mockFetch.mock.calls[0];
    const body = JSON.parse(fetchCall[1].body as string) as { max_tokens: number };
    expect(body.max_tokens).toBe(1);
  });
});
