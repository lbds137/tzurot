/**
 * Unit tests for preset-change notice acknowledgement gateway calls.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

const mockServiceClient = {
  ackPresetChangeNotices: vi.fn(),
};

vi.mock('./gatewayClients.js', () => ({
  getServiceClient: () => mockServiceClient,
}));

import { reportPresetNoticesShown } from './presetNoticeGatewayCalls.js';
import { makeErr } from '../test/gatewayClientStubs.js';

const ID_1 = '11111111-1111-4111-8111-111111111111';
const ID_2 = '22222222-2222-4222-8222-222222222222';

describe('reportPresetNoticesShown', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns true immediately without calling the gateway for an empty list', async () => {
    await expect(reportPresetNoticesShown([])).resolves.toBe(true);
    expect(mockServiceClient.ackPresetChangeNotices).not.toHaveBeenCalled();
  });

  it('forwards exact ids and retries a transient failure before succeeding', async () => {
    vi.useFakeTimers();
    try {
      mockServiceClient.ackPresetChangeNotices
        .mockResolvedValueOnce({ ok: false, kind: 'network', error: 'net', status: 0 })
        .mockResolvedValueOnce({ ok: true, data: { deleted: 2 } });

      const promise = reportPresetNoticesShown([ID_1, ID_2]);
      await vi.runAllTimersAsync();
      await expect(promise).resolves.toBe(true);

      expect(mockServiceClient.ackPresetChangeNotices).toHaveBeenCalledTimes(2);
      expect(mockServiceClient.ackPresetChangeNotices).toHaveBeenLastCalledWith({
        ids: [ID_1, ID_2],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns false without throwing after retries exhaust', async () => {
    vi.useFakeTimers();
    try {
      mockServiceClient.ackPresetChangeNotices.mockResolvedValue({
        ok: false,
        kind: 'network',
        error: 'down',
        status: 0,
      });

      const promise = reportPresetNoticesShown([ID_1]);
      await vi.runAllTimersAsync();
      await expect(promise).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up immediately on a non-retryable 4xx', async () => {
    mockServiceClient.ackPresetChangeNotices.mockResolvedValue(makeErr(400, 'bad request'));

    await expect(reportPresetNoticesShown([ID_1])).resolves.toBe(false);
    expect(mockServiceClient.ackPresetChangeNotices).toHaveBeenCalledTimes(1);
  });

  it('catches a thrown error, returns false, and never rejects', async () => {
    mockServiceClient.ackPresetChangeNotices.mockRejectedValue(new Error('unexpected throw'));

    await expect(reportPresetNoticesShown([ID_1])).resolves.toBe(false);
  });
});
