/**
 * Recent-days digest: pending-row materialization + raw-SQL guarded writes.
 *
 * `persona_personality_digests` is derived data (never dev↔prod synced —
 * EXCLUDED_TABLES), so the sync-tracked `$executeRaw`-over-`update()` reason
 * `archiveSummaryStore.ts` documents does not apply here. Raw SQL is still
 * used for the SAME reason as that module's content guard: every write here
 * carries `requested_at IS NOT DISTINCT FROM $seenRequestedAt`, so a
 * `/history clear`/`purge` landing mid-generation resolves mechanically —
 * `clear` deletes the row (the UPDATE then hits 0 rows), and `purge` stamps
 * a fresh `requested_at` (the guard then fails and the pair stays pending for
 * the next sweep) — rather than silently overwriting either.
 */

import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { generatePersonaPersonalityDigestUuid } from '@tzurot/common-types/utils/deterministicUuid';
import {
  RECENT_DAYS_DIGEST,
  RECENT_DAYS_DIGEST_STATUS,
  type DigestFailureClass,
  type RecentDaysDigestStatus,
} from '@tzurot/common-types/constants/recentDaysDigest';

interface PairIdentity {
  personaId: string;
  personalityId: string;
}

function pairKey(pair: PairIdentity): string {
  return `${pair.personaId}:${pair.personalityId}`;
}

/**
 * For every pair with no existing digest row (`digestId === null`), insert a
 * `pending` row keyed by the pair's deterministic id, then re-read the id
 * every pair actually resolves to — a concurrent insert of the SAME
 * deterministic id (another sweep tick, a manual refresh) is a no-op under
 * `ON CONFLICT`, and re-reading rather than trusting the locally computed id
 * is what makes that race resolve correctly instead of silently.
 *
 * After this step every input pair has a row, so both `storeDigestSuccess`
 * and `recordDigestFailure` are guarded UPDATEs rather than upserts.
 */
export async function materializePendingRows(
  prisma: PrismaClient,
  pairs: (PairIdentity & { digestId: string | null })[]
): Promise<Map<string, string>> {
  for (const pair of pairs) {
    if (pair.digestId !== null) {
      continue;
    }
    const id = generatePersonaPersonalityDigestUuid(pair.personaId, pair.personalityId);
    await prisma.$executeRaw`
      INSERT INTO persona_personality_digests
        (id, persona_id, personality_id, digest_status, created_at, updated_at)
      VALUES (${id}::uuid, ${pair.personaId}::uuid, ${pair.personalityId}::uuid, ${RECENT_DAYS_DIGEST_STATUS.PENDING}, NOW(), NOW())
      ON CONFLICT (persona_id, personality_id) DO NOTHING
    `;
  }

  const ids = new Map<string, string>();
  for (const pair of pairs) {
    if (pair.digestId !== null) {
      ids.set(pairKey(pair), pair.digestId);
      continue;
    }
    const rows = await prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM persona_personality_digests
      WHERE persona_id = ${pair.personaId}::uuid AND personality_id = ${pair.personalityId}::uuid
    `;
    const row = rows[0];
    if (row !== undefined) {
      ids.set(pairKey(pair), row.id);
    }
  }
  return ids;
}

/** The status + attempt-count pair the sweep reads back after a
 *  `recordDigestFailure` write — never needed to decide the write itself,
 *  which is entirely SQL-side. */
export interface DigestFailureState {
  status: RecentDaysDigestStatus | null;
  attempts: number | null;
}

/** Read back a row's current status and attempt count — used by the sweep
 *  both to classify its own stats (`failed` vs `dead`) and to log the
 *  rejected attempt's count. */
export async function readDigestStatus(
  prisma: PrismaClient,
  id: string
): Promise<DigestFailureState> {
  const rows = await prisma.$queryRaw<
    { digest_status: RecentDaysDigestStatus | null; digest_attempts: number | null }[]
  >`
    SELECT digest_status, digest_attempts FROM persona_personality_digests WHERE id = ${id}::uuid
  `;
  const row = rows[0];
  return { status: row?.digest_status ?? null, attempts: row?.digest_attempts ?? null };
}

export interface RenderableDigestRow {
  text: string;
  generatedAt: Date;
  sourceEpoch: Date | null;
}

/** Read the pair's stored digest for rendering — `null` when there is no
 *  `done` row, or the row's text/timestamp is unusable. The render gate
 *  (window freshness, epoch match) is the caller's; this only fetches the
 *  storable shape. */
export async function readRenderableDigest(
  prisma: PrismaClient,
  personaId: string,
  personalityId: string
): Promise<RenderableDigestRow | null> {
  const rows = await prisma.$queryRaw<
    { digest_text: string | null; generated_at: Date | null; source_epoch: Date | null }[]
  >`
    SELECT digest_text, generated_at, source_epoch
    FROM persona_personality_digests
    WHERE persona_id = ${personaId}::uuid
      AND personality_id = ${personalityId}::uuid
      AND digest_status = ${RECENT_DAYS_DIGEST_STATUS.DONE}
      AND digest_text IS NOT NULL
  `;
  const row = rows[0];
  if (
    row?.digest_text === null ||
    row?.digest_text === undefined ||
    row.digest_text.length === 0 ||
    row.generated_at === null
  ) {
    return null;
  }
  return {
    text: row.digest_text,
    generatedAt: row.generated_at,
    sourceEpoch: row.source_epoch ?? null,
  };
}

export interface StoreDigestSuccessInput {
  id: string;
  seenRequestedAt: Date | null;
  text: string;
  model: string;
  promptVersion: number;
  sourceWatermark: Date;
  windowStart: Date;
  sourceRowCount: number;
  sourceRowIds: string[];
  /** Each source row's `edited_at` as read, parallel to `sourceRowIds`. */
  sourceRowEditedAts: (Date | null)[];
  sourceEpoch: Date | null;
}

/**
 * Write a successful generation. It resolves to 0 affected rows, which the
 * caller reads from the returned count, in two cases: the `requested_at` guard
 * fails because a purge stamped the row (or deleted it) between selection and
 * this write; or a source row was edited, soft-deleted or hard-deleted after it
 * was read (the text would quote wording that is gone). A whitespace-only sync
 * update counts as an edit here too, so it refuses that one store and the next
 * sweep tries again. These are pinned by recentDaysDigestStore.component.test.ts.
 *
 * The lock order is the history rows first (`FOR SHARE`, in id order), then the
 * digest row. A concurrent edit either commits first (and the count then differs)
 * or waits for this statement (and then clears the stored recap). No test pins the
 * waiting half: it was checked by hand on Postgres, where a store that waited wrote
 * 0 rows and an edit that waited cleared the recap. PGLite has one connection.
 */
export async function storeDigestSuccess(
  prisma: PrismaClient,
  input: StoreDigestSuccessInput
): Promise<number> {
  return prisma.$executeRaw`
    WITH seen AS (
      SELECT * FROM unnest(${input.sourceRowIds}::uuid[], ${input.sourceRowEditedAts}::timestamp(3)[])
        AS s(id, edited_at)
    ),
    live AS (
      SELECT ch.id, ch.edited_at FROM conversation_history ch
      WHERE ch.id IN (SELECT id FROM seen) AND ch.deleted_at IS NULL
      ORDER BY ch.id FOR SHARE OF ch
    )
    UPDATE persona_personality_digests
    SET digest_text = ${input.text}, digest_status = 'done', digest_model = ${input.model},
        digest_prompt_version = ${input.promptVersion}, source_watermark = ${input.sourceWatermark}::timestamptz,
        window_start = ${input.windowStart}::timestamptz, source_row_count = ${input.sourceRowCount},
        source_row_ids = ${input.sourceRowIds}::text[], source_epoch = ${input.sourceEpoch},
        generated_at = NOW(), digest_attempts = 0, last_error = NULL, updated_at = NOW()
    WHERE id = ${input.id}::uuid AND requested_at IS NOT DISTINCT FROM ${input.seenRequestedAt}
      AND (SELECT COUNT(*) FROM live JOIN seen USING (id)
           WHERE live.edited_at IS NOT DISTINCT FROM seen.edited_at) = ${input.sourceRowIds.length}
  `;
}

export interface RecordDigestFailureInput {
  id: string;
  seenRequestedAt: Date | null;
  /** Always supplied by the caller — a `dead` row's revival arm must never
   *  be NULL-forever. The SQL's `IS NOT DISTINCT FROM` below still guards the
   *  COLUMN, which is nullable on a freshly materialized `pending` row. */
  attemptedWatermark: Date;
  promptVersion: number;
  errorClass: DigestFailureClass;
}

/**
 * Write a BILLED failure. `digest_attempts` and `digest_status` are computed
 * from the SAME CASE expression so they can never disagree. Three billed
 * failures against the same watermark **and** prompt version, on a row not
 * currently `pending`, mark the row `dead`; a watermark move, a version bump,
 * or a purge/refresh (which sets the row `pending`) each restart the count at
 * 1 — the `digest_status <> 'pending'` arm is what stops a purge-marked pair
 * that already sat at the attempt cap from being unable to ever restart.
 *
 * This write also clears `requested_at`. A refresh or purge stamp requests
 * ONE regeneration, and the attempt it triggered consumes that request —
 * whether the attempt succeeds or fails. Leaving the stamp in place would
 * keep `requested_at > COALESCE(generated_at, '-infinity')` true forever on a
 * pair that has never succeeded, so the selection query would re-admit it on
 * every sweep tick regardless of how many times it has already failed.
 * `storeDigestSuccess` needs no such clear: it bumps `generated_at` to NOW(),
 * which ends the stamp's `requested_at > generated_at` arm by construction.
 */
export async function recordDigestFailure(
  prisma: PrismaClient,
  input: RecordDigestFailureInput
): Promise<number> {
  return prisma.$executeRaw`
    UPDATE persona_personality_digests
    -- attempt-count CASE (1 of 2): its twin decides digest_status below; edit both.
    SET digest_attempts = CASE
          WHEN source_watermark IS NOT DISTINCT FROM ${input.attemptedWatermark}
           AND digest_prompt_version IS NOT DISTINCT FROM ${input.promptVersion}
           AND digest_status <> 'pending'
          THEN digest_attempts + 1 ELSE 1 END,
        source_watermark = ${input.attemptedWatermark},
        digest_prompt_version = ${input.promptVersion},
        last_error = ${input.errorClass},
        requested_at = NULL,
        -- attempt-count CASE (2 of 2): must stay textually identical to the one above.
        digest_status = CASE
          WHEN (CASE
                  WHEN source_watermark IS NOT DISTINCT FROM ${input.attemptedWatermark}
                   AND digest_prompt_version IS NOT DISTINCT FROM ${input.promptVersion}
                   AND digest_status <> 'pending'
                  THEN digest_attempts + 1 ELSE 1 END) >= ${RECENT_DAYS_DIGEST.MAX_ATTEMPTS}
          THEN 'dead' ELSE 'failed' END,
        updated_at = NOW()
    WHERE id = ${input.id}::uuid AND requested_at IS NOT DISTINCT FROM ${input.seenRequestedAt}
  `;
}
