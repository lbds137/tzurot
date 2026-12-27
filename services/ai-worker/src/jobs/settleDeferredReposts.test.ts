import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ZodError } from 'zod';

const configMock = vi.hoisted(() => ({
  value: {
    GATEWAY_URL: 'http://gateway:3001' as string | undefined,
    INTERNAL_SERVICE_SECRET: 'service-secret' as string | undefined,
  },
}));
vi.mock('@tzurot/common-types/config/config', () => ({
  getConfig: () => configMock.value,
}));

import { triggerSettleDeferredReposts } from './settleDeferredReposts.js';

const SUMMARY = {
  scanned: 2,
  kept: 1,
  forgotten: 1,
  stillDeferred: 0,
  cleared: 0,
};

describe('triggerSettleDeferredReposts', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    configMock.value = {
      GATEWAY_URL: 'http://gateway:3001',
      INTERNAL_SERVICE_SECRET: 'service-secret',
    };
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('fails fast when GATEWAY_URL is missing (no fetch attempted)', async () => {
    configMock.value = { GATEWAY_URL: undefined, INTERNAL_SERVICE_SECRET: 'service-secret' };
    await expect(triggerSettleDeferredReposts()).rejects.toThrow('GATEWAY_URL not configured');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails fast when the service secret is missing', async () => {
    configMock.value = { GATEWAY_URL: 'http://gateway:3001', INTERNAL_SERVICE_SECRET: undefined };
    await expect(triggerSettleDeferredReposts()).rejects.toThrow('INTERNAL_SERVICE_SECRET');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('POSTs the internal route with service auth and returns the summary', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: () => Promise.resolve(SUMMARY) });

    const result = await triggerSettleDeferredReposts();

    expect(result).toEqual(SUMMARY);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://gateway:3001/api/internal/conversation/settle-deferred-reposts');
    expect(init.method).toBe('POST');
    expect(init.headers['X-Service-Auth']).toBe('service-secret');
    expect(init.body).toBe('{}');
  });

  it('surfaces a non-2xx response as an error (job fails visibly)', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 503, json: () => Promise.resolve({}) });
    await expect(triggerSettleDeferredReposts()).rejects.toThrow('HTTP 503');
  });

  it('throws a ZodError when the gateway returns an invalid summary payload', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ scanned: 'not-a-number' }),
    });
    await expect(triggerSettleDeferredReposts()).rejects.toBeInstanceOf(ZodError);
  });
});
