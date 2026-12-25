import { describe, expect, it } from 'vitest';
import { msToSnowflake, snowflakeToMs } from './snowflakeTime.js';

describe('snowflakeToMs', () => {
  it("reads the example id of Discord's own documentation", () => {
    expect(snowflakeToMs(175928847299117063n)).toBe(Date.parse('2016-04-30T11:18:25.796Z'));
  });

  it('ignores the bits below the timestamp', () => {
    const base = 1000n << 22n;
    expect(snowflakeToMs(base)).toBe(Date.parse('2015-01-01T00:00:01.000Z'));
    expect(snowflakeToMs(base + (1n << 22n) - 1n)).toBe(Date.parse('2015-01-01T00:00:01.000Z'));
  });
});

describe('msToSnowflake', () => {
  it('round-trips at both ends of a millisecond', () => {
    const t = Date.parse('2026-06-15T12:34:56.789Z');
    expect(snowflakeToMs(msToSnowflake(t))).toBe(t);
    expect(snowflakeToMs(msToSnowflake(t + 1) - 1n)).toBe(t);
    expect(snowflakeToMs(msToSnowflake(t + 1))).toBe(t + 1);
  });

  it('returns 0n at the Discord epoch and truncates fractional milliseconds', () => {
    const epoch = 1_420_070_400_000;
    expect(msToSnowflake(epoch)).toBe(0n);
    expect(msToSnowflake(epoch + 5.9)).toBe(5n << 22n);
  });

  it('throws RangeError for timestamps before the Discord epoch or non-finite values', () => {
    expect(() => msToSnowflake(1_420_070_399_999)).toThrow(RangeError);
    expect(() => msToSnowflake(0)).toThrow(RangeError);
    expect(() => msToSnowflake(-1000)).toThrow(RangeError);
    expect(() => msToSnowflake(Number.NaN)).toThrow(RangeError);
    expect(() => msToSnowflake(Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });
});
