/**
 * Fact-Extraction Trigger — turn-count batching (§3.2)
 *
 * Called as a fire-and-forget tail step after each successful verbatim episode
 * write. Accumulates episode ids per (channel, personality) in a Redis list
 * (its length IS the turn counter — one key, one atomic op) and enqueues an
 * extraction job when the batch threshold is reached.
 *
 * **Exactly-once list handoff (TASK-1787)**:
 * - The BullMQ jobId hashes the FULL ordered `pendingIds` list (not only the
 *   first episode): an identical retry dedups, while a crash between enqueue
 *   and trim followed by a new episode produces a distinct jobId so the new
 *   episode is never silently dropped (the worker skips already-stamped
 *   episodes via `memories.facts_extracted_at`).
 * - List cleanup uses an atomic compare-and-trim Lua script (`LTRIM` of the
 *   exact enqueued prefix, never `DEL`) so any episode appended between
 *   `LRANGE`/`queue.add` and trim survives in the list for the next window.
 *
 * **Loss posture**: a Redis restart loses at most one partial batch of ids —
 * extraction is delayed (the next N episodes rebuild the batch), never lost
 * data (episodes are safe in Postgres). A channel going quiet mid-batch
 * leaves a partial list until its TTL; those episodes are simply never
 * extracted (bounded and accepted — a periodic flusher is a tracked follow-up
 * if observation shows it matters).
 */

import type { Redis } from 'ioredis';
import type { Queue } from 'bullmq';
import { CACHE_KEY_PREFIXES } from '@tzurot/common-types/constants/redis-keys';
import { FACT_EXTRACTION_RETENTION, JobType } from '@tzurot/common-types/constants/queue';
import { generateFactExtractionJobUuid } from '@tzurot/common-types/utils/deterministicUuid';
import type { FactExtractionJobData } from '@tzurot/common-types/types/jobs';
import { createLogger } from '@tzurot/common-types/utils/logger';

const logger = createLogger('ExtractionTrigger');

const KEY_PREFIX = CACHE_KEY_PREFIXES.FACT_EXTRACTION_COUNTER;

/**
 * Pending-list TTL. Bounds Redis growth for channels that go quiet mid-batch;
 * generous so slow-but-alive conversations still accumulate to threshold.
 */
const PENDING_LIST_TTL_SECONDS = 7 * 24 * 60 * 60;

/** Atomic RPUSH + first-push EXPIRE; returns the new list length (the count). */
export const RPUSH_WITH_EXPIRE_LUA = `
local len = redis.call('RPUSH', KEYS[1], ARGV[1])
if len == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[2])
end
return len
`;

/**
 * Atomic compare-and-trim: removes ONLY the exact prefix that was enqueued,
 * preserving any episodes appended between LRANGE and trim. When leftover
 * episodes remain after trimming, refreshes the key's TTL (`ARGV[1]`) so
 * leftovers get a full window instead of inheriting the previous batch's
 * remaining TTL. No-ops (returns 0) if another process already trimmed the head.
 *
 * ARGV[1] = TTL seconds, ARGV[2..n+1] = expected enqueued prefix ids.
 */
export const COMPARE_AND_TRIM_LUA = `
local ttl = tonumber(ARGV[1])
local n = #ARGV - 1
if n <= 0 then
  return 0
end
local head = redis.call('LRANGE', KEYS[1], 0, n - 1)
if #head < n then
  return 0
end
for i = 1, n do
  if head[i] ~= ARGV[i + 1] then
    return 0
  end
end
redis.call('LTRIM', KEYS[1], n, -1)
if redis.call('LLEN', KEYS[1]) > 0 and ttl and ttl > 0 then
  redis.call('EXPIRE', KEYS[1], ttl)
end
return n
`;

export class ExtractionTrigger {
  constructor(
    private readonly redis: Redis,
    private readonly queue: Queue,
    /** Read per fire — a runtime threshold edit applies to the next episode. */
    private readonly batchThreshold: () => number,
    /**
     * Runtime kill switch, read per fire. When off, episodes are not counted
     * and no batch enqueues — the assembly stays constructed (worker idles on
     * an empty queue), so flipping the switch needs no restart in either
     * direction.
     */
    private readonly enabled: () => boolean = (): boolean => true
  ) {}

  /**
   * Record one stored episode; enqueue an extraction batch at threshold.
   *
   * Never throws — this rides the memory-write tail and must not fail the
   * reply pipeline. All errors degrade to "extraction delayed."
   */
  async recordEpisode(channelId: string, personalityId: string, memoryId: string): Promise<void> {
    if (!this.enabled()) {
      return;
    }
    const key = `${KEY_PREFIX}${channelId}:${personalityId}`;
    try {
      const count = (await this.redis.eval(
        RPUSH_WITH_EXPIRE_LUA,
        1,
        key,
        memoryId,
        String(PENDING_LIST_TTL_SECONDS)
      )) as number;

      if (count < this.batchThreshold()) {
        return;
      }

      const pendingIds = await this.redis.lrange(key, 0, -1);
      if (pendingIds.length === 0) {
        return; // another process already flushed the batch
      }
      const windowStart = pendingIds[0];
      const jobId = generateFactExtractionJobUuid(channelId, personalityId, pendingIds);

      const jobData: FactExtractionJobData = {
        requestId: `fact-extract-${jobId}`,
        jobType: JobType.FactExtraction,
        responseDestination: { type: 'api' },
        version: 1,
        channelId,
        personalityId,
        sourceMemoryIds: pendingIds,
        windowStart,
      };

      await this.queue.add(JobType.FactExtraction, jobData, {
        jobId, // deterministic over full pendingIds — identical retry dedups, widened batch does not
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: FACT_EXTRACTION_RETENTION.COMPLETED,
        removeOnFail: FACT_EXTRACTION_RETENTION.FAILED,
      });

      await this.redis.eval(
        COMPARE_AND_TRIM_LUA,
        1,
        key,
        String(PENDING_LIST_TTL_SECONDS),
        ...pendingIds
      );
      logger.info(
        { channelId, personalityId, batchSize: pendingIds.length, jobId },
        'Enqueued fact-extraction batch'
      );
    } catch (error) {
      logger.warn(
        { err: error, channelId, personalityId },
        'Extraction trigger failed — extraction delayed, episode is safe in Postgres'
      );
    }
  }
}
