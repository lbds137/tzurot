import { describe, it, expect } from 'vitest';
import {
  collateChunksForSync,
  contentsDiffer,
  getNewestObservedSnowflake,
  getOldestObservedSnowflake,
  getOldestObservedTimestamp,
  isWithinObservedSpan,
  snowflakeAtTimestamp,
  type ObservedSyncMessage,
} from './conversationSyncDiff.js';

describe('snowflakeAtTimestamp', () => {
  it('round-trips: the embedded timestamp equals the input millisecond', () => {
    const ms = Date.UTC(2026, 5, 4, 12, 0, 0, 123);
    const id = snowflakeAtTimestamp(ms);
    expect((BigInt(id) >> 22n) + 1420070400000n).toBe(BigInt(ms));
  });

  it('returns the Discord epoch as zero', () => {
    expect(snowflakeAtTimestamp(1420070400000)).toBe('0');
  });

  it('matches a known value (one ms after the epoch is 1 << 22)', () => {
    expect(snowflakeAtTimestamp(1420070400001)).toBe('4194304');
  });

  it('orders by time', () => {
    expect(BigInt(snowflakeAtTimestamp(1_800_000_000_001))).toBeGreaterThan(
      BigInt(snowflakeAtTimestamp(1_800_000_000_000))
    );
  });
});

describe('collateChunksForSync', () => {
  const dbMsg = { discordMessageId: ['d1', 'd2'], content: 'part one part two' };

  it('collates chunks in the order of the DB discordMessageId array', () => {
    // Pass chunks out of order — collation must restore d1 → d2
    const result = collateChunksForSync('db-1', dbMsg, [
      { id: 'd2', content: ' part two' },
      { id: 'd1', content: 'part one' },
    ]);
    expect(result).toBe('part one part two');
  });

  it('does not mutate the caller-provided chunk array order', () => {
    const chunks = [
      { id: 'd2', content: ' part two' },
      { id: 'd1', content: 'part one' },
    ];
    collateChunksForSync('db-1', dbMsg, chunks);
    expect(chunks[0].id).toBe('d2');
  });

  it('returns null when chunks are missing (partial Discord fetch)', () => {
    const result = collateChunksForSync('db-1', dbMsg, [{ id: 'd1', content: 'part one' }]);
    expect(result).toBeNull();
  });

  it('strips the DM display-name prefix before comparison', () => {
    const result = collateChunksForSync(
      'db-1',
      { discordMessageId: ['d1'], content: 'hello there' },
      [{ id: 'd1', content: '**Lila:** hello there' }]
    );
    expect(result).toBe('hello there');
  });

  it('returns null when stripping shrinks content by more than 80%', () => {
    const longDbContent = 'x'.repeat(100);
    const result = collateChunksForSync(
      'db-1',
      { discordMessageId: ['d1'], content: longDbContent },
      [{ id: 'd1', content: '**Lila:** tiny' }]
    );
    expect(result).toBeNull();
  });
});

describe('contentsDiffer', () => {
  it('returns false for identical content', () => {
    expect(contentsDiffer('same', 'same')).toBe(false);
  });

  it('returns false when Discord content is empty but DB has content (voice transcripts)', () => {
    expect(contentsDiffer('', 'transcribed words')).toBe(false);
  });

  it('returns false when DB content only adds a [Name]: prefix', () => {
    expect(contentsDiffer('hello', '[Lila]: hello')).toBe(false);
  });

  it('returns true for genuinely different content', () => {
    expect(contentsDiffer('edited words', 'original words')).toBe(true);
  });

  it('returns true when prefixed DB content differs beyond the prefix', () => {
    expect(contentsDiffer('edited', '[Lila]: original')).toBe(true);
  });
});

describe('getOldestObservedTimestamp', () => {
  const msg = (id: string, iso: string): ObservedSyncMessage => ({
    id,
    content: '',
    createdAt: new Date(iso),
  });

  it('returns the oldest timestamp', () => {
    const oldest = getOldestObservedTimestamp([
      msg('a', '2026-06-02T00:00:00Z'),
      msg('b', '2026-06-01T00:00:00Z'),
      msg('c', '2026-06-03T00:00:00Z'),
    ]);
    expect(oldest?.toISOString()).toBe('2026-06-01T00:00:00.000Z');
  });

  it('returns null for an empty list', () => {
    expect(getOldestObservedTimestamp([])).toBeNull();
  });
});

describe('getNewestObservedSnowflake', () => {
  const msg = (id: string): ObservedSyncMessage => ({
    id,
    content: '',
    createdAt: new Date('2026-06-01T00:00:00Z'),
  });

  it('returns the largest observed snowflake', () => {
    const newest = getNewestObservedSnowflake([
      msg('111111111111111111'),
      msg('333333333333333333'),
      msg('222222222222222222'),
    ]);
    expect(newest).toBe(333333333333333333n);
  });

  it('compares numerically, not lexically', () => {
    const newest = getNewestObservedSnowflake([
      msg('99999999999999999'),
      msg('100000000000000000'),
    ]);
    expect(newest).toBe(100000000000000000n);
  });

  it('ignores ids that are not snowflakes', () => {
    const newest = getNewestObservedSnowflake([msg('not-an-id'), msg('111111111111111111')]);
    expect(newest).toBe(111111111111111111n);
  });

  it('returns null for an empty list', () => {
    expect(getNewestObservedSnowflake([])).toBeNull();
  });

  it('returns null when no id parses', () => {
    expect(getNewestObservedSnowflake([msg('abc'), msg('12')])).toBeNull();
  });
});

describe('getOldestObservedSnowflake', () => {
  const msg = (id: string): ObservedSyncMessage => ({
    id,
    content: '',
    createdAt: new Date('2026-06-01T00:00:00Z'),
  });

  it('returns the smallest observed snowflake', () => {
    const oldest = getOldestObservedSnowflake([
      msg('333333333333333333'),
      msg('111111111111111111'),
      msg('222222222222222222'),
    ]);
    expect(oldest).toBe(111111111111111111n);
  });

  it('compares numerically, not lexically', () => {
    const oldest = getOldestObservedSnowflake([
      msg('100000000000000000'),
      msg('99999999999999999'),
    ]);
    expect(oldest).toBe(99999999999999999n);
  });

  it('ignores ids that are not snowflakes', () => {
    const oldest = getOldestObservedSnowflake([msg('not-an-id'), msg('111111111111111111')]);
    expect(oldest).toBe(111111111111111111n);
  });

  it('returns null for an empty list or when no id parses', () => {
    expect(getOldestObservedSnowflake([])).toBeNull();
    expect(getOldestObservedSnowflake([msg('abc'), msg('12')])).toBeNull();
  });
});

describe('isWithinObservedSpan', () => {
  const span = { lower: 100000000000000000n, upper: 200000000000000000n };
  const upperOnly = { lower: 0n, upper: 200000000000000000n };

  it('is true for an id equal to the newest observed', () => {
    expect(isWithinObservedSpan(['200000000000000000'], upperOnly)).toBe(true);
    expect(isWithinObservedSpan(['200000000000000000'], span)).toBe(true);
  });

  it('is false for an id greater than the newest observed', () => {
    expect(isWithinObservedSpan(['200000000000000001'], upperOnly)).toBe(false);
    expect(isWithinObservedSpan(['200000000000000001'], span)).toBe(false);
  });

  it('is true when only one of several ids is within the span', () => {
    expect(isWithinObservedSpan(['300000000000000000', '100000000000000000'], upperOnly)).toBe(
      true
    );
  });

  it('is true for an id equal to the oldest observed (lower edge inclusive)', () => {
    expect(isWithinObservedSpan(['100000000000000000'], span)).toBe(true);
  });

  it('is false for an id below the oldest observed', () => {
    expect(isWithinObservedSpan(['99999999999999999'], span)).toBe(false);
  });

  it('is true when one id is below the span and another is inside it', () => {
    expect(isWithinObservedSpan(['99999999999999999', '150000000000000000'], span)).toBe(true);
  });

  it('requires the same id to satisfy both edges', () => {
    expect(isWithinObservedSpan(['99999999999999999', '300000000000000000'], span)).toBe(false);
  });

  it('is false for ids that are not snowflakes', () => {
    expect(isWithinObservedSpan(['legacy-id', '12'], upperOnly)).toBe(false);
  });

  it('is false for an empty id list', () => {
    expect(isWithinObservedSpan([], upperOnly)).toBe(false);
  });
});
