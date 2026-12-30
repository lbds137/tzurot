import { describe, it, expect } from 'vitest';
import { FEEDBACK_LIMITS } from '../../constants/feedback.js';
import {
  SubmitFeedbackInputSchema,
  SubmitFeedbackResponseSchema,
  RecordFeedbackOwnerMessageInputSchema,
  RecordFeedbackOwnerMessageResponseSchema,
  DeleteFeedbackOwnerMessagesInputSchema,
  DeleteFeedbackOwnerMessagesResponseSchema,
} from './feedback.js';

describe('SubmitFeedbackInputSchema', () => {
  it('trims and accepts ordinary content', () => {
    const parsed = SubmitFeedbackInputSchema.parse({ content: '  love the memory system  ' });
    expect(parsed.content).toBe('love the memory system');
  });

  it('rejects empty and whitespace-only content', () => {
    expect(SubmitFeedbackInputSchema.safeParse({ content: '' }).success).toBe(false);
    expect(SubmitFeedbackInputSchema.safeParse({ content: '   \n ' }).success).toBe(false);
  });

  it('rejects content over the limit (mirrors the DB column cap)', () => {
    expect(
      SubmitFeedbackInputSchema.safeParse({ content: 'x'.repeat(FEEDBACK_LIMITS.MAX_LENGTH + 1) })
        .success
    ).toBe(false);
    expect(
      SubmitFeedbackInputSchema.safeParse({ content: 'x'.repeat(FEEDBACK_LIMITS.MAX_LENGTH) })
        .success
    ).toBe(true);
  });
});

describe('SubmitFeedbackResponseSchema', () => {
  it('accepts the created shape and rejects success:false', () => {
    expect(
      SubmitFeedbackResponseSchema.safeParse({ success: true, feedbackId: 'fb-1' }).success
    ).toBe(true);
    expect(
      SubmitFeedbackResponseSchema.safeParse({ success: false, feedbackId: 'fb-1' }).success
    ).toBe(false);
  });
});

describe('RecordFeedbackOwnerMessage schemas', () => {
  it('accepts a valid Discord snowflake messageId and rejects malformed values', () => {
    expect(
      RecordFeedbackOwnerMessageInputSchema.safeParse({ messageId: '830000000000000099' }).success
    ).toBe(true);
    expect(
      RecordFeedbackOwnerMessageInputSchema.safeParse({ messageId: 'not-a-snowflake' }).success
    ).toBe(false);
    expect(RecordFeedbackOwnerMessageInputSchema.safeParse({ messageId: '' }).success).toBe(false);
  });

  it('validates the boolean updated response shape', () => {
    expect(RecordFeedbackOwnerMessageResponseSchema.safeParse({ updated: true }).success).toBe(
      true
    );
    expect(RecordFeedbackOwnerMessageResponseSchema.safeParse({ updated: false }).success).toBe(
      true
    );
    expect(RecordFeedbackOwnerMessageResponseSchema.safeParse({ updated: 'yes' }).success).toBe(
      false
    );
  });
});

describe('DeleteFeedbackOwnerMessages schemas', () => {
  it('accepts 1..500 valid snowflakes and rejects empty, oversized, or malformed lists', () => {
    expect(
      DeleteFeedbackOwnerMessagesInputSchema.safeParse({
        messageIds: ['830000000000000001', '830000000000000002'],
      }).success
    ).toBe(true);
    expect(DeleteFeedbackOwnerMessagesInputSchema.safeParse({ messageIds: [] }).success).toBe(
      false
    );
    const tooMany = Array.from(
      { length: 501 },
      (_, i) => `83000000000000${String(i).padStart(4, '0')}`
    );
    expect(DeleteFeedbackOwnerMessagesInputSchema.safeParse({ messageIds: tooMany }).success).toBe(
      false
    );
    expect(
      DeleteFeedbackOwnerMessagesInputSchema.safeParse({ messageIds: ['bad-id'] }).success
    ).toBe(false);
  });

  it('validates enqueued boolean and non-negative integer count', () => {
    expect(
      DeleteFeedbackOwnerMessagesResponseSchema.safeParse({ enqueued: true, count: 3 }).success
    ).toBe(true);
    expect(
      DeleteFeedbackOwnerMessagesResponseSchema.safeParse({ enqueued: false, count: 0 }).success
    ).toBe(true);
    expect(
      DeleteFeedbackOwnerMessagesResponseSchema.safeParse({ enqueued: true, count: -1 }).success
    ).toBe(false);
  });
});
