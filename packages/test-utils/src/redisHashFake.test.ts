import { describe, it, expect } from 'vitest';
import { createRedisHashFake } from './redisHashFake.js';

describe('createRedisHashFake', () => {
  it('hset writes every field and returns the count of fields it was given', async () => {
    const fake = createRedisHashFake();

    await expect(fake.hset('h', { a: '1', b: '2' })).resolves.toBe(2);

    expect(fake.hashes.get('h')).toEqual({ a: '1', b: '2' });
  });

  it('hsetnx sets an absent field and leaves an existing one alone', async () => {
    const fake = createRedisHashFake();

    await expect(fake.hsetnx('h', 'f', 'first')).resolves.toBe(1);
    await expect(fake.hsetnx('h', 'f', 'second')).resolves.toBe(0);

    expect(fake.hashes.get('h')).toEqual({ f: 'first' });
  });

  it('hincrby starts an absent field at zero and accumulates', async () => {
    const fake = createRedisHashFake();

    await expect(fake.hincrby('h', 'n', 1)).resolves.toBe(1);
    await expect(fake.hincrby('h', 'n', 4)).resolves.toBe(5);

    expect(fake.hashes.get('h')).toEqual({ n: '5' });
  });

  it('hgetall returns a copy, so mutating it leaves the stored hash alone', async () => {
    const fake = createRedisHashFake();
    await fake.hset('h', { a: '1' });

    const read = await fake.hgetall('h');
    read.a = 'changed';

    expect(fake.hashes.get('h')).toEqual({ a: '1' });
  });

  it('keeps separate hashes per key, and an unknown key reads as empty', async () => {
    const fake = createRedisHashFake();
    await fake.hset('one', { a: '1' });

    await expect(fake.hgetall('two')).resolves.toEqual({});
    expect(fake.hashes.get('one')).toEqual({ a: '1' });
  });
});
