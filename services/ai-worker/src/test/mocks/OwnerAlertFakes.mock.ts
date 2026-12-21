/**
 * In-memory Redis and BullMQ-queue fakes for the owner-alert publisher.
 *
 * The Redis fake honors `SET key value EX seconds NX` (null when the key
 * exists) and `DEL`; the queue fake records every `add` call.
 */

import { vi } from 'vitest';

export interface AddedJob {
  name: string;
  data: unknown;
  opts: unknown;
}

export function createFakeOwnerAlertRedis(): {
  redis: { set: ReturnType<typeof vi.fn>; del: ReturnType<typeof vi.fn> };
  store: Map<string, string>;
} {
  const store = new Map<string, string>();
  const redis = {
    set: vi.fn((key: string, value: string, ...args: unknown[]) => {
      if (args.includes('NX') && store.has(key)) {
        return Promise.resolve(null);
      }
      store.set(key, value);
      return Promise.resolve('OK');
    }),
    del: vi.fn((key: string) => Promise.resolve(store.delete(key) ? 1 : 0)),
  };
  return { redis, store };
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
