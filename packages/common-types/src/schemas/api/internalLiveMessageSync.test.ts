import { describe, it, expect } from 'vitest';
import {
  ReportDeletedMessagesRequestSchema,
  ReportDeletedMessagesResponseSchema,
  ReportEditedMessagesRequestSchema,
  ReportEditedMessagesResponseSchema,
} from './internalLiveMessageSync.js';
import {
  ReportDeletedMessagesRequestSchema as ReExportedDeletedRequestSchema,
  ReportDeletedMessagesResponseSchema as ReExportedDeletedResponseSchema,
  ReportEditedMessagesRequestSchema as ReExportedEditedRequestSchema,
  ReportEditedMessagesResponseSchema as ReExportedEditedResponseSchema,
} from './internal.js';

describe('ReportEditedMessagesRequestSchema / ReportEditedMessagesResponseSchema', () => {
  const CHANNEL_ID = '123456789012345678';
  const MSG_ID = '111111111111111111';

  it('re-exports the same live message sync schemas from internal.ts', () => {
    expect(ReExportedDeletedRequestSchema).toBe(ReportDeletedMessagesRequestSchema);
    expect(ReExportedDeletedResponseSchema).toBe(ReportDeletedMessagesResponseSchema);
    expect(ReExportedEditedRequestSchema).toBe(ReportEditedMessagesRequestSchema);
    expect(ReExportedEditedResponseSchema).toBe(ReportEditedMessagesResponseSchema);
  });

  it('accepts a valid request including empty content and enforces max content length', () => {
    const result = ReportEditedMessagesRequestSchema.safeParse({
      channelId: CHANNEL_ID,
      edits: [
        { discordMessageId: MSG_ID, content: 'updated text' },
        { discordMessageId: '111111111111111112', content: '' },
        { discordMessageId: '111111111111111113', content: 'a'.repeat(4000) },
      ],
    });
    expect(result.success).toBe(true);

    expect(
      ReportEditedMessagesRequestSchema.safeParse({
        channelId: CHANNEL_ID,
        edits: [{ discordMessageId: MSG_ID, content: 'a'.repeat(4001) }],
      }).success
    ).toBe(false);
  });

  it('enforces edits bounds of 1..100 and snowflake format', () => {
    expect(
      ReportEditedMessagesRequestSchema.safeParse({
        channelId: CHANNEL_ID,
        edits: [],
      }).success
    ).toBe(false);

    const hundred = Array.from({ length: 100 }, (_, i) => ({
      discordMessageId: String(100000000000000000n + BigInt(i)),
      content: `msg ${i}`,
    }));
    expect(
      ReportEditedMessagesRequestSchema.safeParse({
        channelId: CHANNEL_ID,
        edits: hundred,
      }).success
    ).toBe(true);

    expect(
      ReportEditedMessagesRequestSchema.safeParse({
        channelId: CHANNEL_ID,
        edits: [...hundred, { discordMessageId: '100000000000000100', content: 'overflow' }],
      }).success
    ).toBe(false);

    expect(
      ReportEditedMessagesRequestSchema.safeParse({
        channelId: 'not-a-snowflake',
        edits: [{ discordMessageId: MSG_ID, content: 'x' }],
      }).success
    ).toBe(false);

    expect(
      ReportEditedMessagesRequestSchema.safeParse({
        channelId: CHANNEL_ID,
        edits: [{ discordMessageId: 'not-a-snowflake', content: 'x' }],
      }).success
    ).toBe(false);
  });

  it('validates ReportEditedMessagesResponseSchema', () => {
    expect(
      ReportEditedMessagesResponseSchema.safeParse({
        updated: 2,
        unmatched: [MSG_ID],
      }).success
    ).toBe(true);

    expect(
      ReportEditedMessagesResponseSchema.safeParse({
        updated: -1,
        unmatched: [],
      }).success
    ).toBe(false);

    expect(
      ReportEditedMessagesResponseSchema.safeParse({
        updated: 0,
        unmatched: ['bad'],
      }).success
    ).toBe(false);
  });
});
