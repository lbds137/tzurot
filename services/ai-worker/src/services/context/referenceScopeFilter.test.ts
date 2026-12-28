import { describe, it, expect } from 'vitest';
import { MessageRole } from '@tzurot/common-types/constants/message';
import type {
  ConversationMessage,
  CrossChannelHistoryGroup,
} from '@tzurot/common-types/types/conversationMessage';
import type { StoredReferencedMessage } from '@tzurot/common-types/types/schemas/message';
import {
  channelReferenceScopeFor,
  filterChannelScopedReferences,
  filterCrossChannelGroupReferences,
  filterHistoryMessageReferences,
  isDmChannelScope,
  isReferenceInScope,
} from './referenceScopeFilter.js';

function makeRef(overrides: Partial<StoredReferencedMessage> = {}): StoredReferencedMessage {
  return {
    discordMessageId: 'ref-msg-1',
    authorUsername: 'alice',
    authorDisplayName: 'Alice',
    content: 'referenced content',
    timestamp: '2026-06-01T12:00:00.000Z',
    locationContext: '<location channel="general"/>',
    ...overrides,
  };
}

function makeMessage(overrides: Partial<ConversationMessage> = {}): ConversationMessage {
  return {
    id: 'row-1',
    role: MessageRole.User,
    content: 'hello',
    createdAt: new Date('2026-06-01T12:00:00.000Z'),
    personaId: 'persona-1',
    discordMessageId: ['d-1'],
    channelId: 'chan-1',
    guildId: 'guild-1',
    ...overrides,
  };
}

describe('isDmChannelScope', () => {
  it('returns true for undefined, null, and empty string', () => {
    expect(isDmChannelScope(undefined)).toBe(true);
    expect(isDmChannelScope(null)).toBe(true);
    expect(isDmChannelScope('')).toBe(true);
  });

  it('returns false for a non-empty guild id', () => {
    expect(isDmChannelScope('guild-1')).toBe(false);
  });
});

describe('filterChannelScopedReferences', () => {
  const sameChannelRef = makeRef({ discordMessageId: 'same', sourceChannelId: 'chan-1' });
  const otherChannelRef = makeRef({ discordMessageId: 'other', sourceChannelId: 'chan-2' });
  const legacyRef = makeRef({ discordMessageId: 'legacy' });

  it('returns references unchanged in DM channels (including cross-channel and untagged refs)', () => {
    const refs = [sameChannelRef, otherChannelRef, legacyRef];
    const result = filterChannelScopedReferences(refs, { channelId: 'dm-1', isDm: true });

    expect(result).toBe(refs);
    expect(result).toEqual([sameChannelRef, otherChannelRef, legacyRef]);
  });

  it('retains only same-channel references in guild channels', () => {
    const result = filterChannelScopedReferences([sameChannelRef, otherChannelRef, legacyRef], {
      channelId: 'chan-1',
      isDm: false,
    });

    expect(result).toEqual([sameChannelRef]);
  });

  it('drops cross-channel and untagged legacy references in guild channels', () => {
    const result = filterChannelScopedReferences([otherChannelRef, legacyRef], {
      channelId: 'chan-1',
      isDm: false,
    });

    expect(result).toEqual([]);
  });
});

describe('isReferenceInScope', () => {
  const guildScope = { channelId: 'chan-1', isDm: false };

  it('keeps every reference in a DM scope', () => {
    const dmScope = { channelId: 'dm-1', isDm: true };

    expect(isReferenceInScope(makeRef({ sourceChannelId: 'chan-1' }), dmScope)).toBe(true);
    expect(isReferenceInScope(makeRef({ sourceChannelId: 'chan-2' }), dmScope)).toBe(true);
    expect(isReferenceInScope(makeRef(), dmScope)).toBe(true);
  });

  it('keeps a guild reference whose source channel is the scope channel', () => {
    expect(isReferenceInScope(makeRef({ sourceChannelId: 'chan-1' }), guildScope)).toBe(true);
  });

  it('drops a guild reference from another channel', () => {
    expect(isReferenceInScope(makeRef({ sourceChannelId: 'chan-2' }), guildScope)).toBe(false);
  });

  it('drops a guild reference with no source channel', () => {
    expect(isReferenceInScope(makeRef(), guildScope)).toBe(false);
  });
});

describe('filterHistoryMessageReferences', () => {
  const sameChannelRef = makeRef({ discordMessageId: 'same', sourceChannelId: 'chan-1' });
  const otherChannelRef = makeRef({ discordMessageId: 'other', sourceChannelId: 'chan-2' });
  const legacyRef = makeRef({ discordMessageId: 'legacy' });

  it('returns messages unchanged in DM channels', () => {
    const msg = makeMessage({
      channelId: 'dm-1',
      guildId: null,
      messageMetadata: { referencedMessages: [otherChannelRef, legacyRef] },
    });
    const messages = [msg];

    const result = filterHistoryMessageReferences(messages, { channelId: 'dm-1', isDm: true });

    expect(result).toBe(messages);
    expect(result[0]).toBe(msg);
    expect(result[0].messageMetadata?.referencedMessages).toEqual([otherChannelRef, legacyRef]);
  });

  it('keeps unchanged message object references when no references are filtered out', () => {
    const noMetadataMsg = makeMessage({ id: 'row-no-meta' });
    const noRefsMsg = makeMessage({
      id: 'row-no-refs',
      messageMetadata: { embedsXml: ['<embed/>'] },
    });
    const sameChannelMsg = makeMessage({
      id: 'row-same',
      messageMetadata: { referencedMessages: [sameChannelRef] },
    });

    const result = filterHistoryMessageReferences([noMetadataMsg, noRefsMsg, sameChannelMsg], {
      channelId: 'chan-1',
      isDm: false,
    });

    expect(result[0]).toBe(noMetadataMsg);
    expect(result[1]).toBe(noRefsMsg);
    expect(result[2]).toBe(sameChannelMsg);
  });

  it('partially filters mixed references without mutating input objects or arrays', () => {
    const originalRefs = [sameChannelRef, otherChannelRef, legacyRef];
    const originalMeta = {
      referencedMessages: originalRefs,
      embedsXml: ['<embed/>'],
      incognito: true,
    };
    const originalMsg = makeMessage({ id: 'row-mixed', messageMetadata: originalMeta });

    const result = filterHistoryMessageReferences([originalMsg], {
      channelId: 'chan-1',
      isDm: false,
    });

    expect(result[0]).not.toBe(originalMsg);
    expect(result[0].messageMetadata).toEqual({
      referencedMessages: [sameChannelRef],
      embedsXml: ['<embed/>'],
      incognito: true,
    });
    // Input immutability check
    expect(originalMsg.messageMetadata).toBe(originalMeta);
    expect(originalMsg.messageMetadata?.referencedMessages).toBe(originalRefs);
    expect(originalRefs).toHaveLength(3);
  });

  it('omits referencedMessages while preserving sibling metadata keys when all refs are dropped', () => {
    const originalMsg = makeMessage({
      id: 'row-drop-all-with-siblings',
      messageMetadata: {
        referencedMessages: [otherChannelRef, legacyRef],
        embedsXml: ['<embed/>'],
        voiceTranscripts: ['spoken words'],
        forwardedFrom: { authorName: 'Bob', channelName: 'announcements' },
        incognito: false,
      },
    });

    const result = filterHistoryMessageReferences([originalMsg], {
      channelId: 'chan-1',
      isDm: false,
    });

    expect(result[0]).not.toBe(originalMsg);
    expect(result[0].messageMetadata).toEqual({
      embedsXml: ['<embed/>'],
      voiceTranscripts: ['spoken words'],
      forwardedFrom: { authorName: 'Bob', channelName: 'announcements' },
      incognito: false,
    });
    expect(result[0].messageMetadata).not.toHaveProperty('referencedMessages');
    expect(originalMsg.messageMetadata?.referencedMessages).toHaveLength(2);
  });

  it('clears messageMetadata to undefined when referencedMessages was the only key and all refs are dropped', () => {
    const originalMsg = makeMessage({
      id: 'row-drop-all-only-key',
      messageMetadata: {
        referencedMessages: [otherChannelRef],
      },
    });

    const result = filterHistoryMessageReferences([originalMsg], {
      channelId: 'chan-1',
      isDm: false,
    });

    expect(result[0]).not.toBe(originalMsg);
    expect(result[0].messageMetadata).toBeUndefined();
    expect(originalMsg.messageMetadata?.referencedMessages).toEqual([otherChannelRef]);
  });
});

describe('filterCrossChannelGroupReferences', () => {
  it('filters guild groups to each group channel while passing DM groups through unchanged', () => {
    const guildSameRef = makeRef({ discordMessageId: 'g-same', sourceChannelId: 'guild-chan-1' });
    const guildOtherRef = makeRef({ discordMessageId: 'g-other', sourceChannelId: 'guild-chan-2' });
    const guildLegacyRef = makeRef({ discordMessageId: 'g-legacy' });
    const dmOtherRef = makeRef({ discordMessageId: 'dm-other', sourceChannelId: 'guild-chan-9' });
    const dmLegacyRef = makeRef({ discordMessageId: 'dm-legacy' });

    const groups: CrossChannelHistoryGroup[] = [
      {
        channelId: 'guild-chan-1',
        guildId: 'guild-1',
        messages: [
          makeMessage({
            id: 'guild-row',
            channelId: 'guild-chan-1',
            guildId: 'guild-1',
            messageMetadata: {
              referencedMessages: [guildSameRef, guildOtherRef, guildLegacyRef],
              embedsXml: ['<embed/>'],
            },
          }),
        ],
      },
      {
        channelId: 'dm-chan-1',
        guildId: null,
        messages: [
          makeMessage({
            id: 'dm-row',
            channelId: 'dm-chan-1',
            guildId: null,
            messageMetadata: {
              referencedMessages: [dmOtherRef, dmLegacyRef],
            },
          }),
        ],
      },
    ];

    const result = filterCrossChannelGroupReferences(groups);

    expect(result[0].messages[0].messageMetadata).toEqual({
      referencedMessages: [guildSameRef],
      embedsXml: ['<embed/>'],
    });
    expect(result[1].messages[0].messageMetadata).toEqual({
      referencedMessages: [dmOtherRef, dmLegacyRef],
    });
  });
});

describe('channelReferenceScopeFor', () => {
  it('returns undefined without a channel, so nothing is storable', () => {
    expect(channelReferenceScopeFor({ serverId: 'guild-1' })).toBeUndefined();
    expect(channelReferenceScopeFor({ channelId: '', serverId: 'guild-1' })).toBeUndefined();
  });

  it('scopes a guild channel to its own channel id', () => {
    expect(channelReferenceScopeFor({ channelId: 'chan-1', serverId: 'guild-1' })).toEqual({
      channelId: 'chan-1',
      isDm: false,
    });
  });

  it('marks a channel without a server as a DM', () => {
    expect(channelReferenceScopeFor({ channelId: 'dm-1' })).toEqual({
      channelId: 'dm-1',
      isDm: true,
    });
  });
});
