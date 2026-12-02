/**
 * The durable record of an unsettled reroll.
 *
 * Two shapes live under the same key family (discriminated by `kind`):
 *  - Discord-repair records (`kind: 'repair'`), written before the first
 *    Discord edit and updated as extra chunks are sent. Without one, a restart
 *    between the first Discord edit and the end of the commit leaves the new
 *    text on Discord and the old text in history. The handler deletes it once
 *    finish or restore finishes.
 *  - Abort-only records (`kind: 'abort-only'`), carrying only the base abort
 *    fields. Written when a pre-edit exit, an unknown-job handler, an
 *    unhandled throw after a failed repair-record write, or an applied-edit
 *    `keep()` fallback could not get an abort answer from the gateway, and on
 *    downgraded post-restore or failed-first-edit paths where Discord no
 *    longer needs repair, so recovery retries the abort without fetching any
 *    Discord channel or message (`users.fetch` still runs for `actorId`).
 *
 * Startup recovery (`rerollRecovery.ts`) settles whatever a dead process left,
 * and `handOffToRecovery` retries records kept by a live handler. Every record
 * carries the boot id of the process that wrote it, so startup recovery skips
 * records of live handlers in its own process. Discord-repair records hold the
 * pre-edit chunk text (needed to put it back), which is not logged: log ids only.
 */

import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { GATEWAY_TIMEOUTS } from '@tzurot/common-types/constants/discord';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { z } from 'zod';

const logger = createLogger('reroll-inflight');

const KEY_PREFIX = 'reroll:inflight:';

/** SCAN page size hint. */
const SCAN_COUNT = 100;

/**
 * How long an unsettled record survives. A day: long enough that a bot down
 * overnight still repairs its Discord message at the next boot, short enough
 * that an abandoned record cannot outlive the reply it describes.
 */
export const REROLL_INFLIGHT_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * How long a Discord phase (begin, restore or finish: one edit or send per
 * chunk, up to `MAX_REPLY_CHUNKS`, through discord.js's rate limiter) is
 * budgeted to take. An assumption, not a measurement: nothing bounds those
 * phases in code, so this is the figure the minimum record age leans on.
 */
const DISCORD_PHASE_BUDGET_MS = 90_000;

/**
 * Recovery claims only a record last written at least this long ago; a younger
 * one may belong to a handler still running in an OLD process (a rolling deploy
 * boots the new process before the old one has stopped). Derived from the
 * longest path a live handler spends between `writeInflight` and its final
 * delete: begin (a Discord phase) → commit (a gateway write) → abort (a gateway
 * write) → restore (a Discord phase) → the definite-refusal path's second abort
 * (a gateway write), i.e. three gateway writes plus two Discord phases.
 */
export const REROLL_INFLIGHT_MIN_AGE_MS = 3 * GATEWAY_TIMEOUTS.WRITE + 2 * DISCORD_PHASE_BUDGET_MS;

/** Identifies this process; a record carrying it belongs to a live handler here. */
export const REROLL_BOOT_ID: string = randomUUID();

const baseRecordFields = {
  jobId: z.string().min(1),
  rowId: z.string().min(1),
  attemptId: z.string().min(1),
  /** Boot id of the process that last wrote the record. */
  bootId: z.string().min(1),
  /** Discord id the gateway calls act as (the clicker). */
  actorId: z.string().min(1),
  /** First stored Discord chunk id: the gateway's route key for the row. */
  routeKey: z.string().min(1),
  /** The old reply's planned memory ids, which an abort must not touch. */
  keepMemoryIds: z.array(z.string()),
  /** The memory and pending ids the attempt reported: the abort's fallback when `job_results` has no row. */
  newMemoryIds: z.array(z.string()),
  newPendingIds: z.array(z.string()),
  /** When the record was first written (ms epoch): write-backs keep it, so the TTL is counted from here. */
  createdAt: z.number().int().nonnegative(),
  /** When the record was last written (ms epoch); recovery leaves a record younger than the minimum age alone. */
  writtenAt: z.number().int().nonnegative(),
};

const repairRecordSchema = z.object({
  ...baseRecordFields,
  kind: z.literal('repair'),
  /** Channel or thread the chunks live in. */
  channelId: z.string().min(1),
  /** Personality id for Discord target resolution. */
  personalityId: z.string().min(1),
  /** The old row's content when the record was written: recovery refuses to restore over a row that changed. */
  rowContent: z.string(),
  /** Live chunks of the old reply with pre-edit text. */
  chunks: z.array(z.object({ id: z.string().min(1), before: z.string() })).min(1),
  /** How many leading chunks the edit overwrites; the rest are surplus a commit deletes. */
  editedCount: z.number().int().nonnegative(),
  /** Extra chunks sent so far (updated after each send); an undo deletes them. */
  extraIds: z.array(z.string()),
  /** Whether the pre-edit reply carried voice audio (optional for pre-existing Redis records). */
  hadVoice: z.boolean().optional(),
  /** True when phase 1 only applied part of the reply; recovery then skips TTS regeneration. */
  partial: z.boolean().optional(),
});

const ABORT_ONLY_KIND = 'abort-only' as const;

const abortOnlyRecordSchema = z.object({
  ...baseRecordFields,
  kind: z.literal(ABORT_ONLY_KIND),
});

const recordSchema = z.discriminatedUnion('kind', [repairRecordSchema, abortOnlyRecordSchema]);

export type RepairInflightRecord = z.infer<typeof repairRecordSchema>;
export type AbortOnlyInflightRecord = z.infer<typeof abortOnlyRecordSchema>;
export type RerollInflightRecord = RepairInflightRecord | AbortOnlyInflightRecord;

export interface InflightRecordInput {
  jobId: string;
  rowId: string;
  attemptId: string;
  actorId: string;
  routeKey: string;
  keepMemoryIds: string[];
  newMemoryIds: string[];
  newPendingIds: string[];
  channelId: string;
  personalityId: string;
  rowContent: string;
  /** The live chunks about to be edited, in order. */
  liveChunks: readonly { id: string; content: string }[];
  /** How many chunks the new reply needs; the overlap with `liveChunks` is overwritten. */
  newChunkCount: number;
  /** Whether the pre-edit reply carried voice audio. */
  hadVoice?: boolean;
}

export interface AbortOnlyInflightInput {
  jobId: string;
  rowId: string;
  attemptId: string;
  actorId: string;
  routeKey: string;
  keepMemoryIds: string[];
  newMemoryIds: string[];
  newPendingIds: string[];
}

/** A minimal record for retrying an unsettled abort without touching Discord. */
export function buildAbortOnlyInflightRecord(
  input: AbortOnlyInflightInput
): AbortOnlyInflightRecord {
  const now = Date.now();
  return {
    ...input,
    kind: ABORT_ONLY_KIND,
    bootId: REROLL_BOOT_ID,
    createdAt: now,
    writtenAt: now,
  };
}

/**
 * Downgrade a repair record to abort-only once Discord no longer needs repair,
 * preserving the original `createdAt` TTL window.
 */
export function toAbortOnlyInflightRecord(record: RepairInflightRecord): AbortOnlyInflightRecord {
  return {
    kind: ABORT_ONLY_KIND,
    jobId: record.jobId,
    rowId: record.rowId,
    attemptId: record.attemptId,
    bootId: REROLL_BOOT_ID,
    actorId: record.actorId,
    routeKey: record.routeKey,
    keepMemoryIds: record.keepMemoryIds,
    newMemoryIds: record.newMemoryIds,
    newPendingIds: record.newPendingIds,
    createdAt: record.createdAt,
    writtenAt: Date.now(),
  };
}

/** The record for an edit about to begin, owned by this process. */
export function buildInflightRecord(input: InflightRecordInput): RepairInflightRecord {
  const { liveChunks, newChunkCount, ...rest } = input;
  const now = Date.now();
  return {
    ...rest,
    kind: 'repair',
    bootId: REROLL_BOOT_ID,
    createdAt: now,
    writtenAt: now,
    chunks: liveChunks.map(chunk => ({ id: chunk.id, before: chunk.content })),
    editedCount: Math.min(liveChunks.length, newChunkCount),
    extraIds: [],
  };
}

function keyFor(jobId: string): string {
  return `${KEY_PREFIX}${jobId}`;
}

function parseRecord(raw: unknown): RerollInflightRecord | null {
  if (typeof raw !== 'string') {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    // A record with no `kind` is a repair record (the only shape that predates the field).
    const candidate =
      typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) && !('kind' in parsed)
        ? { kind: 'repair', ...parsed }
        : parsed;
    const result = recordSchema.safeParse(candidate);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

/** Milliseconds the record may still live: its TTL counted from `createdAt`, so write-backs never extend it. */
export function inflightRemainingMs(record: RerollInflightRecord, now = Date.now()): number {
  return record.createdAt + REROLL_INFLIGHT_TTL_MS - now;
}

async function storeInflight(
  redis: Redis,
  record: RerollInflightRecord,
  ifAbsent: boolean
): Promise<boolean> {
  const now = Date.now();
  const ttl = inflightRemainingMs(record, now);
  if (ttl <= 0) {
    return false;
  }
  record.writtenAt = now;
  const key = keyFor(record.jobId);
  const payload = JSON.stringify(record);
  try {
    if (ifAbsent) {
      const result = await redis.set(key, payload, 'PX', ttl, 'NX');
      if (result !== 'OK') {
        logger.info(
          { jobId: record.jobId },
          'Skipped writing reroll in-flight record; an existing record already owns recovery'
        );
        return false;
      }
      return true;
    }
    await redis.set(key, payload, 'PX', ttl);
    return true;
  } catch (err) {
    logger.warn(
      { err, jobId: record.jobId },
      'Could not write the reroll in-flight record; a restart now would not repair Discord'
    );
    return false;
  }
}

/**
 * Write (or overwrite) the record, stamping `writtenAt` on it. The key expires
 * on the record's ORIGINAL schedule (`createdAt` + TTL), never a fresh TTL: a
 * record rewritten across restarts must not outlive the reroll it describes. A
 * record already past that point is not written. Never throws: a lost record
 * costs the restart repair, not the reroll. True when the record was stored.
 *
 * A Redis client timeout can return `false` (`stored = false`) even if the
 * `SET` landed server-side; this process's own rescan skips records carrying
 * its `bootId`, so the next boot's recovery claims it once it ages past
 * `REROLL_INFLIGHT_MIN_AGE_MS`.
 */
export async function writeInflight(redis: Redis, record: RerollInflightRecord): Promise<boolean> {
  return storeInflight(redis, record, false);
}

/**
 * Write the record only when no record exists at the key (`SET PX NX`),
 * stamping `writtenAt` on it and keeping the original TTL schedule. Never
 * throws. True only when the SET returned `'OK'`; false when a record already
 * exists (logged at info), the record is expired, or Redis fails (logged at
 * warn).
 */
export async function writeInflightIfAbsent(
  redis: Redis,
  record: RerollInflightRecord
): Promise<boolean> {
  return storeInflight(redis, record, true);
}

/** Add a sent extra chunk to the record (and to `record`, the caller's live copy). Never throws. True when the record was stored. */
export async function appendInflightExtra(
  redis: Redis,
  record: RepairInflightRecord,
  messageId: string
): Promise<boolean> {
  record.extraIds.push(messageId);
  return writeInflight(redis, record);
}

/** Remove the record once its reroll is settled. Never throws. True when the delete succeeded; false on a Redis failure. */
export async function deleteInflight(redis: Redis, jobId: string): Promise<boolean> {
  try {
    await redis.del(keyFor(jobId));
    return true;
  } catch (err) {
    logger.warn({ err, jobId }, 'Could not delete the reroll in-flight record; its TTL will');
    return false;
  }
}

/** The job's record, read without claiming it. Null when absent, unreadable or on a Redis failure. Never throws. */
export async function peekInflight(
  redis: Redis,
  jobId: string
): Promise<RerollInflightRecord | null> {
  try {
    return parseRecord(await redis.get(keyFor(jobId)));
  } catch {
    return null;
  }
}

/** Job ids of every stored record, by SCAN (never KEYS). Never throws; a failed page ends the walk. */
export async function scanInflightJobIds(redis: Redis): Promise<string[]> {
  const jobIds: string[] = [];
  let cursor = '0';
  try {
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', `${KEY_PREFIX}*`, 'COUNT', SCAN_COUNT);
      cursor = next;
      jobIds.push(...keys.map(key => key.slice(KEY_PREFIX.length)));
    } while (cursor !== '0');
  } catch (err) {
    logger.warn({ err }, 'Reroll in-flight scan failed part-way');
  }
  return jobIds;
}

/**
 * Claim a record: peek, and when `accept` takes it, read-and-delete in one
 * MULTI so of two concurrent claimers exactly one gets it (the same shape as
 * `takeRerollJob`). The claimed value is checked against `accept` again; one
 * that no longer qualifies (a live handler rewrote the key between the peek and
 * the claim) is put back untouched. Null when absent, refused, malformed or
 * claimed by someone else. Never throws.
 */
export async function claimInflight(
  redis: Redis,
  jobId: string,
  accept: (record: RerollInflightRecord) => boolean
): Promise<RerollInflightRecord | null> {
  try {
    const key = keyFor(jobId);
    const peeked = parseRecord(await redis.get(key));
    if (peeked === null || !accept(peeked)) {
      return null;
    }
    const replies = await redis.multi().get(key).del(key).exec();
    const raw: unknown = replies?.[0]?.[1];
    const claimed = parseRecord(raw);
    if (claimed === null) {
      return null;
    }
    if (!accept(claimed)) {
      const remaining = inflightRemainingMs(claimed);
      if (remaining > 0) {
        await redis.set(key, JSON.stringify(claimed), 'PX', remaining);
      }
      return null;
    }
    return claimed;
  } catch (err) {
    logger.warn({ err, jobId }, 'Could not claim the reroll in-flight record');
    return null;
  }
}
