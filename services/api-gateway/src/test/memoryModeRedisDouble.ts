/**
 * In-process Redis double for the memory-mode session keys.
 *
 * A stateful store: a MULTI applies all of its commands in one synchronous
 * step at exec(), and an MGET answers every key from one snapshot. A get()
 * takes its snapshot and then yields once, so a test can land a write between
 * two separate reads. Expiries follow Date.now(), so fake timers control them.
 */

import type { Redis } from 'ioredis';

export interface MemoryModeRedisDouble {
  /** The Redis client the code under test receives. */
  redis: Redis;
  /** The stored value for a key, or null when absent or expired. */
  peek(key: string): string | null;
  /** Write a raw value with no expiry, for unreadable-value cases. */
  seed(key: string, value: string): void;
  /** Make the next exec(): 'error' fails the second command, 'null' resolves null. */
  failNextExec(mode: 'error' | 'null'): void;
  /** Call counts, for asserting one MGET per read. */
  readonly calls: { mget: number; get: number };
}

type ExecFailure = 'error' | 'null' | null;

/** The chainable MULTI surface the store uses: queue set/setex/del, then exec. */
interface FakeMulti {
  set(key: string, value: string, ...rest: unknown[]): FakeMulti;
  setex(key: string, seconds: number, value: string): FakeMulti;
  del(...keys: string[]): FakeMulti;
  exec(): Promise<unknown[] | null>;
}

/** Expiry from a SET tail: `PXAT <ms>` gives an absolute time, anything else none. */
function expiryFrom(args: unknown[]): number | null {
  return args[0] === 'PXAT' ? Number(args[1]) : null;
}

/** Delete each key from the backing map, returning how many existed. */
function deleteKeys(
  store: Map<string, { value: string; expiresAtMs: number | null }>,
  keys: string[]
): number {
  return keys.reduce((count, key) => (store.delete(key) ? count + 1 : count), 0);
}

/** Build a chainable FakeMulti bound to the backing store mutators. */
function createFakeMulti(
  write: (key: string, value: string, expiresAtMs: number | null) => void,
  removeAll: (keys: string[]) => number,
  consumeFailure: () => ExecFailure
): FakeMulti {
  const ops: (() => unknown)[] = [];
  const tx: FakeMulti = {
    set(key: string, value: string, ...rest: unknown[]): FakeMulti {
      ops.push(() => {
        write(key, value, expiryFrom(rest));
        return 'OK';
      });
      return tx;
    },
    setex(key: string, seconds: number, value: string): FakeMulti {
      ops.push(() => {
        write(key, value, Date.now() + seconds * 1000);
        return 'OK';
      });
      return tx;
    },
    del(...keys: string[]): FakeMulti {
      ops.push(() => removeAll(keys));
      return tx;
    },
    exec(): Promise<unknown[] | null> {
      const mode = consumeFailure();
      if (mode === 'null') {
        return Promise.resolve(null);
      }
      const injectError = mode === 'error';
      return Promise.resolve(
        ops.map((op, index) =>
          injectError && index === 1
            ? [new Error('ERR injected per-command failure'), null]
            : [null, op()]
        )
      );
    },
  };
  return tx;
}

export function createMemoryModeRedisDouble(): MemoryModeRedisDouble {
  const store = new Map<string, { value: string; expiresAtMs: number | null }>();
  const calls = { mget: 0, get: 0 };
  let failure: ExecFailure = null;

  const live = (key: string): string | null => {
    const entry = store.get(key);
    if (entry === undefined) {
      return null;
    }
    if (entry.expiresAtMs !== null && entry.expiresAtMs <= Date.now()) {
      store.delete(key);
      return null;
    }
    return entry.value;
  };

  /** An expiry already in the past leaves no key, as Redis does. */
  const write = (key: string, value: string, expiresAtMs: number | null): void => {
    if (expiresAtMs !== null && expiresAtMs <= Date.now()) {
      store.delete(key);
      return;
    }
    store.set(key, { value, expiresAtMs });
  };

  const removeAll = (keys: string[]): number => deleteKeys(store, keys);
  const consumeFailure = (): ExecFailure => {
    const mode = failure;
    failure = null;
    return mode;
  };
  const multi = (): FakeMulti => createFakeMulti(write, removeAll, consumeFailure);

  const redis = {
    async get(key: string): Promise<string | null> {
      calls.get += 1;
      const value = live(key);
      await Promise.resolve();
      return value;
    },
    mget(...args: unknown[]): Promise<(string | null)[]> {
      calls.mget += 1;
      const keys = (Array.isArray(args[0]) ? args[0] : args) as string[];
      return Promise.resolve(keys.map(key => live(key)));
    },
    set(key: string, value: string, ...rest: unknown[]): Promise<string> {
      write(key, value, expiryFrom(rest));
      return Promise.resolve('OK');
    },
    setex(key: string, seconds: number, value: string): Promise<string> {
      write(key, value, Date.now() + seconds * 1000);
      return Promise.resolve('OK');
    },
    del(...keys: string[]): Promise<number> {
      return Promise.resolve(removeAll(keys));
    },
    scan(_cursor: string, _match: string, pattern: string): Promise<[string, string[]]> {
      const prefix = pattern.replace(/\*$/, '');
      const keys = [...store.keys()].filter(key => key.startsWith(prefix) && live(key) !== null);
      return Promise.resolve(['0', keys]);
    },
    eval(_script: string, _numKeys: number, key: string, expectedValue: string): Promise<number> {
      return Promise.resolve(live(key) === expectedValue && store.delete(key) ? 1 : 0);
    },
    multi,
  } as unknown as Redis;

  return {
    redis,
    peek: key => live(key),
    seed: (key, value) => {
      write(key, value, null);
    },
    failNextExec: mode => {
      failure = mode;
    },
    calls,
  };
}
