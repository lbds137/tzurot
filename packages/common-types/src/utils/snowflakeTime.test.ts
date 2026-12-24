import { describe, expect, it } from 'vitest';
import { snowflakeToMs } from './snowflakeTime.js';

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
