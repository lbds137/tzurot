/**
 * Unit tests for in-process timed privacy-mode ended notice claiming.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import type { ModeEndedMarkerRef } from '@tzurot/common-types/types/memory-modes';
import { MODE_ENDED_CLAIM_LIMITS, ModeEndedClaims } from './modeEndedClaims.js';

const CHAR_MARKER: ModeEndedMarkerRef = {
  target: '550e8400-e29b-41d4-a716-446655440002',
  switchName: 'incognito',
  endsAt: '2026-12-27T12:00:00.000Z',
};

const OTHER_CHAR_MARKER: ModeEndedMarkerRef = {
  target: '660e8400-e29b-41d4-a716-446655440002',
  switchName: 'fresh',
  endsAt: '2026-12-27T12:01:00.000Z',
};

const ALL_MARKER: ModeEndedMarkerRef = {
  target: 'all',
  switchName: 'incognito',
  endsAt: '2026-12-27T12:02:00.000Z',
};

describe('ModeEndedClaims', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('claims unseen marker versions and refuses duplicates for the same user', () => {
    const claims = new ModeEndedClaims();

    expect(claims.claim('u1', [CHAR_MARKER, ALL_MARKER])).toBe(true);
    expect(claims.claim('u1', [CHAR_MARKER, ALL_MARKER])).toBe(false);
    expect(claims.claim('u1', [ALL_MARKER])).toBe(false);
    // Different user is independent.
    expect(claims.claim('u2', [CHAR_MARKER, ALL_MARKER])).toBe(true);
  });

  it('claims distinct character markers independently', () => {
    const claims = new ModeEndedClaims();

    expect(claims.claim('u1', [CHAR_MARKER])).toBe(true);
    expect(claims.claim('u1', [OTHER_CHAR_MARKER])).toBe(true);
  });

  it('claims nothing new on partial overlap so the unseen marker remains claimable', () => {
    const claims = new ModeEndedClaims();

    expect(claims.claim('u1', [CHAR_MARKER])).toBe(true);
    expect(claims.claim('u1', [CHAR_MARKER, ALL_MARKER])).toBe(false);
    expect(claims.claim('u1', [ALL_MARKER])).toBe(true);
  });

  it('treats a newer endsAt version for the same target/switch as distinct', () => {
    const claims = new ModeEndedClaims();
    const newer: ModeEndedMarkerRef = { ...CHAR_MARKER, endsAt: '2026-12-27T13:00:00.000Z' };

    expect(claims.claim('u1', [CHAR_MARKER])).toBe(true);
    expect(claims.claim('u1', [newer])).toBe(true);
  });

  it('allows reclaiming markers after release', () => {
    const claims = new ModeEndedClaims();

    expect(claims.claim('u1', [CHAR_MARKER, ALL_MARKER])).toBe(true);
    claims.release('u1', [CHAR_MARKER, ALL_MARKER]);

    expect(claims.claim('u1', [CHAR_MARKER, ALL_MARKER])).toBe(true);
  });

  it('expires claims once the TTL elapses via the injected clock', () => {
    vi.useFakeTimers();
    let clock = 10_000;
    const claims = new ModeEndedClaims({ now: () => clock });

    expect(claims.claim('u1', [CHAR_MARKER])).toBe(true);

    clock += MODE_ENDED_CLAIM_LIMITS.TTL_MS - 1;
    vi.advanceTimersByTime(1);
    expect(claims.claim('u1', [CHAR_MARKER])).toBe(false);

    clock += 2;
    vi.advanceTimersByTime(1);
    expect(claims.claim('u1', [CHAR_MARKER])).toBe(true);
  });
});
