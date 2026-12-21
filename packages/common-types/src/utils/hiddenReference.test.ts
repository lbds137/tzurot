import { describe, expect, it } from 'vitest';
import { UNKNOWN_USER_DISCORD_ID } from '../constants/message.js';
import type { ReferencedMessage } from '../types/schemas/message.js';
import {
  HIDDEN_REFERENCE_AUTHOR,
  HIDDEN_REFERENCE_CONTENT,
  toHiddenReference,
  toHiddenStoredReference,
} from './hiddenReference.js';

describe('toHiddenStoredReference', () => {
  it('keeps only locating fields and drops identity, content and attachments', () => {
    const hidden = toHiddenStoredReference({
      discordMessageId: 'm',
      sourceChannelId: 'c',
      authorUsername: 'u',
      authorDisplayName: 'U',
      content: 'secret',
      embeds: 'secret embed',
      timestamp: 't',
      locationContext: 'loc',
      attachments: [
        { url: 'https://cdn.example/a.png', contentType: 'image/png', name: 'a', size: 1 },
      ],
      authorDiscordId: 'd',
      authorRole: 'user',
      authorPersonalityId: 'p',
      isForwarded: true,
    });

    expect(hidden).toEqual({
      discordMessageId: 'm',
      sourceChannelId: 'c',
      authorUsername: 'hidden',
      authorDisplayName: 'hidden',
      content: 'message hidden',
      timestamp: 't',
      locationContext: 'loc',
    });
    for (const key of ['embeds', 'attachments', 'authorDiscordId', 'authorRole', 'isForwarded']) {
      expect(hidden).not.toHaveProperty(key);
    }
  });
});

describe('toHiddenReference', () => {
  it('replaces a reference with the placeholder, field by field', () => {
    const ref: ReferencedMessage = {
      referenceNumber: 1,
      discordMessageId: 'msg-1',
      sourceChannelId: 'chan-1',
      webhookId: 'hook-1',
      authorIsBot: true,
      authorRole: 'user',
      authorPersonalityId: '11111111-2222-4333-8444-555555555555',
      discordUserId: 'blocked-user',
      authorUsername: 'blockedname',
      authorDisplayName: 'Blocked Name',
      content: 'secret quoted text',
      embeds: '<embed>secret embed</embed>',
      timestamp: '2026-01-01T00:00:00.000Z',
      locationContext: '<location />',
      attachments: [
        { url: 'https://cdn.example/a.png', contentType: 'image/png', name: 'a.png', size: 10 },
      ],
      isDeduplicated: true,
    };

    const hidden = toHiddenReference(ref);

    expect(hidden).toEqual({
      referenceNumber: 1,
      discordMessageId: 'msg-1',
      sourceChannelId: 'chan-1',
      discordUserId: UNKNOWN_USER_DISCORD_ID,
      authorUsername: HIDDEN_REFERENCE_AUTHOR,
      authorDisplayName: HIDDEN_REFERENCE_AUTHOR,
      content: 'message hidden',
      embeds: '',
      timestamp: '2026-01-01T00:00:00.000Z',
      locationContext: '<location />',
    });
    expect(HIDDEN_REFERENCE_CONTENT).toBe('message hidden');
    // toEqual ignores undefined-valued keys, so assert absence explicitly.
    for (const key of [
      'attachments',
      'webhookId',
      'authorIsBot',
      'authorRole',
      'authorPersonalityId',
      'isDeduplicated',
      'isForwarded',
    ]) {
      expect(hidden).not.toHaveProperty(key);
    }
    expect(JSON.stringify(hidden)).not.toContain('secret');
  });
});
