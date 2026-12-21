import { describe, expect, it, vi } from 'vitest';
import { UNKNOWN_USER_DISCORD_ID } from '@tzurot/common-types/constants/message';
import { type ReferencedMessage } from '@tzurot/common-types/types/schemas/message';
import {
  HIDDEN_REFERENCE_AUTHOR,
  HIDDEN_REFERENCE_CONTENT,
} from '@tzurot/common-types/utils/hiddenReference';
import { redactBlockedReferences } from './blockedReferenceRedaction.js';

const BLOCKED = 'blocked-user';
const OTHER = 'other-user';

function makeRef(overrides: Partial<ReferencedMessage> = {}): ReferencedMessage {
  return {
    referenceNumber: 1,
    discordMessageId: 'msg-1',
    sourceChannelId: 'chan-1',
    webhookId: 'hook-1',
    authorIsBot: true,
    authorRole: 'user',
    authorPersonalityId: '11111111-2222-4333-8444-555555555555',
    discordUserId: BLOCKED,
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
    ...overrides,
  };
}

const isBlocked = (id: string): boolean => id === BLOCKED;

describe('redactBlockedReferences', () => {
  it('replaces a blocked author reference with the placeholder, field by field', () => {
    const [hidden] = redactBlockedReferences([makeRef()], isBlocked);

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

  it('keeps a reference whose author is not blocked, by identity', () => {
    const ref = makeRef({ discordUserId: OTHER });

    const [kept] = redactBlockedReferences([ref], isBlocked);

    expect(kept).toBe(ref);
  });

  it('returns the list unchanged when no predicate is configured', () => {
    const refs = [makeRef()];

    expect(redactBlockedReferences(refs, undefined)).toBe(refs);
  });

  it('redacts a nested (depth > 0) reference in the flat list and keeps numbering', () => {
    const refs = [
      makeRef({ referenceNumber: 1, discordMessageId: 'top', discordUserId: OTHER }),
      makeRef({ referenceNumber: 2, discordMessageId: 'nested', discordUserId: BLOCKED }),
    ];

    const out = redactBlockedReferences(refs, isBlocked);

    expect(out.map(r => [r.referenceNumber, r.discordMessageId, r.content])).toEqual([
      [1, 'top', 'secret quoted text'],
      [2, 'nested', HIDDEN_REFERENCE_CONTENT],
    ]);
  });

  it('leaves a forward with an unresolvable author unchanged and never asks the predicate', () => {
    const predicate = vi.fn(() => true);
    const forward = makeRef({
      discordUserId: UNKNOWN_USER_DISCORD_ID,
      isForwarded: true,
      content: 'forwarded text',
    });

    const [out] = redactBlockedReferences([forward], predicate);

    expect(out).toBe(forward);
    expect(predicate).not.toHaveBeenCalled();
  });

  it('passes the author discord id to the predicate', () => {
    const predicate = vi.fn(() => false);

    redactBlockedReferences([makeRef({ discordUserId: 'abc' })], predicate);

    expect(predicate).toHaveBeenCalledWith('abc');
  });
});
