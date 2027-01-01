/**
 * Tests for botCharacterMessage (shared bot-character ownership validation and
 * display-name parsing).
 */

import { describe, it, expect } from 'vitest';
import {
  identifyBotCharacterMessage,
  isValidBotCharacterMessage,
  parseCharacterDisplayName,
} from './botCharacterMessage.js';
import { adjustRefusedWebhookUsername, deriveBotSuffix } from './webhookNaming.js';

const BOT_ID = 'bot-user-100';
const BOT_TAG = 'TestBot';

describe('isValidBotCharacterMessage', () => {
  it('accepts a guild webhook owned by this bot instance', () => {
    expect(
      isValidBotCharacterMessage(
        {
          content: 'Hello',
          webhookId: 'wh-1',
          applicationId: BOT_ID,
          author: { id: 'wh-author', username: 'SampleChar · TestBot' },
        },
        BOT_ID,
        false
      )
    ).toBe(true);
  });

  it('accepts a guild webhook with null applicationId', () => {
    expect(
      isValidBotCharacterMessage(
        {
          content: 'Hello',
          webhookId: 'wh-1',
          applicationId: null,
          author: { id: 'wh-author', username: 'SampleChar · TestBot' },
        },
        BOT_ID,
        false
      )
    ).toBe(true);
  });

  it('rejects a guild webhook owned by a different bot application', () => {
    expect(
      isValidBotCharacterMessage(
        {
          content: 'Hello',
          webhookId: 'wh-1',
          applicationId: 'other-bot-999',
          author: { id: 'wh-author', username: 'SampleChar · TestBot' },
        },
        BOT_ID,
        false
      )
    ).toBe(false);
  });

  it('rejects a non-webhook message in a guild', () => {
    expect(
      isValidBotCharacterMessage(
        {
          content: 'Hello',
          webhookId: null,
          applicationId: null,
          author: { id: 'user-1', username: 'Alice' },
        },
        BOT_ID,
        false
      )
    ).toBe(false);
  });

  it('accepts a DM authored by the bot when clientUserId is non-empty', () => {
    expect(
      isValidBotCharacterMessage(
        {
          content: '**SampleChar:** Hello',
          webhookId: null,
          author: { id: BOT_ID, username: BOT_TAG },
        },
        BOT_ID,
        true
      )
    ).toBe(true);
  });

  it('rejects a DM authored by a non-bot user', () => {
    expect(
      isValidBotCharacterMessage(
        {
          content: '**SampleChar:** Hello',
          webhookId: null,
          author: { id: 'user-1', username: 'Alice' },
        },
        BOT_ID,
        true
      )
    ).toBe(false);
  });

  it('rejects a DM when clientUserId is empty', () => {
    expect(
      isValidBotCharacterMessage(
        {
          content: '**SampleChar:** Hello',
          webhookId: null,
          author: { id: '', username: BOT_TAG },
        },
        '',
        true
      )
    ).toBe(false);
  });
});

describe('parseCharacterDisplayName', () => {
  it('parses the canonical guild webhook suffix', () => {
    expect(
      parseCharacterDisplayName(
        {
          content: 'Hi',
          webhookId: 'wh-1',
          author: { username: 'SampleChar · TestBot' },
        },
        false,
        BOT_TAG
      )
    ).toBe('SampleChar');
  });

  it('parses the legacy pipe guild webhook suffix', () => {
    expect(
      parseCharacterDisplayName(
        {
          content: 'Hi',
          webhookId: 'wh-1',
          author: { username: 'SampleChar | TestBot' },
        },
        false,
        BOT_TAG
      )
    ).toBe('SampleChar');
  });

  it('restores hair-space-adjusted webhook names', () => {
    const adjusted = adjustRefusedWebhookUsername('DiscordHelper', deriveBotSuffix(BOT_TAG));
    expect(
      parseCharacterDisplayName(
        {
          content: 'Hi',
          webhookId: 'wh-1',
          author: { username: adjusted },
        },
        false,
        BOT_TAG
      )
    ).toBe('DiscordHelper');
  });

  it('parses the DM bold prefix', () => {
    expect(
      parseCharacterDisplayName(
        {
          content: '**SampleChar:** Hello there!',
          author: { id: BOT_ID },
        },
        true,
        BOT_TAG
      )
    ).toBe('SampleChar');
  });

  it('returns null for a DM message without the bold prefix', () => {
    expect(
      parseCharacterDisplayName(
        {
          content: 'Plain bot notice',
          author: { id: BOT_ID },
        },
        true,
        BOT_TAG
      )
    ).toBeNull();
  });
});

describe('identifyBotCharacterMessage', () => {
  it('identifies a guild webhook from this bot with a recognizable suffix', () => {
    expect(
      identifyBotCharacterMessage(
        {
          content: 'Hello',
          webhookId: 'wh-1',
          applicationId: BOT_ID,
          author: { username: 'SampleChar · TestBot' },
        },
        BOT_ID,
        false,
        BOT_TAG
      )
    ).toEqual({ kind: 'bot-character', displayName: 'SampleChar' });
  });

  it('rejects a foreign-bot webhook even when its username carries a matching suffix', () => {
    expect(
      identifyBotCharacterMessage(
        {
          content: 'Hello',
          webhookId: 'wh-1',
          applicationId: 'other-bot-999',
          author: { username: 'SampleChar · TestBot' },
        },
        BOT_ID,
        false,
        BOT_TAG
      )
    ).toEqual({ kind: 'not-character' });
  });

  it('returns bot-character with null displayName when own applicationId proves ownership but suffix is missing', () => {
    expect(
      identifyBotCharacterMessage(
        {
          content: 'Hello',
          webhookId: 'wh-1',
          applicationId: BOT_ID,
          author: { username: 'UnsuffixedWebhook' },
        },
        BOT_ID,
        false,
        BOT_TAG
      )
    ).toEqual({ kind: 'bot-character', displayName: null });
  });

  it('returns not-character when suffix is missing and applicationId is null', () => {
    expect(
      identifyBotCharacterMessage(
        {
          content: 'Hello',
          webhookId: 'wh-1',
          applicationId: null,
          author: { username: 'UnsuffixedWebhook' },
        },
        BOT_ID,
        false,
        BOT_TAG
      )
    ).toEqual({ kind: 'not-character' });
  });

  it('identifies a DM bot reply with a bold prefix', () => {
    expect(
      identifyBotCharacterMessage(
        {
          content: '**SampleChar:** Hello in DM',
          webhookId: null,
          author: { id: BOT_ID, username: BOT_TAG },
        },
        BOT_ID,
        true,
        BOT_TAG
      )
    ).toEqual({ kind: 'bot-character', displayName: 'SampleChar' });
  });

  it('returns not-character for a DM bot message without a bold prefix', () => {
    expect(
      identifyBotCharacterMessage(
        {
          content: 'System announcement without prefix',
          webhookId: null,
          author: { id: BOT_ID, username: BOT_TAG },
        },
        BOT_ID,
        true,
        BOT_TAG
      )
    ).toEqual({ kind: 'not-character' });
  });

  it('returns not-character for a DM from a non-bot user', () => {
    expect(
      identifyBotCharacterMessage(
        {
          content: '**SampleChar:** Impersonated',
          webhookId: null,
          author: { id: 'user-1', username: 'Alice' },
        },
        BOT_ID,
        true,
        BOT_TAG
      )
    ).toEqual({ kind: 'not-character' });
  });

  it('returns not-character in DM when clientUserId is empty', () => {
    expect(
      identifyBotCharacterMessage(
        {
          content: '**SampleChar:** Hello',
          webhookId: null,
          author: { id: '', username: BOT_TAG },
        },
        '',
        true,
        BOT_TAG
      )
    ).toEqual({ kind: 'not-character' });
  });
});
