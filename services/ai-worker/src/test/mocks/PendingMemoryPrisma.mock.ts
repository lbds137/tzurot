/**
 * In-memory fake of the `pendingMemory` Prisma delegate.
 *
 * Unlike a bare `vi.fn()`, it FILTERS its rows by the `where` object it is
 * given, so a test goes red when a where clause is mutated. Supports the
 * operators the pending-memory queries use (`gte`/`gt`/`lt`/`lte`/`in`,
 * `OR`, plain equality) and throws on anything else rather than silently
 * matching.
 */

import { vi } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';

export interface FakePendingRow {
  id: string;
  text: string;
  metadata: unknown;
  attempts: number;
  createdAt: Date;
  lastAttemptAt: Date | null;
  error: string | null;
}

type Where = Record<string, unknown>;

function compare(actual: unknown, op: string, expected: unknown): boolean {
  if (op === 'in') {
    return (expected as unknown[]).includes(actual);
  }
  if (actual === null || actual === undefined) {
    return false;
  }
  const a = actual instanceof Date ? actual.getTime() : (actual as number);
  const e = expected instanceof Date ? expected.getTime() : (expected as number);
  switch (op) {
    case 'gte':
      return a >= e;
    case 'gt':
      return a > e;
    case 'lte':
      return a <= e;
    case 'lt':
      return a < e;
    default:
      throw new Error(`Unsupported where operator: ${op}`);
  }
}

function isOperatorObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !(value instanceof Date);
}

export function matchesWhere(row: FakePendingRow, where: Where): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (key === 'OR') {
      return (condition as Where[]).some(branch => matchesWhere(row, branch));
    }
    const actual = (row as unknown as Record<string, unknown>)[key];
    if (isOperatorObject(condition)) {
      return Object.entries(condition).every(([op, expected]) => compare(actual, op, expected));
    }
    return actual === condition;
  });
}

export function createFakePendingMemoryPrisma(initialRows: FakePendingRow[]): {
  prisma: PrismaClient;
  rows: FakePendingRow[];
  delegate: {
    findMany: ReturnType<typeof vi.fn>;
    deleteMany: ReturnType<typeof vi.fn>;
    count: ReturnType<typeof vi.fn>;
    aggregate: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
    groupBy: ReturnType<typeof vi.fn>;
  };
} {
  const rows = [...initialRows];
  const filtered = (where: Where | undefined): FakePendingRow[] =>
    rows.filter(row => where === undefined || matchesWhere(row, where));
  const byId = (id: string): FakePendingRow => {
    const found = rows.find(row => row.id === id);
    if (found === undefined) {
      throw new Error(`No pending row ${id}`);
    }
    return found;
  };

  const delegate = {
    findMany: vi.fn((args: { where?: Where; select?: Record<string, boolean>; take?: number }) => {
      const matched = filtered(args.where).sort(
        (a, b) => a.createdAt.getTime() - b.createdAt.getTime()
      );
      const taken = args.take === undefined ? matched : matched.slice(0, args.take);
      const select = args.select;
      if (select === undefined) {
        return Promise.resolve(taken);
      }
      return Promise.resolve(
        taken.map(row =>
          Object.fromEntries(
            Object.keys(select).map(key => [key, (row as unknown as Record<string, unknown>)[key]])
          )
        )
      );
    }),
    deleteMany: vi.fn((args: { where: Where }) => {
      const doomed = filtered(args.where);
      for (const row of doomed) {
        rows.splice(rows.indexOf(row), 1);
      }
      return Promise.resolve({ count: doomed.length });
    }),
    count: vi.fn((args: { where?: Where }) => Promise.resolve(filtered(args.where).length)),
    aggregate: vi.fn((args: { where?: Where }) => {
      const times = filtered(args.where).map(row => row.createdAt.getTime());
      return Promise.resolve({
        _min: { createdAt: times.length > 0 ? new Date(Math.min(...times)) : null },
      });
    }),
    update: vi.fn((args: { where: { id: string }; data: Partial<FakePendingRow> }) =>
      Promise.resolve(Object.assign(byId(args.where.id), args.data))
    ),
    updateMany: vi.fn((args: { where: Where; data: Partial<FakePendingRow> }) => {
      const matched = filtered(args.where);
      for (const row of matched) {
        Object.assign(row, args.data);
      }
      return Promise.resolve({ count: matched.length });
    }),
    delete: vi.fn((args: { where: { id: string } }) => {
      const row = byId(args.where.id);
      rows.splice(rows.indexOf(row), 1);
      return Promise.resolve(row);
    }),
    groupBy: vi.fn(() => {
      const counts = new Map<number, number>();
      for (const row of rows) {
        counts.set(row.attempts, (counts.get(row.attempts) ?? 0) + 1);
      }
      return Promise.resolve(
        [...counts].map(([attempts, all]) => ({ attempts, _count: { _all: all } }))
      );
    }),
  };

  return {
    prisma: {
      persona: { findUnique: vi.fn().mockResolvedValue({ id: 'persona-123' }) },
      pendingMemory: delegate,
      $disconnect: vi.fn(),
    } as unknown as PrismaClient,
    rows,
    delegate,
  };
}
