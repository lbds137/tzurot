/**
 * Unit tests for the deleted-turn guard: when it queries, and how it reads the rows.
 */

import { describe, it, expect, vi } from 'vitest';
import type { Prisma } from '@tzurot/common-types/services/prisma';
import { isTurnDeleted } from './deletedTurnGuard.js';

const TURN = { personaId: 'persona-1', personalityId: 'personality-1' };

function client(rows: { id: string; deleted_at: Date | null }[] = []) {
  const queryRaw = vi.fn().mockResolvedValue(rows);
  return { queryRaw, tx: { $queryRaw: queryRaw } as unknown as Prisma.TransactionClient };
}

const DEAD = { id: 'row-1', deleted_at: new Date('2026-01-01T00:00:00Z') };
const LIVE = { id: 'row-2', deleted_at: null };

describe('isTurnDeleted', () => {
  it('returns false without a query when there are no message ids', async () => {
    const { queryRaw, tx } = client([DEAD]);

    const deleted = await isTurnDeleted(tx, { ...TURN, messageIds: [] });

    expect(deleted).toBe(false);
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('drops empty ids, and returns false without a query when none is left', async () => {
    const { queryRaw, tx } = client([DEAD]);

    const deleted = await isTurnDeleted(tx, { ...TURN, messageIds: ['', ''] });

    expect(deleted).toBe(false);
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('returns false when no row matches: no row is not a deletion', async () => {
    const { tx } = client([]);

    expect(await isTurnDeleted(tx, { ...TURN, messageIds: ['msg-1'] })).toBe(false);
  });

  it('returns true when every matching row is soft-deleted', async () => {
    const { tx } = client([DEAD, { ...DEAD, id: 'row-3' }]);

    expect(await isTurnDeleted(tx, { ...TURN, messageIds: ['msg-1'] })).toBe(true);
  });

  it('returns false when one live row sits beside a dead one', async () => {
    const { tx } = client([DEAD, LIVE]);

    expect(await isTurnDeleted(tx, { ...TURN, messageIds: ['msg-1'] })).toBe(false);
  });

  it('passes the persona, personality and ids to the query, and reads deleted_at', async () => {
    const { queryRaw, tx } = client([DEAD]);

    await isTurnDeleted(tx, { ...TURN, messageIds: ['msg-1', 'msg-2'] });

    expect(queryRaw).toHaveBeenCalledTimes(1);
    const [strings, ...values] = queryRaw.mock.calls[0] as [TemplateStringsArray, ...unknown[]];
    const sql = strings.join('?');
    expect(sql).toContain('deleted_at');
    expect(sql).toContain('FOR SHARE');
    expect(sql).not.toMatch(/WHERE[^]*deleted_at/);
    expect(values).toEqual(['persona-1', 'personality-1', ['msg-1', 'msg-2']]);
  });

  it('rejects when the database errors', async () => {
    const queryRaw = vi.fn().mockRejectedValue(new Error('connection lost'));
    const tx = { $queryRaw: queryRaw } as unknown as Prisma.TransactionClient;

    await expect(isTurnDeleted(tx, { ...TURN, messageIds: ['msg-1'] })).rejects.toThrow(
      'connection lost'
    );
  });
});
