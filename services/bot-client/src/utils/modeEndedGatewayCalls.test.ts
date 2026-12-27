/**
 * Unit tests for timed privacy-mode ended notice acknowledgement gateway calls.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { ModeEndedMarkerRef } from '@tzurot/common-types/types/memory-modes';

const mockServiceClient = {
  ackModeEndedNotices: vi.fn(),
};

vi.mock('./gatewayClients.js', () => ({
  getServiceClient: () => mockServiceClient,
}));

import { reportModeEndedShown } from './modeEndedGatewayCalls.js';
import { makeErr } from '../test/gatewayClientStubs.js';

const MARKERS: ModeEndedMarkerRef[] = [
  {
    target: '550e8400-e29b-41d4-a716-446655440002',
    switchName: 'incognito',
    endsAt: '2026-12-27T12:00:00.000Z',
  },
  {
    target: 'all',
    switchName: 'incognito',
    endsAt: '2026-12-27T12:05:00.000Z',
  },
];

describe('reportModeEndedShown', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns true immediately without calling the gateway for an empty list', async () => {
    await expect(reportModeEndedShown('278863839632818186', [])).resolves.toBe(true);
    expect(mockServiceClient.ackModeEndedNotices).not.toHaveBeenCalled();
  });

  it('forwards exact discordId and markers and retries a transient failure before succeeding', async () => {
    vi.useFakeTimers();
    try {
      mockServiceClient.ackModeEndedNotices
        .mockResolvedValueOnce({ ok: false, kind: 'network', error: 'net', status: 0 })
        .mockResolvedValueOnce({ ok: true, data: { deleted: 2 } });

      const promise = reportModeEndedShown('278863839632818186', MARKERS);
      await vi.runAllTimersAsync();
      await expect(promise).resolves.toBe(true);

      expect(mockServiceClient.ackModeEndedNotices).toHaveBeenCalledTimes(2);
      expect(mockServiceClient.ackModeEndedNotices).toHaveBeenLastCalledWith({
        discordId: '278863839632818186',
        markers: MARKERS,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns false without throwing after retries exhaust', async () => {
    vi.useFakeTimers();
    try {
      mockServiceClient.ackModeEndedNotices.mockResolvedValue({
        ok: false,
        kind: 'network',
        error: 'down',
        status: 0,
      });

      const promise = reportModeEndedShown('278863839632818186', [MARKERS[0]]);
      await vi.runAllTimersAsync();
      await expect(promise).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up immediately on a non-retryable 4xx', async () => {
    mockServiceClient.ackModeEndedNotices.mockResolvedValue(makeErr(400, 'bad request'));

    await expect(reportModeEndedShown('278863839632818186', [MARKERS[0]])).resolves.toBe(false);
    expect(mockServiceClient.ackModeEndedNotices).toHaveBeenCalledTimes(1);
  });

  it('catches a thrown error, returns false, and never rejects', async () => {
    mockServiceClient.ackModeEndedNotices.mockRejectedValue(new Error('unexpected throw'));

    await expect(reportModeEndedShown('278863839632818186', [MARKERS[0]])).resolves.toBe(false);
  });
});
