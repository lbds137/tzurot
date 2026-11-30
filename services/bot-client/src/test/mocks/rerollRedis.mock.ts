/**
 * Shared stateful Redis fake for the reroll guard, inflight and recovery tests.
 *
 * Imports only `vitest` and an `ioredis` type so a test's `vi.mock` calls can
 * never target anything this file loads.
 */

import { type Mock, vi } from 'vitest';
import type { Redis } from 'ioredis';

/** The spied commands, exposed so tests can inspect calls or override one response. */
export interface StatefulRerollRedisMocks {
  set: Mock;
  get: Mock;
  del: Mock;
  keys: Mock;
  scan: Mock;
  multi: Mock;
}

/**
 * A Redis whose MULTI runs its queued commands against one shared map with no
 * interleaving, like the real one (the shape the reroll guard's atomic take
 * depends on), plus a paged SCAN over key prefixes. SET honours NX.
 */
export function createStatefulRerollRedis(
  initial: Record<string, string> = {},
  scanPageSize = 100
): { redis: Redis; store: Map<string, string>; mocks: StatefulRerollRedisMocks } {
  const store = new Map(Object.entries(initial));
  const mocks: StatefulRerollRedisMocks = {
    set: vi.fn((key: string, value: string, ...flags: unknown[]) => {
      if (flags.includes('NX') && store.has(key)) {
        return Promise.resolve(null);
      }
      store.set(key, value);
      return Promise.resolve('OK');
    }),
    get: vi.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
    del: vi.fn((key: string) => Promise.resolve(store.delete(key) ? 1 : 0)),
    keys: vi.fn(),
    scan: vi.fn((cursor: string, _match: string, pattern: string) => {
      const star = pattern.indexOf('*');
      const prefix = star === -1 ? pattern : pattern.slice(0, star);
      const all = [...store.keys()].filter(key => key.startsWith(prefix));
      const start = Number(cursor);
      const page = all.slice(start, start + scanPageSize);
      const next = start + scanPageSize >= all.length ? '0' : String(start + scanPageSize);
      return Promise.resolve([next, page]);
    }),
    multi: vi.fn(() => {
      const queued: (() => unknown)[] = [];
      const chain = {
        get: (key: string) => {
          queued.push(() => store.get(key) ?? null);
          return chain;
        },
        del: (key: string) => {
          queued.push(() => (store.delete(key) ? 1 : 0));
          return chain;
        },
        exec: () => Promise.resolve(queued.map(run => [null, run()])),
      };
      return chain;
    }),
  };
  return { redis: mocks as unknown as Redis, store, mocks };
}
