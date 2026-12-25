import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { type Redis as IORedis } from 'ioredis';

const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

vi.mock('@tzurot/common-types/utils/logger', () => ({
  createLogger: () => mockLogger,
}));

import { ResultsLeaseCoordinator } from './resultsListenerLease.js';

interface MockLeaseRedis {
  set: ReturnType<typeof vi.fn>;
  eval: ReturnType<typeof vi.fn>;
}

function createMockRedis(): MockLeaseRedis {
  return {
    set: vi.fn(),
    eval: vi.fn(),
  };
}

describe('ResultsLeaseCoordinator', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('acquires via SET PX 30000 NX, renews via Lua PEXPIRE, and releases via Lua DEL', async () => {
    vi.useFakeTimers();
    const redis = createMockRedis();
    redis.set.mockResolvedValueOnce('OK');
    redis.eval.mockResolvedValue(1);

    const lease = new ResultsLeaseCoordinator(
      redis as unknown as IORedis,
      'bot-client-primary',
      () => true
    );

    const acquired = await lease.tryAcquire();
    expect(acquired).toBe(true);
    expect(lease.isHeld).toBe(true);
    expect(redis.set).toHaveBeenCalledWith(
      'bot-client:results-listener:lease',
      expect.any(String),
      'PX',
      30_000,
      'NX'
    );

    const token = redis.set.mock.calls[0]?.[1] as string;

    await vi.advanceTimersByTimeAsync(10_000);
    expect(redis.eval).toHaveBeenCalledWith(
      expect.stringContaining('PEXPIRE'),
      1,
      'bot-client:results-listener:lease',
      token,
      '30000'
    );
    expect(lease.isHeld).toBe(true);

    await lease.release();
    expect(lease.isHeld).toBe(false);
    expect(redis.eval).toHaveBeenLastCalledWith(
      expect.stringContaining('DEL'),
      1,
      'bot-client:results-listener:lease',
      token
    );
  });

  it('drops ownership and stops renewing when renewal eval returns 0', async () => {
    vi.useFakeTimers();
    const redis = createMockRedis();
    redis.set.mockResolvedValueOnce('OK');
    redis.eval.mockResolvedValueOnce(0);

    const lease = new ResultsLeaseCoordinator(
      redis as unknown as IORedis,
      'bot-client-primary',
      () => true
    );

    await lease.tryAcquire();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(lease.isHeld).toBe(false);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      { consumer: 'bot-client-primary' },
      'Lost consumer lease during renewal; pausing consumption until re-acquired'
    );

    // Renewal interval was cleared so subsequent ticks do not call eval again
    await vi.advanceTimersByTimeAsync(20_000);
    expect(redis.eval).toHaveBeenCalledTimes(1);
  });

  it('logs warning and swallows Redis errors during best-effort shutdown release', async () => {
    vi.useFakeTimers();
    const redis = createMockRedis();
    const releaseError = new Error('Connection is closed');
    redis.set.mockResolvedValueOnce('OK');
    redis.eval.mockRejectedValueOnce(releaseError);

    const lease = new ResultsLeaseCoordinator(
      redis as unknown as IORedis,
      'bot-client-primary',
      () => true
    );

    await lease.tryAcquire();
    await expect(lease.release()).resolves.toBeUndefined();

    expect(lease.isHeld).toBe(false);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      { err: releaseError },
      'Failed to release results listener consumer lease on shutdown'
    );
  });

  it('releases lease if stopped while waitStepAndAcquire was in flight', async () => {
    vi.useFakeTimers();
    const redis = createMockRedis();
    let active = true;
    redis.set.mockImplementationOnce(async () => {
      active = false;
      return 'OK';
    });
    redis.eval.mockResolvedValueOnce(1);

    const lease = new ResultsLeaseCoordinator(
      redis as unknown as IORedis,
      'bot-client-primary',
      () => active
    );

    const promise = lease.waitStepAndAcquire();
    await vi.advanceTimersByTimeAsync(1_000);
    const acquired = await promise;

    expect(acquired).toBe(false);
    expect(lease.isHeld).toBe(false);
    expect(redis.eval).toHaveBeenCalledWith(
      expect.stringContaining('DEL'),
      1,
      'bot-client:results-listener:lease',
      expect.any(String)
    );
  });

  it('drops lease ownership when repeated renewal errors reach 20s since last renewal', async () => {
    vi.useFakeTimers();
    const redis = createMockRedis();
    const transientError = new Error('Redis timeout');

    redis.set.mockResolvedValueOnce('OK');
    // +10s: fail (elapsed 10s -> keep), +20s: succeed (resets lastRenewedAt),
    // +30s: fail (elapsed 10s -> keep), +40s: fail (elapsed 20s -> drop)
    redis.eval
      .mockRejectedValueOnce(transientError)
      .mockResolvedValueOnce(1)
      .mockRejectedValueOnce(transientError)
      .mockRejectedValueOnce(transientError);

    const lease = new ResultsLeaseCoordinator(
      redis as unknown as IORedis,
      'bot-client-primary',
      () => true
    );

    await lease.tryAcquire();
    expect(lease.isHeld).toBe(true);

    // First error at +10s (< 20s since acquire): keep lease
    await vi.advanceTimersByTimeAsync(10_000);
    expect(lease.isHeld).toBe(true);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      { err: transientError, consumer: 'bot-client-primary' },
      'Error renewing consumer lease'
    );

    // Successful renewal at +20s refreshes lastRenewedAt
    await vi.advanceTimersByTimeAsync(10_000);
    expect(lease.isHeld).toBe(true);

    // Error at +30s (10s since last successful renewal): still held
    await vi.advanceTimersByTimeAsync(10_000);
    expect(lease.isHeld).toBe(true);

    // Second consecutive error at +40s (20s since last successful renewal): drop lease
    await vi.advanceTimersByTimeAsync(10_000);
    expect(lease.isHeld).toBe(false);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      {
        err: transientError,
        consumer: 'bot-client-primary',
        elapsedSinceRenewalMs: 20_000,
      },
      'Consumer lease renewal failed near TTL expiry; pausing consumption until re-acquired'
    );

    // Renewal interval was cleared so subsequent ticks do not call eval again
    await vi.advanceTimersByTimeAsync(20_000);
    expect(redis.eval).toHaveBeenCalledTimes(4);
  });

  it('expires isHeld locally at 20s and skips overlapping renewal ticks while a renewal is in flight', async () => {
    vi.useFakeTimers();
    const redis = createMockRedis();
    let resolveRenewal!: (value: number) => void;
    const hungRenewal = new Promise<number>(resolve => {
      resolveRenewal = resolve;
    });

    redis.set.mockResolvedValueOnce('OK');
    redis.eval.mockReturnValueOnce(hungRenewal).mockResolvedValue(1);

    const lease = new ResultsLeaseCoordinator(
      redis as unknown as IORedis,
      'bot-client-primary',
      () => true
    );

    await lease.tryAcquire();
    expect(lease.isHeld).toBe(true);

    // +10s: first renewal starts and hangs; still within local validity window
    await vi.advanceTimersByTimeAsync(10_000);
    expect(redis.eval).toHaveBeenCalledTimes(1);
    expect(lease.isHeld).toBe(true);

    // +20s: elapsed reaches LEASE_TTL_MS - LEASE_RENEW_INTERVAL_MS -> isHeld flips false locally;
    // overlapping tick does not call eval while first renewal is still in flight
    await vi.advanceTimersByTimeAsync(10_000);
    expect(redis.eval).toHaveBeenCalledTimes(1);
    expect(lease.isHeld).toBe(false);

    // +30s: still no overlapping renewal call while first eval remains unresolved
    await vi.advanceTimersByTimeAsync(10_000);
    expect(redis.eval).toHaveBeenCalledTimes(1);
    expect(lease.isHeld).toBe(false);

    // Resolving stale renewal after release must not resurrect isHeld
    await lease.release();
    resolveRenewal(1);
    await Promise.resolve();
    expect(lease.isHeld).toBe(false);
  });

  it('anchors lastRenewedAt to renewal send time rather than slow reply arrival time', async () => {
    vi.useFakeTimers();
    const redis = createMockRedis();
    let resolveSlowRenewal!: (value: number) => void;
    const slowRenewal = new Promise<number>(resolve => {
      resolveSlowRenewal = resolve;
    });
    const hungNextRenewal = new Promise<number>(() => undefined);

    redis.set.mockResolvedValueOnce('OK');
    redis.eval.mockReturnValueOnce(slowRenewal).mockReturnValueOnce(hungNextRenewal);

    const lease = new ResultsLeaseCoordinator(
      redis as unknown as IORedis,
      'bot-client-primary',
      () => true
    );

    await lease.tryAcquire();

    // +10s: renewal starts (sentAt = 10_000) and stays in flight
    await vi.advanceTimersByTimeAsync(10_000);
    expect(redis.eval).toHaveBeenCalledTimes(1);

    // +22s (12s later): slow renewal resolves with 1; lastRenewedAt anchors at 10_000
    await vi.advanceTimersByTimeAsync(12_000);
    resolveSlowRenewal(1);
    await Promise.resolve();
    await Promise.resolve();
    expect(lease.isHeld).toBe(true);

    // +29.999s (19.999s after sentAt = 10s): still held
    await vi.advanceTimersByTimeAsync(7_999);
    expect(lease.isHeld).toBe(true);

    // +30s (20s after sentAt = 10s): expires locally even though reply arrived only 8s ago
    await vi.advanceTimersByTimeAsync(1);
    expect(lease.isHeld).toBe(false);

    await lease.release();
  });

  it('invokes onLeaseLost when renewal returns 0 and when renewal fails near TTL expiry', async () => {
    vi.useFakeTimers();

    // Branch 1: renewal returns 0
    const redisLost = createMockRedis();
    redisLost.set.mockResolvedValueOnce('OK');
    redisLost.eval.mockResolvedValueOnce(0);
    const onLeaseLostZero = vi.fn();

    const leaseZero = new ResultsLeaseCoordinator(
      redisLost as unknown as IORedis,
      'bot-client-primary',
      () => true,
      onLeaseLostZero
    );

    await leaseZero.tryAcquire();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(leaseZero.isHeld).toBe(false);
    expect(onLeaseLostZero).toHaveBeenCalledTimes(1);

    // Branch 2: repeated renewal errors reach near-TTL expiry
    const redisErr = createMockRedis();
    redisErr.set.mockResolvedValueOnce('OK');
    redisErr.eval.mockRejectedValue(new Error('Redis timeout'));
    const onLeaseLostError = vi.fn();

    const leaseErr = new ResultsLeaseCoordinator(
      redisErr as unknown as IORedis,
      'bot-client-primary',
      () => true,
      onLeaseLostError
    );

    await leaseErr.tryAcquire();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onLeaseLostError).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(10_000);
    expect(leaseErr.isHeld).toBe(false);
    expect(onLeaseLostError).toHaveBeenCalledTimes(1);
  });
});
