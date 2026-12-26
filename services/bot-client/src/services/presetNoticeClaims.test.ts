/**
 * Unit tests for in-process preset-change notice claiming.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { PRESET_NOTICE_CLAIM_LIMITS, PresetNoticeClaims } from './presetNoticeClaims.js';

describe('PresetNoticeClaims', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('claims unseen ids and refuses a second claim for the same ids', () => {
    const claims = new PresetNoticeClaims();

    expect(claims.claim(['id-1', 'id-2'])).toBe(true);
    expect(claims.claim(['id-1', 'id-2'])).toBe(false);
    expect(claims.claim(['id-1'])).toBe(false);
    expect(claims.claim(['id-2'])).toBe(false);
  });

  it('claims nothing new on partial overlap so the unseen id can still be claimed later', () => {
    const claims = new PresetNoticeClaims();

    expect(claims.claim(['id-1'])).toBe(true);
    expect(claims.claim(['id-1', 'id-2'])).toBe(false);
    expect(claims.claim(['id-2', 'id-1'])).toBe(false);

    // id-2 was not claimed by the failed overlapping calls.
    expect(claims.claim(['id-2'])).toBe(true);
  });

  it('allows reclaiming ids after release', () => {
    const claims = new PresetNoticeClaims();

    expect(claims.claim(['id-1', 'id-2'])).toBe(true);
    claims.release(['id-1', 'id-2']);

    expect(claims.claim(['id-1', 'id-2'])).toBe(true);
  });

  it('expires claims once the TTL elapses via the injected clock', () => {
    vi.useFakeTimers();
    let clock = 10_000;
    const claims = new PresetNoticeClaims({ now: () => clock });

    expect(claims.claim(['id-1'])).toBe(true);

    // Advance 1ms of fake timers after each clock step so lru-cache's 1ms
    // ttlResolution cache refreshes its reading of `now()`.
    clock += PRESET_NOTICE_CLAIM_LIMITS.TTL_MS - 1;
    vi.advanceTimersByTime(1);
    expect(claims.claim(['id-1'])).toBe(false);

    clock += 2;
    vi.advanceTimersByTime(1);
    expect(claims.claim(['id-1'])).toBe(true);
  });
});
