/**
 * Conversation import
 *
 * Imports an exported two-party conversation (JSON array of
 * `{ role, text, timestamp }`) as long-term memories for one personality,
 * owned by the bot owner's default persona.
 *
 * Privacy: the file is private conversation content. Nothing in this module
 * prints, logs or throws any turn text — only counts, pair indexes, ids and
 * error classes. Parse/refusal messages come from the core module and name
 * indexes only.
 *
 * Idempotent: ids derive from the pair's identity, inserts are
 * ON CONFLICT (id) DO NOTHING, and ids already present are not re-embedded.
 * A memory hard-deleted while its deletion record (sync_tombstones) is kept is
 * never written again. A pair with no row and no record may have been deleted
 * longer ago than the records are kept, so it is written only with
 * --restore-missing.
 */

import { readFile } from 'node:fs/promises';
import chalk from 'chalk';
import {
  type Environment,
  validateEnvironment,
  showEnvironmentBanner,
  requireProductionConfirmation,
} from '../utils/env-runner.js';
import { UsageError } from '../utils/errors.js';
import { getBotOwnerDiscordIdForEnv } from '../utils/gateway-client.js';
import { getPrismaForEnv } from './prisma-env.js';
import {
  describeError,
  findDeletedMemoryIds,
  findExistingIds,
  insertMemoryRow,
  withLocalEmbeddings,
} from './memory-row-insert.js';
import { CLEANUP_DEFAULTS } from '@tzurot/common-types/constants/timing';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { idPrefix } from '@tzurot/common-types/utils/logContentPreview';
import {
  EXTERNAL_IMPORT_SOURCE_SYSTEM,
  EXTRAS_QUERY_LIMIT,
  buildExpectedRows,
  compareVerifyRows,
  formatVerifyLines,
  pairTurns,
  parseConversationTurns,
  type ActualRow,
  type ExpectedRow,
  type ImportPair,
} from './import-conversation-core.js';

export interface ImportConversationOptions {
  env: Environment;
  file: string;
  personality: string;
  apply?: boolean;
  verify?: boolean;
  force?: boolean;
  /** Also write pairs with no row and no deletion record (see the header note). */
  restoreMissing?: boolean;
}

/** Id sets from one lookup of the file's expected ids. */
interface PresenceCounts {
  existing: number;
  deleted: number;
  /** Pairs with neither a row nor a deletion record. */
  missing: number;
}

/** Where the target persona came from: a per-personality override, or the user's default. */
type PersonaSource = 'override' | 'default';

interface Target {
  personalityId: string;
  personaId: string;
  personaSource: PersonaSource;
}

/** Read + parse + pair the file BEFORE any DB connection. Never echoes file content. */
async function loadPairs(file: string): Promise<ImportPair[]> {
  let text: string;
  try {
    text = await readFile(file, 'utf-8');
  } catch (error) {
    throw new UsageError(`Cannot read --file (${describeError(error)})`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // JSON.parse messages can quote a snippet of the input, so none is surfaced.
    throw new UsageError('--file is not valid JSON');
  }
  return pairTurns(parseConversationTurns(raw));
}

async function resolveTarget(
  prisma: PrismaClient,
  env: Environment,
  slug: string
): Promise<Target> {
  const personalities = await prisma.$queryRawUnsafe<{ id: string }[]>(
    'SELECT id FROM personalities WHERE slug = $1 LIMIT 1',
    slug
  );
  if (personalities[0] === undefined) {
    throw new UsageError(`No personality with slug '${slug}'`);
  }

  const ownerDiscordId = getBotOwnerDiscordIdForEnv(env);
  const users = await prisma.$queryRawUnsafe<{ id: string; default_persona_id: string }[]>(
    'SELECT id, default_persona_id FROM users WHERE discord_id = $1 LIMIT 1',
    ownerDiscordId
  );
  if (users[0] === undefined) {
    throw new UsageError('The bot owner has no user row in this environment');
  }
  // Same order as PersonaResolver: the per-personality override wins, then the user default.
  const overrides = await prisma.$queryRawUnsafe<{ persona_id: string | null }[]>(
    'SELECT persona_id FROM user_personality_configs WHERE user_id = $1::uuid AND personality_id = $2::uuid LIMIT 1',
    users[0].id,
    personalities[0].id
  );
  const overrideId = overrides[0]?.persona_id ?? null;
  const personaId = overrideId ?? users[0].default_persona_id;
  const personaSource: PersonaSource = overrideId === null ? 'default' : 'override';
  const personas = await prisma.$queryRawUnsafe<{ id: string }[]>(
    'SELECT id FROM personas WHERE id = $1::uuid LIMIT 1',
    personaId
  );
  if (personas[0] === undefined) {
    throw new UsageError(`The bot owner's ${personaSource} persona row is missing`);
  }
  return { personalityId: personalities[0].id, personaId, personaSource };
}

function printSummary(
  pairs: ImportPair[],
  slug: string,
  target: Target,
  counts: PresenceCounts,
  apply: boolean
): void {
  console.log(chalk.cyan('\n📥 Conversation import'));
  console.log(chalk.dim(`   Pairs: ${pairs.length}`));
  console.log(
    chalk.dim(
      `   Range: ${pairs[0].promptAt.toISOString()} → ${pairs[pairs.length - 1].promptAt.toISOString()}`
    )
  );
  console.log(chalk.dim(`   Personality: ${slug}`));
  console.log(chalk.dim(`   Persona: ${idPrefix(target.personaId)}… (${target.personaSource})`));
  console.log(chalk.dim(`   Already imported: ${counts.existing}`));
  console.log(chalk.dim(`   Deleted earlier, left out: ${counts.deleted}`));
  if (!apply) {
    console.log(chalk.blue('\n   DRY RUN — pass --apply to write'));
  }
}

/** Refusal text for a partial import: the missing pairs may be memories deleted longer ago than the records are kept. */
function missingPairsMessage(missing: number): string {
  return (
    `${missing} pairs are missing with no deletion record; they may have been deleted more than ` +
    `${CLEANUP_DEFAULTS.DAYS_TO_KEEP_SYNC_TOMBSTONES} days ago (the deletion-record retention), ` +
    `or come from an interrupted import or an edited file; pass --restore-missing to write them.`
  );
}

/**
 * Report the missing pairs. A file with some rows present or deleted was
 * imported before, so a missing pair is suspect; a file with neither looks
 * like a first import.
 */
function printMissingNotice(counts: PresenceCounts, warnPartial: boolean): void {
  const partial = counts.missing > 0 && (counts.existing > 0 || counts.deleted > 0);
  if (partial) {
    if (warnPartial) {
      console.log(chalk.yellow(`\n   ⚠ ${missingPairsMessage(counts.missing)}`));
    }
    return;
  }
  if (counts.existing === 0 && counts.deleted === 0 && counts.missing > 0) {
    console.log(
      chalk.dim(
        '   If this file was imported before and every memory was deleted long ago, --apply brings them back.'
      )
    );
  }
}

/** Embed and insert the rows not yet present or deleted, sequentially (single in-process ONNX model). */
async function embedAndInsert(
  prisma: PrismaClient,
  rows: ExpectedRow[],
  existing: Set<string>,
  deleted: Set<string>,
  target: Target
): Promise<{ inserted: number; alreadyExisted: number; failed: number }> {
  const todo = rows.filter(row => !existing.has(row.id) && !deleted.has(row.id));
  const alreadyPresent = rows.filter(row => existing.has(row.id)).length;
  if (todo.length === 0) {
    return { inserted: 0, alreadyExisted: alreadyPresent, failed: 0 };
  }

  return withLocalEmbeddings(async embeddingService => {
    let inserted = 0;
    let failed = 0;
    let alreadyExisted = alreadyPresent;
    for (const row of todo) {
      try {
        const embedding = await embeddingService.getEmbedding(row.content);
        if (embedding === undefined) {
          console.error(chalk.red(`   Pair ${row.index}: embedding failed`));
          failed++;
          continue;
        }
        const wasInserted = await insertMemoryRow(prisma, {
          id: row.id,
          personaId: target.personaId,
          personalityId: target.personalityId,
          content: row.content,
          embedding,
          channelId: null,
          guildId: null,
          messageIds: [],
          createdAt: row.createdAt,
          sourceSystem: EXTERNAL_IMPORT_SOURCE_SYSTEM,
        });
        if (wasInserted) {
          inserted++;
        } else {
          alreadyExisted++;
        }
      } catch (error) {
        console.error(chalk.red(`   Pair ${row.index}: insert failed (${describeError(error)})`));
        failed++;
      }
    }
    return { inserted, alreadyExisted, failed };
  });
}

/** Read-only verification of what is in the DB against what the file implies. */
async function verifyImport(
  prisma: PrismaClient,
  expected: ExpectedRow[],
  target: Target
): Promise<void> {
  const ids = expected.map(row => row.id);
  const { actual, extraTaggedIds, deleted } = await prisma.$transaction(async tx => {
    await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
    const found = await tx.$queryRawUnsafe<ActualRow[]>(
      `SELECT id, content, created_at, personality_id, persona_id
       FROM memories WHERE id = ANY($1::uuid[]) LIMIT $2::int`,
      ids,
      ids.length
    );
    // Deleted pairs are expected to be absent: recomputed in this transaction so the
    // verdict matches the rows the same snapshot shows.
    const foundIds = new Set(found.map(row => row.id));
    const deletedIds = await findDeletedMemoryIds(
      tx,
      ids.filter(id => !foundIds.has(id))
    );
    // Extras = tagged rows for this target inside THIS file's prompt range that this
    // file does not produce (e.g. pairs removed from an edited file). Other imports
    // for the same character outside the range are not this import's rows.
    const extras = await tx.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM memories
       WHERE source_system = $1 AND personality_id = $2::uuid AND persona_id = $3::uuid
         AND id <> ALL($4::uuid[])
         AND created_at BETWEEN $5 AND $6
       LIMIT $7::int`,
      EXTERNAL_IMPORT_SOURCE_SYSTEM,
      target.personalityId,
      target.personaId,
      ids,
      expected[0].createdAt,
      expected[expected.length - 1].createdAt,
      EXTRAS_QUERY_LIMIT
    );
    return { actual: found, extraTaggedIds: extras.map(row => row.id), deleted: deletedIds };
  });

  const expectedPresent = expected.filter(row => !deleted.has(row.id));
  const checks = compareVerifyRows({
    expected: expectedPresent,
    actual,
    extraTaggedIds,
    target,
  });
  console.log(chalk.cyan('\n🔍 Verify'));
  if (deleted.size > 0) {
    console.log(chalk.dim(`   Deleted earlier, not expected: ${deleted.size}`));
  }
  for (const [i, line] of formatVerifyLines(checks).entries()) {
    console.log(checks[i].pass ? chalk.green(`   ${line}`) : chalk.red(`   ${line}`));
  }
  if (checks.some(check => !check.pass)) {
    process.exitCode = 1;
  }
}

export async function importConversation(options: ImportConversationOptions): Promise<void> {
  const {
    env,
    file,
    personality,
    apply = false,
    verify = false,
    force = false,
    restoreMissing = false,
  } = options;

  validateEnvironment(env);
  showEnvironmentBanner(env);

  const pairs = await loadPairs(file);

  const { prisma, disconnect } = await getPrismaForEnv(env);
  try {
    const target = await resolveTarget(prisma, env, personality);
    const expected = buildExpectedRows(pairs, target.personaId, target.personalityId);
    const ids = expected.map(row => row.id);
    const existing = await findExistingIds(prisma, ids);
    const deleted = await findDeletedMemoryIds(
      prisma,
      ids.filter(id => !existing.has(id))
    );
    const counts: PresenceCounts = {
      existing: existing.size,
      deleted: deleted.size,
      missing: expected.filter(row => !existing.has(row.id) && !deleted.has(row.id)).length,
    };
    printSummary(pairs, personality, target, counts, apply);
    printMissingNotice(counts, !apply && !restoreMissing);

    const partial = counts.missing > 0 && (counts.existing > 0 || counts.deleted > 0);
    if (apply && partial && !restoreMissing) {
      // Refused before the prod confirmation and before any embedding.
      throw new UsageError(missingPairsMessage(counts.missing));
    }

    if (apply) {
      if (env === 'prod' && !force) {
        await requireProductionConfirmation('import conversation memories');
      }
      const { inserted, alreadyExisted, failed } = await embedAndInsert(
        prisma,
        expected,
        existing,
        deleted,
        target
      );
      console.log(chalk.green('\n✅ Import complete'));
      console.log(chalk.dim(`   Inserted: ${inserted}`));
      console.log(chalk.dim(`   Already existed: ${alreadyExisted}`));
      console.log(chalk.dim(`   Deleted earlier, left out: ${deleted.size}`));
      if (failed > 0) {
        console.log(chalk.yellow(`   Failed: ${failed}`));
        process.exitCode = 1;
      }
    }

    if (verify) {
      await verifyImport(prisma, expected, target);
    }
  } finally {
    await disconnect();
  }
}
