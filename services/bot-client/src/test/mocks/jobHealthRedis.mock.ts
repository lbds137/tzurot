/**
 * In-memory Redis fake for the job-health records and the alert sentinel:
 * string keys (`GET`, `SET`, `SETEX`, `DEL`) and hashes (`HSET`, `HSETNX`,
 * `HINCRBY`, `HGETALL`). Expiry is not modelled.
 */

import { vi } from 'vitest';

type FakeFn = ReturnType<typeof vi.fn>;

export function createFakeJobHealthRedis(): {
  redis: Record<
    'get' | 'set' | 'setex' | 'del' | 'hset' | 'hsetnx' | 'hincrby' | 'hgetall',
    FakeFn
  >;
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
    get: vi.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
    set: vi.fn((key: string, value: string) => {
      store.set(key, value);
      return Promise.resolve('OK');
    }),
    setex: vi.fn((key: string, _seconds: number, value: string) => {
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
