/**
 * Redis consumer lease for ResultsListener.
 *
 * Prevents overlapping bot-client rollout instances from concurrently consuming
 * the shared `bot-client-primary` pending entries list (PEL). Atomic Lua
 * compare-and-expire / compare-and-delete ensures an instance only renews or
 * releases the lease it owns.
 */

import { randomUUID } from 'node:crypto';
import { type Redis as IORedis } from 'ioredis';
import { createLogger } from '@tzurot/common-types/utils/logger';

const logger = createLogger('ResultsListenerLease');

const LEASE_KEY = 'bot-client:results-listener:lease';
const LEASE_TTL_MS = 30_000;
const LEASE_RENEW_INTERVAL_MS = 10_000;

/** Wait interval between lease acquisition retries and error backoff sleeps. */
export const LEASE_RETRY_MS = 1_000;

const RENEW_LEASE_LUA =
  'if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("PEXPIRE", KEYS[1], ARGV[2]) else return 0 end';

const RELEASE_LEASE_LUA =
  'if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) else return 0 end';

export function sleepUnref(ms: number): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

async function tryAcquireResultsLease(redis: IORedis, token: string): Promise<boolean> {
  const reply = await redis.set(LEASE_KEY, token, 'PX', LEASE_TTL_MS, 'NX');
  return reply === 'OK';
}

async function renewResultsLease(redis: IORedis, token: string): Promise<boolean> {
  const reply = await redis.eval(RENEW_LEASE_LUA, 1, LEASE_KEY, token, String(LEASE_TTL_MS));
  return reply === 1;
}

async function releaseResultsLease(redis: IORedis, token: string): Promise<void> {
  try {
    await redis.eval(RELEASE_LEASE_LUA, 1, LEASE_KEY, token);
  } catch (error) {
    logger.warn({ err: error }, 'Failed to release results listener consumer lease on shutdown');
  }
}

/**
 * Coordinates acquisition, periodic atomic renewal, and best-effort release of
 * the single-active-consumer Redis lease.
 */
export class ResultsLeaseCoordinator {
  private readonly token = randomUUID();
  private held = false;
  private lastRenewedAt = 0;
  private renewInFlight = false;
  private renewTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly redis: IORedis,
    private readonly consumerName: string,
    private readonly isActive: () => boolean,
    private readonly onLeaseLost?: () => void
  ) {}

  get isHeld(): boolean {
    return (
      this.held &&
      this.lastRenewedAt > 0 &&
      Date.now() - this.lastRenewedAt < LEASE_TTL_MS - LEASE_RENEW_INTERVAL_MS
    );
  }

  async tryAcquire(): Promise<boolean> {
    const sentAt = Date.now();
    if (await tryAcquireResultsLease(this.redis, this.token)) {
      this.held = true;
      this.lastRenewedAt = sentAt;
      this.startRenewal();
      return true;
    }
    return false;
  }

  async waitStepAndAcquire(): Promise<boolean> {
    await sleepUnref(LEASE_RETRY_MS);
    if (!this.isActive()) {
      return false;
    }

    try {
      const sentAt = Date.now();
      if (await tryAcquireResultsLease(this.redis, this.token)) {
        if (!this.isActive()) {
          await releaseResultsLease(this.redis, this.token);
          return false;
        }
        this.held = true;
        this.lastRenewedAt = sentAt;
        this.startRenewal();
        return true;
      }
    } catch (error) {
      logger.warn({ err: error, consumer: this.consumerName }, 'Error acquiring consumer lease');
    }

    return false;
  }

  async release(): Promise<void> {
    this.stopRenewal();
    this.lastRenewedAt = 0;
    if (this.held) {
      this.held = false;
      await releaseResultsLease(this.redis, this.token);
    }
  }

  private startRenewal(): void {
    this.stopRenewal();
    // Intentional exception to 01-architecture.md § Timer Patterns: this lease
    // heartbeat must run inside the owning process to prove per-instance
    // liveness, which a BullMQ repeatable job on a shared queue does not
    // represent. Unref'd and cleared on release or lease loss (pinned in
    // resultsListenerLease.test.ts).
    this.renewTimer = setInterval(() => {
      void this.handleRenewalTick();
    }, LEASE_RENEW_INTERVAL_MS);
    this.renewTimer.unref();
  }

  private stopRenewal(): void {
    if (this.renewTimer !== null) {
      clearInterval(this.renewTimer);
      this.renewTimer = null;
    }
  }

  private async handleRenewalTick(): Promise<void> {
    if (!this.isActive() || !this.held || this.renewInFlight) {
      return;
    }

    try {
      this.renewInFlight = true;
      const sentAt = Date.now();
      const renewed = await renewResultsLease(this.redis, this.token);
      if (!this.held || !this.isActive()) {
        return;
      }
      if (renewed) {
        this.lastRenewedAt = sentAt;
        return;
      }
      logger.warn(
        { consumer: this.consumerName },
        'Lost consumer lease during renewal; pausing consumption until re-acquired'
      );
      this.held = false;
      this.stopRenewal();
      this.onLeaseLost?.();
    } catch (error) {
      if (!this.isActive() || !this.held) {
        return;
      }
      const elapsedSinceRenewalMs = Date.now() - this.lastRenewedAt;
      if (elapsedSinceRenewalMs >= LEASE_TTL_MS - LEASE_RENEW_INTERVAL_MS) {
        logger.warn(
          { err: error, consumer: this.consumerName, elapsedSinceRenewalMs },
          'Consumer lease renewal failed near TTL expiry; pausing consumption until re-acquired'
        );
        this.held = false;
        this.stopRenewal();
        this.onLeaseLost?.();
        return;
      }
      logger.warn({ err: error, consumer: this.consumerName }, 'Error renewing consumer lease');
    } finally {
      this.renewInFlight = false;
    }
  }
}
