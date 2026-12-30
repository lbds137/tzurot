/**
 * Tests for the owner-channel feedback route manifest split out of internal.ts.
 *
 * Mirrors internalModeEnded.test.ts: verifies audience/serviceOnly shape,
 * merge by reference into `internalRoutes`, id/key agreement, method+path, and
 * request schema invariants.
 */

import { describe, it, expect } from 'vitest';
import { internalFeedbackRoutes } from './internalFeedback.js';
import { internalRoutes } from './internal.js';

const entries = Object.entries(internalFeedbackRoutes);

const VALID_MESSAGE_ID = '830000000000000099';

describe('internalFeedbackRoutes', () => {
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

  it('declares expected methods and paths', () => {
    expect(internalFeedbackRoutes.recordFeedbackOwnerMessage.method).toBe('post');
    expect(internalFeedbackRoutes.recordFeedbackOwnerMessage.path).toBe(
      '/feedback/:feedbackId/owner-message'
    );
    expect(internalFeedbackRoutes.deleteFeedbackOwnerMessages.method).toBe('post');
    expect(internalFeedbackRoutes.deleteFeedbackOwnerMessages.path).toBe(
      '/feedback/delete-owner-messages'
    );
  });

  describe('input schemas', () => {
    it('recordFeedbackOwnerMessage accepts a valid snowflake and rejects non-snowflakes', () => {
      expect(
        internalFeedbackRoutes.recordFeedbackOwnerMessage.input.safeParse({
          messageId: VALID_MESSAGE_ID,
        }).success
      ).toBe(true);
      expect(
        internalFeedbackRoutes.recordFeedbackOwnerMessage.input.safeParse({
          messageId: 'invalid',
        }).success
      ).toBe(false);
    });

    it('deleteFeedbackOwnerMessages accepts non-empty snowflake arrays and rejects empty', () => {
      expect(
        internalFeedbackRoutes.deleteFeedbackOwnerMessages.input.safeParse({
          messageIds: [VALID_MESSAGE_ID],
        }).success
      ).toBe(true);
      expect(
        internalFeedbackRoutes.deleteFeedbackOwnerMessages.input.safeParse({
          messageIds: [],
        }).success
      ).toBe(false);
    });
  });
});
