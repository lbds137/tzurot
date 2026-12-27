/**
 * Tests for the timed privacy-mode ended marker route manifest split out of
 * internal.ts.
 *
 * Mirrors internalRetention.test.ts: verifies audience/serviceOnly shape,
 * merge by reference into `internalRoutes`, id/key agreement, method+path, and
 * request schema invariants.
 */

import { describe, it, expect } from 'vitest';
import { internalModeEndedRoutes } from './internalModeEnded.js';
import { internalRoutes } from './internal.js';

const entries = Object.entries(internalModeEndedRoutes);

const VALID_DISCORD_ID = '123456789012345678';
const VALID_ENDS_AT = '2026-12-27T15:00:00.000Z';

describe('internalModeEndedRoutes', () => {
  it('every entry has audience "internal" and serviceOnly true', () => {
    for (const [key, route] of entries) {
      expect(route.audience, `${key} audience`).toBe('internal');
      expect(route.serviceOnly, `${key} serviceOnly`).toBe(true);
    }
  });

  it('every key is merged into internalRoutes as the SAME object', () => {
    for (const [key, route] of entries) {
      expect(internalRoutes, `${key} present in internalRoutes`).toHaveProperty(key);
      expect((internalRoutes as Record<string, unknown>)[key], `${key} merged by reference`).toBe(
        route
      );
    }
  });

  it("every entry's id matches its object key", () => {
    for (const [key, route] of entries) {
      expect(route.id, `${key} id`).toBe(key);
    }
  });

  it('ackModeEndedNotices is a POST to /mode-ended/ack', () => {
    expect(internalModeEndedRoutes.ackModeEndedNotices.method).toBe('post');
    expect(internalModeEndedRoutes.ackModeEndedNotices.path).toBe('/mode-ended/ack');
  });

  describe('ackModeEndedNotices input schema', () => {
    it('accepts a valid discordId and marker list', () => {
      const result = internalModeEndedRoutes.ackModeEndedNotices.input.safeParse({
        discordId: VALID_DISCORD_ID,
        markers: [{ target: 'all', switchName: 'incognito', endsAt: VALID_ENDS_AT }],
      });
      expect(result.success).toBe(true);
    });

    it('rejects an empty markers array', () => {
      const result = internalModeEndedRoutes.ackModeEndedNotices.input.safeParse({
        discordId: VALID_DISCORD_ID,
        markers: [],
      });
      expect(result.success).toBe(false);
    });
  });
});
