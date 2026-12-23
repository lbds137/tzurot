/**
 * Unit tests for the history row lock: when it queries, and in what order it
 * asks for the rows.
 */

import { describe, it, expect, vi } from 'vitest';
import type { Prisma } from '@tzurot/common-types/services/prisma';
import { lockHistoryRows } from './lockHistoryRows.js';

function client() {
  const queryRaw = vi.fn().mockResolvedValue([]);
  return { queryRaw, tx: { $queryRaw: queryRaw } as unknown as Prisma.TransactionClient };
}

describe('lockHistoryRows', () => {
  it('issues no query for no ids', async () => {
    const { queryRaw, tx } = client();

    await lockHistoryRows(tx, []);

    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('locks the rows of the ids in id order', async () => {
    const { queryRaw, tx } = client();

    await lockHistoryRows(tx, ['id-2', 'id-1']);

    expect(queryRaw).toHaveBeenCalledTimes(1);
    const [strings, ...values] = queryRaw.mock.calls[0] as [TemplateStringsArray, ...unknown[]];
    expect(strings.join('?')).toContain('ORDER BY id FOR UPDATE');
    expect(values).toEqual([['id-2', 'id-1']]);
  });
});
