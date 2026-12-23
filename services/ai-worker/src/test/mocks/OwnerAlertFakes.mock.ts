/**
 * In-memory Redis and BullMQ-queue fakes for the owner-alert publisher and the
 * scheduled-job health records.
 *
 * The Redis fake honors `SET key value EX seconds NX` (null when the key
 * exists), `DEL`, and the hash commands `HSET`, `HSETNX`, `HINCRBY` and
 * `HGETALL`; the queue fake records every `add` call.
 */

import { vi } from 'vitest';

export interface AddedJob {
  name: string;
  data: unknown;
  opts: unknown;
}

type FakeFn = ReturnType<typeof vi.fn>;

export function createFakeOwnerAlertRedis(): {
  redis: Record<'set' | 'del' | 'hset' | 'hsetnx' | 'hincrby' | 'hgetall', FakeFn>;
  store: Map<string, string>;
  hashes: Map<string, Record<string, string>>;
} {
  const store = new Map<string, string>();
  const hashes = new Map<string, Record<string, string>>();
  const hashAt = (key: string): Record<string, string> => {
    const hash = hashes.get(key) ?? {};
    hashes.set(key, hash);
    return hash;
  };
  const redis = {
    set: vi.fn((key: string, value: string, ...args: unknown[]) => {
      if (args.includes('NX') && store.has(key)) {
        return Promise.resolve(null);
      }
      store.set(key, value);
      return Promise.resolve('OK');
    }),
    del: vi.fn((key: string) => Promise.resolve(store.delete(key) ? 1 : 0)),
    hset: vi.fn((key: string, values: Record<string, string>) => {
      Object.assign(hashAt(key), values);
      return Promise.resolve(Object.keys(values).length);
    }),
    hsetnx: vi.fn((key: string, field: string, value: string) => {
      const hash = hashAt(key);
      if (field in hash) {
        return Promise.resolve(0);
      }
      hash[field] = value;
      return Promise.resolve(1);
    }),
    hincrby: vi.fn((key: string, field: string, by: number) => {
      const hash = hashAt(key);
      const next = Number(hash[field] ?? 0) + by;
      hash[field] = String(next);
      return Promise.resolve(next);
    }),
    hgetall: vi.fn((key: string) => Promise.resolve({ ...hashAt(key) })),
  };
  return { redis, store, hashes };
}

export function createFakeOwnerAlertQueue(): {
  queue: { add: ReturnType<typeof vi.fn> };
  added: AddedJob[];
} {
  const added: AddedJob[] = [];
  const queue = {
    add: vi.fn((name: string, data: unknown, opts: unknown) => {
      added.push({ name, data, opts });
      return Promise.resolve({ id: 'fake-job' });
    }),
  };
  return { queue, added };
}
