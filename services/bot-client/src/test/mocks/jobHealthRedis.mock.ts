/**
 * In-memory Redis fake for the job-health records and the alert sentinel:
 * string keys (`GET`, `SET`, `SETEX`, `DEL`) and hashes (`HSET`, `HSETNX`,
 * `HINCRBY`, `HGETALL`). Expiry is not modelled.
 */

import { vi } from 'vitest';
import { createRedisHashFake } from '@tzurot/test-utils/redisHashFake';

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
  const hashFake = createRedisHashFake();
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
    hset: vi.fn(hashFake.hset),
    hsetnx: vi.fn(hashFake.hsetnx),
    hincrby: vi.fn(hashFake.hincrby),
    hgetall: vi.fn(hashFake.hgetall),
  };
  return { redis, store, hashes: hashFake.hashes };
}
