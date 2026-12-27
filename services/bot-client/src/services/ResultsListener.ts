/**
 * Results Listener - Redis Stream Consumer
 *
 * Subscribes to the job-results Redis Stream and delivers completed
 * AI job results to Discord channels.
 *
 * Uses consumer groups for reliability and scalability.
 * Uses ioredis (unified Redis client for all services - BullMQ requires it anyway)
 */

import { Redis as IORedis } from 'ioredis';
import { getConfig } from '@tzurot/common-types/config/config';
import { type LLMGenerationResult } from '@tzurot/common-types/types/schemas/generation';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { parseRedisUrl, createBullMQRedisConfig } from '@tzurot/common-types/utils/redis';
import {
  DEFAULT_CHANNEL_KEY,
  parseDeliveryEntry,
  resolveStreamDeliveryAttempts,
  ResultsDeliveryDispatcher,
} from './resultsDeliveryDispatcher.js';
import { LEASE_RETRY_MS, ResultsLeaseCoordinator, sleepUnref } from './resultsListenerLease.js';
import { extractStreamEntries, type StreamEntry } from './resultsStreamParsing.js';

const logger = createLogger('ResultsListener');
const config = getConfig();

const STREAM_NAME = 'job-results';
const CONSUMER_GROUP = 'bot-client-results';
const CONSUMER_NAME = 'bot-client-primary';
const BLOCK_MS = 5000; // Block for 5s waiting for new messages
const READ_COUNT = 10; // Read up to 10 new messages at a time
const PENDING_READ_COUNT = 100; // Drain pending backlog in larger batches
// Delivery retry cap before dropping and ACKing a failing entry (there is no
// separate DLQ stream). The production `onResult` callback in `index.ts`
// catches and logs delivery errors internally, so retries trigger only when a
// caller lets an error propagate.
const MAX_DELIVERY_ATTEMPTS = 5;
const STOP_DRAIN_TIMEOUT_MS = 6_000;
// On the initial cutover from per-PID consumer names (`bot-<pid>`), entries
// read within the prior process's final 60s remain below this idle threshold
// until a subsequent restart; once all instances use the fixed consumer name,
// pending entries belong to `bot-client-primary` directly.
const AUTOCLAIM_MIN_IDLE_MS = 60_000;
const AUTOCLAIM_COUNT = 100;
const MAX_AUTOCLAIM_BATCHES = 100;

export interface ResultsListenerStartOptions {
  resolveChannelKey?: (jobId: string) => string | undefined;
  maxConcurrency?: number;
}

export class ResultsListener {
  private redis: IORedis;
  private leaseRedis: IORedis;
  private isListening = false;
  private onResult?: (jobId: string, result: LLMGenerationResult) => Promise<void>;
  private resolveChannelKey?: (jobId: string) => string | undefined;
  private dispatcher?: ResultsDeliveryDispatcher;
  private readonly lease: ResultsLeaseCoordinator;
  private readonly failedAttempts = new Map<string, number>();

  constructor() {
    // Create dedicated Redis connection for consuming stream
    // (best practice: separate connection for blocking reads)
    if (config.REDIS_URL === undefined || config.REDIS_URL.length === 0) {
      throw new Error('REDIS_URL environment variable is required');
    }

    const parsedUrl = parseRedisUrl(config.REDIS_URL);

    const ioredisConfig = createBullMQRedisConfig({
      host: parsedUrl.host,
      port: parsedUrl.port,
      password: parsedUrl.password,
      username: parsedUrl.username,
      db: parsedUrl.db,
      // family: default (6) comes from the shared resolver — Railway's IPv6
      // private network; REDIS_IP_FAMILY overrides for IPv4-only dev hosts.
    });

    const redisOptions = {
      host: ioredisConfig.host,
      port: ioredisConfig.port,
      password: ioredisConfig.password,
      username: ioredisConfig.username,
      db: ioredisConfig.db,
      family: ioredisConfig.family,
      protocol: ioredisConfig.protocol,
      connectTimeout: ioredisConfig.connectTimeout,
      commandTimeout: ioredisConfig.commandTimeout,
      keepAlive: ioredisConfig.keepAlive,
      lazyConnect: true, // Connect manually in start()
      enableReadyCheck: ioredisConfig.enableReadyCheck,
    };

    this.redis = new IORedis(redisOptions);
    this.leaseRedis = new IORedis(redisOptions);

    this.redis.on('error', (error: Error) => {
      logger.error({ err: error }, 'Redis client error');
    });
    this.leaseRedis.on('error', (error: Error) => {
      logger.error({ err: error }, 'Redis lease client error');
    });

    this.lease = new ResultsLeaseCoordinator(
      this.leaseRedis,
      CONSUMER_NAME,
      () => this.isListening,
      () => {
        this.dispatcher?.wakeWaiters();
      }
    );
  }

  /**
   * Start listening for job results
   * @param onResult Callback to handle completed results
   * @param options Optional channel key resolver and concurrency cap
   */
  async start(
    onResult: (jobId: string, result: LLMGenerationResult) => Promise<void>,
    options?: ResultsListenerStartOptions
  ): Promise<void> {
    this.onResult = onResult;
    this.resolveChannelKey = options?.resolveChannelKey;
    this.dispatcher = new ResultsDeliveryDispatcher({
      maxConcurrency: options?.maxConcurrency,
      canDispatch: () => this.isListening && this.lease.isHeld,
    });

    try {
      // Connect to Redis (manual since lazyConnect is true)
      await Promise.all([this.redis.connect(), this.leaseRedis.connect()]);
      logger.info('Connected to Redis (ioredis)');

      // Create consumer group (idempotent - won't error if exists)
      try {
        // ioredis xgroup: xgroup('CREATE', stream, group, id, 'MKSTREAM')
        await this.redis.xgroup('CREATE', STREAM_NAME, CONSUMER_GROUP, '0', 'MKSTREAM');
        logger.info({ stream: STREAM_NAME, group: CONSUMER_GROUP }, 'Created consumer group');
      } catch (error: unknown) {
        // BUSYGROUP error means group already exists - this is fine
        const errorMessage = error instanceof Error ? error.message : String(error);
        if (errorMessage.includes('BUSYGROUP')) {
          logger.info({ group: CONSUMER_GROUP }, 'Consumer group already exists');
        } else {
          throw error;
        }
      }

      this.isListening = true;
      await this.startConsumption();

      logger.info(
        { consumer: CONSUMER_NAME, group: CONSUMER_GROUP },
        'Started listening for job results'
      );
    } catch (error) {
      logger.error({ err: error }, 'Failed to start listening');
      throw error;
    }
  }

  private async startConsumption(): Promise<void> {
    let acquired: boolean;
    try {
      acquired = await this.lease.tryAcquire();
    } catch (error) {
      logger.warn(
        { err: error, consumer: CONSUMER_NAME },
        'Boot-time consumer lease acquisition failed; waiting before consuming'
      );
      if (this.isListening) {
        void this.waitForLeaseAndConsume();
      }
      return;
    }

    if (!this.isListening) {
      return;
    }

    if (acquired) {
      await this.claimIdlePendingEntries();
      if (this.isListening) {
        void this.consumeLoop();
      }
      return;
    }

    logger.info(
      { consumer: CONSUMER_NAME },
      'Consumer lease held by another instance; waiting before consuming'
    );
    void this.waitForLeaseAndConsume();
  }

  hasInFlightJob(jobId: string): boolean {
    return this.dispatcher?.hasJob(jobId) === true;
  }

  /**
   * Stop listening and disconnect
   */
  async stop(): Promise<void> {
    this.isListening = false;
    this.dispatcher?.wakeWaiters();
    if (this.dispatcher !== undefined) {
      const drained = await this.dispatcher.drain(STOP_DRAIN_TIMEOUT_MS);
      if (!drained) {
        logger.warn(
          { timeoutMs: STOP_DRAIN_TIMEOUT_MS },
          'Timed out waiting for in-flight result delivery during shutdown; releasing lease'
        );
      }
    }
    await this.lease.release();
    this.failedAttempts.clear();
    this.redis.disconnect();
    await this.leaseRedis.quit();
    logger.info('Stopped listening');
  }

  private async waitForLeaseAndConsume(): Promise<void> {
    while (this.isListening && !this.lease.isHeld) {
      if (await this.lease.waitStepAndAcquire()) {
        await this.claimIdlePendingEntries();
      }
    }

    if (this.isListening && this.lease.isHeld) {
      await this.consumeLoop();
    }
  }

  /**
   * Best-effort claim of idle pending entries from prior consumers on startup so
   * they enter this fixed consumer's pending entries list for redelivery.
   */
  private async claimIdlePendingEntries(): Promise<void> {
    let cursor = '0-0';
    let claimedTotal = 0;

    try {
      for (let batch = 0; batch < MAX_AUTOCLAIM_BATCHES; batch++) {
        const reply = await this.redis.xautoclaim(
          STREAM_NAME,
          CONSUMER_GROUP,
          CONSUMER_NAME,
          AUTOCLAIM_MIN_IDLE_MS,
          cursor,
          'COUNT',
          AUTOCLAIM_COUNT,
          'JUSTID'
        );

        const nextCursor = typeof reply[0] === 'string' ? reply[0] : '0-0';
        const claimedIds: unknown[] = Array.isArray(reply[1]) ? reply[1] : [];
        claimedTotal += claimedIds.length;
        cursor = nextCursor;

        if (cursor === '0-0') {
          break;
        }
      }
    } catch (error) {
      if (!this.isListening) {
        return;
      }
      logger.warn(
        { err: error, consumer: CONSUMER_NAME, group: CONSUMER_GROUP },
        'XAUTOCLAIM failed; continuing with consume loop'
      );
      return;
    }

    if (cursor !== '0-0') {
      logger.warn(
        {
          consumer: CONSUMER_NAME,
          group: CONSUMER_GROUP,
          batches: MAX_AUTOCLAIM_BATCHES,
          claimedCount: claimedTotal,
        },
        'Reached max XAUTOCLAIM batch limit on startup; remaining idle entries left unclaimed'
      );
    }

    if (claimedTotal > 0) {
      logger.info(
        { consumer: CONSUMER_NAME, group: CONSUMER_GROUP, claimedCount: claimedTotal },
        'Claimed idle pending job results on startup'
      );
    }
  }

  /**
   * Main consumption loop - runs continuously
   */
  private async consumeLoop(): Promise<void> {
    let pendingCursor = '0';

    while (this.isListening) {
      if (!this.lease.isHeld) {
        if (await this.lease.waitStepAndAcquire()) {
          await this.claimIdlePendingEntries();
          pendingCursor = '0';
        }
        continue;
      }

      try {
        pendingCursor = await this.consumeBatch(pendingCursor);
      } catch (error) {
        if (!this.isListening) {
          break;
        }
        logger.error({ err: error }, 'Error in consume loop');
        // Sleep briefly before retrying to avoid tight error loop
        await sleepUnref(LEASE_RETRY_MS);
      }
    }
  }

  private readStreamGroup(cursor: string, count: number, blockMs?: number): Promise<unknown> {
    if (blockMs !== undefined) {
      return this.redis.xreadgroup(
        'GROUP',
        CONSUMER_GROUP,
        CONSUMER_NAME,
        'COUNT',
        count,
        'BLOCK',
        blockMs,
        'STREAMS',
        STREAM_NAME,
        cursor
      );
    }
    return this.redis.xreadgroup(
      'GROUP',
      CONSUMER_GROUP,
      CONSUMER_NAME,
      'COUNT',
      count,
      'STREAMS',
      STREAM_NAME,
      cursor
    );
  }

  private async consumeBatch(pendingCursor: string): Promise<string> {
    await this.dispatcher?.waitForCapacity();
    if (!this.isListening || !this.lease.isHeld) {
      return '0';
    }

    // Read pending messages first (messages that were read but not ACKed)
    const pendingMessages = await this.readStreamGroup(pendingCursor, PENDING_READ_COUNT);

    if (!this.isListening || !this.lease.isHeld) {
      return '0';
    }

    const pendingEntries = extractStreamEntries(pendingMessages);
    let nextPendingCursor = '0';

    if (pendingEntries.length > 0) {
      await this.dispatchEntries(pendingEntries);
      if (!this.isListening || !this.lease.isHeld) {
        return '0';
      }
      nextPendingCursor = pendingEntries[pendingEntries.length - 1][0];
    }

    await this.dispatcher?.waitForCapacity();
    if (!this.isListening || !this.lease.isHeld) {
      return '0';
    }

    // Read new messages; skip BLOCK while draining a pending backlog so large
    // cutover queues drain rapidly without 5s pauses between batches.
    const newMessages = await this.readStreamGroup(
      '>',
      READ_COUNT,
      nextPendingCursor !== '0' ? undefined : BLOCK_MS
    );

    const newEntries = extractStreamEntries(newMessages);
    if (newEntries.length > 0 && this.isListening && this.lease.isHeld) {
      await this.dispatchEntries(newEntries);
    }

    return this.isListening && this.lease.isHeld ? nextPendingCursor : '0';
  }

  private async dispatchEntries(entries: StreamEntry[]): Promise<void> {
    for (const [messageId, fields] of entries) {
      if (!this.isListening || !this.lease.isHeld) {
        break;
      }
      if (this.dispatcher?.isInFlight(messageId) === true) {
        continue;
      }
      const parsed = parseDeliveryEntry(fields);
      if (parsed.kind !== 'valid') {
        if (parsed.kind === 'trimmed') {
          logger.warn({ messageId }, 'Acknowledging trimmed/null Redis Stream entry');
        } else if (parsed.kind === 'missing-job-id') {
          logger.error(
            { messageId, jobId: parsed.jobId },
            'Acknowledging job result entry with missing jobId'
          );
        } else {
          logger.error(
            { err: parsed.error, messageId, jobId: parsed.jobId },
            'Acknowledging unparseable job result entry'
          );
        }
        await this.redis.xack(STREAM_NAME, CONSUMER_GROUP, messageId);
        this.failedAttempts.delete(messageId);
        continue;
      }

      const channelKey = this.resolveChannelKey?.(parsed.jobId) ?? DEFAULT_CHANNEL_KEY;
      this.dispatcher?.enqueue({
        messageId,
        jobId: parsed.jobId,
        channelKey,
        run: () => this.deliverAndAck(messageId, parsed.jobId, parsed.result),
      });
    }
  }

  private async deliverAndAck(
    messageId: string,
    jobId: string,
    parsedResult: LLMGenerationResult
  ): Promise<void> {
    logger.info({ jobId, messageId }, 'Received job result');

    try {
      if (this.onResult !== undefined) {
        await this.onResult(jobId, parsedResult);
      }
    } catch (error) {
      await this.handleDeliveryFailure(messageId, jobId, error);
      return;
    }

    if (await this.ackSafely(messageId)) {
      logger.debug({ messageId }, 'Acknowledged message');
    }
  }

  private async ackSafely(messageId: string): Promise<boolean> {
    try {
      await this.redis.xack(STREAM_NAME, CONSUMER_GROUP, messageId);
      this.failedAttempts.delete(messageId);
      return true;
    } catch (error) {
      if (this.isListening) {
        logger.warn({ err: error, messageId }, 'Failed to acknowledge job result entry');
      }
      return false;
    }
  }

  private async handleDeliveryFailure(
    messageId: string,
    jobId: string,
    error: unknown
  ): Promise<void> {
    const attempts = await resolveStreamDeliveryAttempts({
      redis: this.redis,
      streamName: STREAM_NAME,
      consumerGroup: CONSUMER_GROUP,
      messageId,
      failedAttempts: this.failedAttempts,
      warn: (obj, msg) => logger.warn(obj, msg),
    });
    if (attempts >= MAX_DELIVERY_ATTEMPTS) {
      logger.error(
        { err: error, messageId, jobId, attempts },
        'Dropping job result after max delivery attempts'
      );
      await this.ackSafely(messageId);
      return;
    }

    logger.error({ err: error, messageId, attempts }, 'Error processing message - will retry');
  }
}
