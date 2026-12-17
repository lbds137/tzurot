/**
 * Tests for the one-way owner diagnostic-log copy (prod → dev).
 *
 * Both clients are structural mocks recording the SQL + params that cross
 * the seam; config is mocked so BOT_OWNER_ID is controllable per test. No
 * test ever inspects row content — the `data` column is a placeholder whose
 * identity is asserted at most.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';

const { ownerState } = vi.hoisted(() => ({
  ownerState: { ownerId: '111122223333444455' as string | undefined },
}));

vi.mock('@tzurot/common-types/config/config', () => ({
  getConfig: () => ({ BOT_OWNER_ID: ownerState.ownerId }),
}));

import { copyOwnerDiagnosticLogs } from './ownerDiagnosticLogCopy.js';

const OWNER_ID = '111122223333444455';
const ROW_ID = 'aaaaaaaa-0000-4000-8000-000000000001';

const createMockClient = () => ({
  $queryRawUnsafe: vi
    .fn<(query: string, ...values: unknown[]) => Promise<unknown[]>>()
    .mockResolvedValue([]),
  $executeRawUnsafe: vi
    .fn<(query: string, ...values: unknown[]) => Promise<number>>()
    .mockResolvedValue(1),
  $executeRaw: vi
    .fn<(query: TemplateStringsArray, ...values: unknown[]) => Promise<number>>()
    .mockResolvedValue(1),
});

type MockClient = ReturnType<typeof createMockClient>;

/** A full 13-column prod row; overrides patch single fields per test. */
const makeRow = (overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> => ({
  id: ROW_ID,
  created_at: new Date('2026-12-17T00:00:00.000Z'),
  request_id: 'req-0001',
  trigger_message_id: '1111111111111111111',
  response_message_ids: ['2222222222222222222'],
  personality_id: null,
  user_id: OWNER_ID,
  guild_id: null,
  channel_id: null,
  model: 'test-model',
  provider: 'test-provider',
  duration_ms: 42,
  data: { placeholder: true },
  ...overrides,
});

describe('copyOwnerDiagnosticLogs', () => {
  let prodClient: MockClient;
  let devClient: MockClient;

  beforeEach(() => {
    ownerState.ownerId = OWNER_ID;
    prodClient = createMockClient();
    devClient = createMockClient();
  });

  const copy = () =>
    copyOwnerDiagnosticLogs(
      prodClient as unknown as PrismaClient,
      devClient as unknown as PrismaClient
    );

  it('copies owner rows within the window to dev (upsert by id, 13 params)', async () => {
    const row = makeRow();
    prodClient.$queryRawUnsafe.mockResolvedValue([row]);

    const outcome = await copy();

    expect(outcome.copied).toBe(1);
    expect(outcome.updated).toBe(0);
    expect(outcome.failed).toBe(0);
    expect(outcome.infoLines).toEqual(['owner prompt-log copy: 1 row(s) copied to dev']);
    expect(devClient.$executeRawUnsafe).toHaveBeenCalledTimes(1);
    const [query, ...params] = devClient.$executeRawUnsafe.mock.calls[0];
    expect(query).toContain('INSERT INTO llm_diagnostic_logs');
    expect(query).toContain('ON CONFLICT (id)');
    expect(params).toHaveLength(13);
    expect(params[0]).toBe(ROW_ID);
    expect(params[12]).toBe(row.data);
  });

  it('filters reads to the owner: user_id = $1 carries the configured owner id', async () => {
    await copy();

    expect(prodClient.$queryRawUnsafe).toHaveBeenCalledTimes(1);
    const [readQuery, ...readParams] = prodClient.$queryRawUnsafe.mock.calls[0];
    expect(readQuery).toContain('user_id = $1');
    expect(readQuery).toContain('SELECT id, created_at, request_id');
    expect(readParams[0]).toBe(OWNER_ID);
  });

  it('bounds reads to the diagnostic retention window', async () => {
    const before = Date.now();
    await copy();
    const after = Date.now();

    expect(prodClient.$queryRawUnsafe).toHaveBeenCalledTimes(1);
    const [readQuery, ...readParams] = prodClient.$queryRawUnsafe.mock.calls[0];
    expect(readQuery).toContain('created_at >= $2::timestamptz');
    const windowStart = readParams[1] as Date;
    expect(windowStart).toBeInstanceOf(Date);
    expect(windowStart.getTime()).toBeGreaterThanOrEqual(before - 168 * 60 * 60 * 1000);
    expect(windowStart.getTime()).toBeLessThanOrEqual(after - 168 * 60 * 60 * 1000);
  });

  it('reports 0 copied on a second run over the same rows but still upserts', async () => {
    const row = makeRow();
    prodClient.$queryRawUnsafe.mockResolvedValue([row]);

    await copy();
    // Second run: dev already holds the id (pre-check returns it).
    devClient.$queryRawUnsafe.mockResolvedValue([{ id: ROW_ID }]);
    const second = await copy();

    expect(second.copied).toBe(0);
    expect(second.failed).toBe(0);
    expect(devClient.$executeRawUnsafe).toHaveBeenCalledTimes(2);
  });

  it('carries a patched response_message_ids across on re-copy (DO UPDATE)', async () => {
    prodClient.$queryRawUnsafe.mockResolvedValue([
      makeRow({ response_message_ids: ['1111111111111111111'] }),
    ]);
    await copy();

    prodClient.$queryRawUnsafe.mockClear();
    prodClient.$queryRawUnsafe.mockResolvedValue([
      makeRow({ response_message_ids: ['3333333333333333333'] }),
    ]);
    await copy();

    const [secondQuery, ...secondParams] = devClient.$executeRawUnsafe.mock.calls[1];
    expect(secondQuery).toContain('DO UPDATE SET');
    expect(secondQuery).toContain('response_message_ids = EXCLUDED.response_message_ids');
    expect(secondQuery).not.toContain('DO NOTHING');
    expect(secondParams[4]).toEqual(['3333333333333333333']);
    // id and created_at are never in the update set
    expect(secondQuery).not.toContain('id = EXCLUDED.id');
    expect(secondQuery).not.toContain('created_at = EXCLUDED.created_at');
    // No-op rewrites are skipped: the DO UPDATE carries a row-wise
    // IS DISTINCT FROM guard over every updated column (all 11, both sides)
    const UPDATED_COLUMNS = [
      'request_id',
      'trigger_message_id',
      'response_message_ids',
      'personality_id',
      'user_id',
      'guild_id',
      'channel_id',
      'model',
      'provider',
      'duration_ms',
      'data',
    ] as const;
    const existingRow = UPDATED_COLUMNS.map(c => `llm_diagnostic_logs.${c}`).join(', ');
    const excludedRow = UPDATED_COLUMNS.map(c => `EXCLUDED.${c}`).join(', ');
    expect(secondQuery).toContain(`IS DISTINCT FROM`);
    expect(secondQuery).toContain(`WHERE (${existingRow}) IS DISTINCT FROM (${excludedRow})`);
  });

  it('never writes to the prod client', async () => {
    prodClient.$queryRawUnsafe.mockResolvedValue([makeRow()]);
    await copy();

    expect(prodClient.$executeRawUnsafe).not.toHaveBeenCalled();
    expect(prodClient.$executeRaw).not.toHaveBeenCalled();
    expect(devClient.$executeRawUnsafe).toHaveBeenCalledTimes(1);
  });

  it('skips entirely with an INFO line when BOT_OWNER_ID is unset', async () => {
    ownerState.ownerId = undefined;

    const outcome = await copy();

    expect(outcome.copied).toBe(0);
    expect(outcome.failed).toBe(0);
    expect(outcome.infoLines).toEqual([
      'owner prompt-log copy skipped: BOT_OWNER_ID not configured',
    ]);
    expect(prodClient.$queryRawUnsafe).not.toHaveBeenCalled();
    expect(devClient.$executeRawUnsafe).not.toHaveBeenCalled();
  });

  it('keyset-paginates: the second read resumes after the first batch tail', async () => {
    const batch = Array.from({ length: 50 }, (_, i) =>
      makeRow({
        id: `aaaaaaaa-0000-4000-8000-${String(i).padStart(12, '0')}`,
        created_at: new Date(1_700_000_000_000 + i * 1000),
      })
    );
    prodClient.$queryRawUnsafe
      .mockResolvedValueOnce(batch)
      .mockResolvedValueOnce([makeRow({ id: 'aaaaaaaa-0000-4000-8000-000000000099' })]);

    await copy();

    expect(prodClient.$queryRawUnsafe).toHaveBeenCalledTimes(2);
    const [secondQuery, ...secondParams] = prodClient.$queryRawUnsafe.mock.calls[1];
    expect(secondQuery).toContain('(created_at, id) > ($3::timestamptz, $4::uuid)');
    expect(secondParams[2]).toEqual(batch[49].created_at);
    expect(secondParams[3]).toBe(batch[49].id);
  });

  it('counts a per-row upsert failure and continues with the remaining rows', async () => {
    const rows = [makeRow(), makeRow({ id: 'aaaaaaaa-0000-4000-8000-000000000002' })];
    prodClient.$queryRawUnsafe.mockResolvedValue(rows);
    devClient.$executeRawUnsafe
      .mockRejectedValueOnce(new Error('duplicate key value violates unique constraint'))
      .mockResolvedValueOnce(1);

    const outcome = await copy();

    expect(outcome.copied).toBe(1);
    expect(outcome.updated).toBe(0);
    expect(outcome.failed).toBe(1);
    expect(outcome.infoLines).toEqual(['owner prompt-log copy: 1 row(s) copied to dev, 1 failed']);
    expect(devClient.$executeRawUnsafe).toHaveBeenCalledTimes(2);
  });

  it('does not count a failed new-row upsert as copied (copied counts successful upserts)', async () => {
    prodClient.$queryRawUnsafe.mockResolvedValue([makeRow()]);
    devClient.$executeRawUnsafe.mockRejectedValueOnce(new Error('dev write rejected'));

    const outcome = await copy();

    expect(outcome.copied).toBe(0);
    expect(outcome.updated).toBe(0);
    expect(outcome.failed).toBe(1);
    expect(outcome.infoLines).toEqual(['owner prompt-log copy: 1 failed']);
    expect(devClient.$executeRawUnsafe).toHaveBeenCalledTimes(1);
  });

  it('counts a patched re-copy of an existing row as updated (copied 0, updated 1)', async () => {
    prodClient.$queryRawUnsafe.mockResolvedValue([makeRow()]);
    // The dev pre-check already holds the id; the DO UPDATE writes (affected 1).
    devClient.$queryRawUnsafe.mockResolvedValue([{ id: ROW_ID }]);
    devClient.$executeRawUnsafe.mockResolvedValue(1);

    const outcome = await copy();

    expect(outcome.copied).toBe(0);
    expect(outcome.updated).toBe(1);
    expect(outcome.failed).toBe(0);
    expect(outcome.infoLines).toEqual(['owner prompt-log copy: 1 updated']);
    expect(devClient.$executeRawUnsafe).toHaveBeenCalledTimes(1);
  });

  it('counts a guard-skipped unchanged row as neither copied nor updated', async () => {
    prodClient.$queryRawUnsafe.mockResolvedValue([makeRow()]);
    devClient.$queryRawUnsafe.mockResolvedValue([{ id: ROW_ID }]);
    // The IS DISTINCT FROM guard skipped the byte-identical re-copy (affected 0).
    devClient.$executeRawUnsafe.mockResolvedValue(0);

    const outcome = await copy();

    expect(outcome.copied).toBe(0);
    expect(outcome.updated).toBe(0);
    expect(outcome.failed).toBe(0);
    expect(outcome.infoLines).toEqual([]);
    expect(devClient.$executeRawUnsafe).toHaveBeenCalledTimes(1);
  });

  it('emits no info line when the copy matches zero rows', async () => {
    prodClient.$queryRawUnsafe.mockResolvedValue([]);

    const outcome = await copy();

    expect(outcome.copied).toBe(0);
    expect(outcome.updated).toBe(0);
    expect(outcome.failed).toBe(0);
    expect(outcome.infoLines).toEqual([]);
    expect(devClient.$executeRawUnsafe).not.toHaveBeenCalled();
  });

  it('propagates a read failure to the caller (the sync converts it to a warning)', async () => {
    prodClient.$queryRawUnsafe.mockRejectedValue(new Error('prod connection reset'));
    await expect(copy()).rejects.toThrow('prod connection reset');
    expect(devClient.$executeRawUnsafe).not.toHaveBeenCalled();
  });
});
