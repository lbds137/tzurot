/**
 * In-memory Redis hash fake: `HSET`, `HSETNX`, `HINCRBY` and `HGETALL` over a
 * shared `hashes` map.
 *
 * The functions are plain typed closures with no vitest import. A caller that
 * needs to inject a rejection wraps each one in `vi.fn(...)` and spreads the
 * result into its own Redis double alongside its string-key commands.
 * Pinned by `redisHashFake.test.ts`.
 */

export interface RedisHashFake {
  /** Every hash written so far, keyed by Redis key */
  hashes: Map<string, Record<string, string>>;
  hset: (key: string, values: Record<string, string>) => Promise<number>;
  hsetnx: (key: string, field: string, value: string) => Promise<number>;
  hincrby: (key: string, field: string, by: number) => Promise<number>;
  hgetall: (key: string) => Promise<Record<string, string>>;
}

export function createRedisHashFake(): RedisHashFake {
  const hashes = new Map<string, Record<string, string>>();
  const hashAt = (key: string): Record<string, string> => {
    const hash = hashes.get(key) ?? {};
    hashes.set(key, hash);
    return hash;
  };
  return {
    hashes,
    hset: (key, values) => {
      Object.assign(hashAt(key), values);
      return Promise.resolve(Object.keys(values).length);
    },
    hsetnx: (key, field, value) => {
      const hash = hashAt(key);
      if (field in hash) {
        return Promise.resolve(0);
      }
      hash[field] = value;
      return Promise.resolve(1);
    },
    hincrby: (key, field, by) => {
      const hash = hashAt(key);
      const next = Number(hash[field] ?? 0) + by;
      hash[field] = String(next);
      return Promise.resolve(next);
    },
    hgetall: key => Promise.resolve({ ...hashAt(key) }),
  };
}
