/**
 * Component test: the one-way owner diagnostic-log copy against real
 * Postgres (two PGLite instances — prod side and dev side — each behind a
 * PrismaPGlite adapter). The module's raw INSERT/SELECT/DO-UPDATE SQL is
 * driven end to end: rows round-trip prod → dev field for field with both
 * sessions pinned to a non-UTC TimeZone, so any timezone-dependent param
 * cast shows up as a created_at::text mismatch (compared as RAW TEXT, never
 * a JS Date comparison); the owner/retention filters hold, the copy is
 * idempotent, patched rows re-arrive, and a request_id collision is
 * classified (dedicated warn) instead of silently recurring.
 *
 * Fixtures carry synthetic filler only — no test inspects row content. The
 * logger seam is mocked (the module's own createLogger) so the classified
 * collision warn is observable; config is NOT mocked — the real config
 * module reads BOT_OWNER_ID from the environment set below.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { DIAGNOSTIC_LOG_RETENTION_HOURS } from '@tzurot/common-types/constants/diagnostics';
import { createTestPGlite, loadPGliteSchema } from '@tzurot/test-utils';

const { loggerSpies } = vi.hoisted(() => ({
  loggerSpies: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('@tzurot/common-types/utils/logger', () => ({
  createLogger: () => loggerSpies,
}));

const OWNER_ID = '999900000000000001';
const NON_OWNER_USER_ID = '999900000000000003';

const COLLIDING_PROD_ROW_ID = 'aaaaaaaa-0000-4000-8000-000000000201';
const COLLISION_DEV_ROW_ID = 'aaaaaaaa-0000-4000-8000-000000000202';
const SIBLING_PROD_ROW_ID = 'aaaaaaaa-0000-4000-8000-000000000203';

let copyOwnerDiagnosticLogs: typeof import('./ownerDiagnosticLogCopy.js').copyOwnerDiagnosticLogs;
let PrismaClientCtor: typeof import('@tzurot/common-types/services/prisma').PrismaClient;

let prodPglite: PGlite;
let devPglite: PGlite;
let prodClient: PrismaClient;
let devClient: PrismaClient;

/** Every llm_diagnostic_logs column, matching the module's read shape. */
const COLUMNS =
  'id, created_at, request_id, trigger_message_id, response_message_ids, personality_id, user_id, guild_id, channel_id, model, provider, duration_ms, data';

interface DiagnosticLogRow {
  id: string;
  created_at: string;
  request_id: string;
  trigger_message_id: string | null;
  response_message_ids: string[];
  personality_id: string | null;
  user_id: string;
  guild_id: string | null;
  channel_id: string | null;
  model: string;
  provider: string;
  duration_ms: number;
  data: unknown;
}

/** A row created one hour ago, computed at runtime so the fixture never
 * self-expires past the retention window (a fixed literal goes out-of-window
 * seven days after it was written). Still a naive timestamp string, still
 * exercising the non-UTC session handling. */
const IN_WINDOW_CREATED_AT = new Date(Date.now() - 60 * 60 * 1000).toISOString().slice(0, 23);

/** A naive literal older than the retention constant, computed at runtime so
 * the window case survives the constant changing. */
const OUT_OF_WINDOW_CREATED_AT = new Date(
  Date.now() - (DIAGNOSTIC_LOG_RETENTION_HOURS + 24) * 60 * 60 * 1000
)
  .toISOString()
  .slice(0, 23);

interface SeedRow {
  id: string;
  requestId: string;
  createdAt: string;
  userId: string;
  responseMessageIds?: string[];
  triggerMessageId?: string;
}

/** Insert one row with RAW SQL on the given side (prod or dev), naive literal
 * timestamp. Never routed through the module under test. */
async function seedRow(client: PrismaClient, row: SeedRow): Promise<void> {
  await client.$executeRawUnsafe(
    `INSERT INTO llm_diagnostic_logs (${COLUMNS})
     VALUES ($1::uuid, $2, $3, $4, $5::text[], $6::uuid, $7, $8, $9, $10, $11, $12, $13::jsonb)`,
    row.id,
    row.createdAt,
    row.requestId,
    row.triggerMessageId ?? null,
    row.responseMessageIds ?? [],
    null,
    row.userId,
    null,
    null,
    'test-model',
    'test-provider',
    42,
    JSON.stringify({ synthetic: true, note: 'test payload' })
  );
}

/** Fetch one full row as RAW SQL returns it (created_at left as text via the
 * ::text cast variant is asserted separately; this shape keeps the typed
 * fields for the field-for-field comparison). */
async function fetchDevRow(id: string): Promise<DiagnosticLogRow | undefined> {
  const rows = await devClient.$queryRawUnsafe<DiagnosticLogRow[]>(
    `SELECT ${COLUMNS} FROM llm_diagnostic_logs WHERE id = $1::uuid`,
    id
  );
  return rows[0];
}

async function fetchRowCount(client: PrismaClient, id: string): Promise<number> {
  const rows = await client.$queryRawUnsafe<{ count: number }[]>(
    `SELECT count(*)::int AS count FROM llm_diagnostic_logs WHERE id = $1::uuid`,
    id
  );
  return rows[0]?.count ?? 0;
}

describe('copyOwnerDiagnosticLogs (component, real PGLite both sides)', () => {
  beforeAll(async () => {
    // Real config: BOT_OWNER_ID set BEFORE any module that reads config is
    // imported. Both the module under test AND the prisma factory
    // (@tzurot/common-types/services/prisma) call getConfig() — the factory
    // at module scope — so both are dynamically imported here, after the
    // env is set: the config module caches its first parse, and the env
    // schema is all-optional, so BOT_OWNER_ID alone is enough.
    process.env.BOT_OWNER_ID = OWNER_ID;
    ({ PrismaClient: PrismaClientCtor } = await import('@tzurot/common-types/services/prisma'));
    ({ copyOwnerDiagnosticLogs } = await import('./ownerDiagnosticLogCopy.js'));

    prodPglite = createTestPGlite();
    devPglite = createTestPGlite();
    await prodPglite.exec(loadPGliteSchema());
    await devPglite.exec(loadPGliteSchema());
    // Non-UTC session on BOTH sides, set once for their lifetime: the
    // created_at column is timestamp(3) WITHOUT time zone, so any
    // timezone-dependent conversion in the module's param casts shows up as
    // a created_at::text mismatch in the round-trip test.
    await prodPglite.exec(`SET TimeZone TO 'America/New_York'`);
    await devPglite.exec(`SET TimeZone TO 'America/New_York'`);
    prodClient = new PrismaClientCtor({ adapter: new PrismaPGlite(prodPglite) });
    devClient = new PrismaClientCtor({ adapter: new PrismaPGlite(devPglite) });
  }, 30000);

  afterAll(async () => {
    await prodClient.$disconnect();
    await devClient.$disconnect();
    await prodPglite.close();
    await devPglite.close();
  }, 30000);

  it('round-trips an owner row prod → dev field for field under a non-UTC session timezone', async () => {
    await seedRow(prodClient, {
      id: 'aaaaaaaa-0000-4000-8000-000000000101',
      requestId: 'req-roundtrip-1',
      createdAt: IN_WINDOW_CREATED_AT,
      userId: OWNER_ID,
      responseMessageIds: ['2222222222222222222'],
      triggerMessageId: '1111111111111111111',
    });

    const outcome = await copyOwnerDiagnosticLogs(prodClient, devClient);

    expect(outcome.copied).toBe(1);
    expect(outcome.failed).toBe(0);

    // created_at as RAW TEXT on both sides — never a JS Date comparison,
    // which hides conversion seams.
    const prodText = await prodClient.$queryRawUnsafe<{ created_at: string }[]>(
      `SELECT created_at::text AS created_at FROM llm_diagnostic_logs WHERE id = $1::uuid`,
      'aaaaaaaa-0000-4000-8000-000000000101'
    );
    const devText = await devClient.$queryRawUnsafe<{ created_at: string }[]>(
      `SELECT created_at::text AS created_at FROM llm_diagnostic_logs WHERE id = $1::uuid`,
      'aaaaaaaa-0000-4000-8000-000000000101'
    );
    expect(devText).toHaveLength(1);
    expect(devText[0]?.created_at).toBe(prodText[0]?.created_at);

    const devRow = await fetchDevRow('aaaaaaaa-0000-4000-8000-000000000101');
    expect(devRow).toBeDefined();
    expect(devRow?.request_id).toBe('req-roundtrip-1');
    expect(devRow?.trigger_message_id).toBe('1111111111111111111');
    // array-equals: the read returns the text[] column as a real string[]
    expect(devRow?.response_message_ids).toEqual(['2222222222222222222']);
    expect(devRow?.user_id).toBe(OWNER_ID);
    expect(devRow?.model).toBe('test-model');
    expect(devRow?.provider).toBe('test-provider');
    expect(devRow?.duration_ms).toBe(42);
    expect(devRow?.personality_id).toBeNull();
    expect(devRow?.guild_id).toBeNull();
    expect(devRow?.channel_id).toBeNull();
    // deep-equals: jsonb comes back as the same object, not a string
    expect(devRow?.data).toEqual({ synthetic: true, note: 'test payload' });
    expect(typeof devRow?.data).toBe('object');
  });

  it('never copies a non-owner row or an out-of-window row', async () => {
    await seedRow(prodClient, {
      id: 'aaaaaaaa-0000-4000-8000-000000000102',
      requestId: 'req-nonowner-1',
      createdAt: IN_WINDOW_CREATED_AT,
      userId: NON_OWNER_USER_ID,
    });
    await seedRow(prodClient, {
      id: 'aaaaaaaa-0000-4000-8000-000000000103',
      requestId: 'req-outofwindow-1',
      createdAt: OUT_OF_WINDOW_CREATED_AT,
      userId: OWNER_ID,
    });

    const outcome = await copyOwnerDiagnosticLogs(prodClient, devClient);

    expect(outcome.copied).toBe(0);
    expect(await fetchRowCount(devClient, 'aaaaaaaa-0000-4000-8000-000000000102')).toBe(0);
    expect(await fetchRowCount(devClient, 'aaaaaaaa-0000-4000-8000-000000000103')).toBe(0);
  });

  it('is idempotent: a second run over unchanged rows reports copied 0', async () => {
    await seedRow(prodClient, {
      id: 'aaaaaaaa-0000-4000-8000-000000000104',
      requestId: 'req-idem-1',
      createdAt: IN_WINDOW_CREATED_AT,
      userId: OWNER_ID,
    });

    const first = await copyOwnerDiagnosticLogs(prodClient, devClient);
    expect(first.copied).toBe(1);
    expect(await fetchRowCount(devClient, 'aaaaaaaa-0000-4000-8000-000000000104')).toBe(1);

    const second = await copyOwnerDiagnosticLogs(prodClient, devClient);
    expect(second.copied).toBe(0);
    // The guard skipped every row (affected 0 through the real adapter):
    // a no-op re-copy counts as neither copied nor updated.
    expect(second.updated).toBe(0);
    expect(second.failed).toBe(0);
  });

  it('carries a patched response_message_ids across on re-copy', async () => {
    await seedRow(prodClient, {
      id: 'aaaaaaaa-0000-4000-8000-000000000105',
      requestId: 'req-patch-1',
      createdAt: IN_WINDOW_CREATED_AT,
      userId: OWNER_ID,
      responseMessageIds: ['3333333333333333333'],
    });

    await copyOwnerDiagnosticLogs(prodClient, devClient);
    expect(await fetchDevRow('aaaaaaaa-0000-4000-8000-000000000105')).toHaveProperty(
      'response_message_ids',
      ['3333333333333333333']
    );

    // The post-copy prod patch, applied with raw SQL (the module never
    // writes to prod; the test simulates the patch directly).
    await prodClient.$executeRawUnsafe(
      `UPDATE llm_diagnostic_logs SET response_message_ids = $1::text[] WHERE id = $2::uuid`,
      ['4444444444444444444'],
      'aaaaaaaa-0000-4000-8000-000000000105'
    );

    const outcome = await copyOwnerDiagnosticLogs(prodClient, devClient);
    expect(outcome.failed).toBe(0);
    expect(await fetchDevRow('aaaaaaaa-0000-4000-8000-000000000105')).toHaveProperty(
      'response_message_ids',
      ['4444444444444444444']
    );
  });

  it('classifies a request_id collision: dedicated warn, failed count, siblings still copy', async () => {
    // A dev row holding the request_id under a DIFFERENT id — the prod row
    // with the same request_id can never land on dev under its own id.
    await seedRow(devClient, {
      id: COLLISION_DEV_ROW_ID,
      requestId: 'req-collide-1',
      createdAt: IN_WINDOW_CREATED_AT,
      userId: OWNER_ID,
    });
    await seedRow(prodClient, {
      id: COLLIDING_PROD_ROW_ID,
      requestId: 'req-collide-1',
      createdAt: IN_WINDOW_CREATED_AT,
      userId: OWNER_ID,
    });
    await seedRow(prodClient, {
      id: SIBLING_PROD_ROW_ID,
      requestId: 'req-sibling-1',
      createdAt: IN_WINDOW_CREATED_AT,
      userId: OWNER_ID,
    });

    const outcome = await copyOwnerDiagnosticLogs(prodClient, devClient);

    // the colliding row failed and never landed under its own id
    expect(outcome.failed).toBe(1);
    expect(outcome.copied).toBe(1);
    expect(await fetchRowCount(devClient, COLLIDING_PROD_ROW_ID)).toBe(0);
    // remaining rows still copy
    expect(await fetchRowCount(devClient, SIBLING_PROD_ROW_ID)).toBe(1);

    // the dedicated collision warn names the row and the constraint
    const classifiedWarn = loggerSpies.warn.mock.calls.find(
      ([fields, message]) =>
        message ===
          'Owner diagnostic-log row request_id collision on dev — row skipped every sync until the conflicting dev row is removed' &&
        (fields as { rowId?: string }).rowId === COLLIDING_PROD_ROW_ID &&
        (fields as { constraint?: string }).constraint === 'llm_diagnostic_logs_request_id_key'
    );
    expect(classifiedWarn).toBeDefined();
  });

  it('at the window boundary copies exactly the inside row (now - 167h) and skips the outside one (now - 169h)', async () => {
    // Computed from Date.now() the same way as the fixtures, so the case
    // stays straddling the 168h retention bound however late it runs.
    const justInside = new Date(Date.now() - 167 * 60 * 60 * 1000).toISOString().slice(0, 23);
    const justOutside = new Date(Date.now() - 169 * 60 * 60 * 1000).toISOString().slice(0, 23);
    await seedRow(prodClient, {
      id: 'aaaaaaaa-0000-4000-8000-000000000106',
      requestId: 'req-window-in-1',
      createdAt: justInside,
      userId: OWNER_ID,
    });
    await seedRow(prodClient, {
      id: 'aaaaaaaa-0000-4000-8000-000000000107',
      requestId: 'req-window-out-1',
      createdAt: justOutside,
      userId: OWNER_ID,
    });

    const outcome = await copyOwnerDiagnosticLogs(prodClient, devClient);

    expect(outcome.copied).toBe(1);
    expect(outcome.updated).toBe(0);
    // failed 1 is the collision fixture from the previous test recurring by
    // design ("row skipped every sync until the conflicting dev row is
    // removed") — it is not this case's row.
    expect(outcome.failed).toBe(1);
    expect(await fetchRowCount(devClient, 'aaaaaaaa-0000-4000-8000-000000000106')).toBe(1);
    expect(await fetchRowCount(devClient, 'aaaaaaaa-0000-4000-8000-000000000107')).toBe(0);
  });

  it('keyset-paginates across the 50-row batch boundary under a non-UTC session: 51 rows all land with ids intact', async () => {
    // 51 tiny synthetic rows just inside the window forces a second read
    // whose keyset cursor crosses the BATCH_SIZE=50 boundary; rows are tiny
    // (the ~260 KB figure is prod reality, not schema-required) and carry no
    // conversation content.
    const ids = Array.from(
      { length: 51 },
      (_, i) => `aaaaaaaa-0000-4000-8000-${String(300 + i).padStart(12, '0')}`
    );
    const base = Date.now() - 2 * 60 * 60 * 1000;
    for (let i = 0; i < ids.length; i += 1) {
      await seedRow(prodClient, {
        id: ids[i],
        requestId: `req-keyset-${i + 1}`,
        createdAt: new Date(base + i * 1000).toISOString().slice(0, 23),
        userId: OWNER_ID,
      });
    }

    const outcome = await copyOwnerDiagnosticLogs(prodClient, devClient);

    // The earlier tests' in-window rows are already on dev (guard-skipped) or
    // the recurring collision fixture (failed 1); the 51 new rows are the
    // only copies.
    expect(outcome.copied).toBe(51);
    expect(outcome.updated).toBe(0);
    expect(outcome.failed).toBe(1);
    for (const id of ids) {
      expect(await fetchRowCount(devClient, id)).toBe(1);
    }
  });
});
