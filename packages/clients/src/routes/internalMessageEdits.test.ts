/**
 * Tests for the live Discord message-edit route manifest split out of
 * internal.ts.
 *
 * Mirrors internalModeEnded.test.ts: verifies audience/serviceOnly shape,
 * merge by reference into `internalRoutes`, id/key agreement, method+path, and
 * request schema invariants.
 */

import { describe, it, expect } from 'vitest';
import { internalMessageEditsRoutes } from './internalMessageEdits.js';
import { internalRoutes } from './internal.js';

const entries = Object.entries(internalMessageEditsRoutes);

const VALID_CHANNEL_ID = '123456789012345678';
const VALID_MESSAGE_ID = '223456789012345678';

describe('internalMessageEditsRoutes', () => {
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

  it('reportEditedMessages is a POST to /conversation/messages-edited', () => {
    expect(internalMessageEditsRoutes.reportEditedMessages.method).toBe('post');
    expect(internalMessageEditsRoutes.reportEditedMessages.path).toBe(
      '/conversation/messages-edited'
    );
  });

  describe('reportEditedMessages input schema', () => {
    it('accepts a valid channelId and edits array', () => {
      const result = internalMessageEditsRoutes.reportEditedMessages.input.safeParse({
        channelId: VALID_CHANNEL_ID,
        edits: [{ discordMessageId: VALID_MESSAGE_ID, content: 'updated text' }],
      });
      expect(result.success).toBe(true);
    });

    it('rejects an empty edits array', () => {
      const result = internalMessageEditsRoutes.reportEditedMessages.input.safeParse({
        channelId: VALID_CHANNEL_ID,
        edits: [],
      });
      expect(result.success).toBe(false);
    });
  });
});
