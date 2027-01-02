/**
 * Message Schema Tests
 *
 * Validates Zod schemas for conversation messages and cross-channel history types.
 */

import { describe, it, expect } from 'vitest';
import { MessageRole } from '../../constants/index.js';
import { PROXY_REPOST } from '../../constants/timing.js';
import {
  attachmentEnrichmentSchema,
  crossChannelMessageSchema,
  crossChannelHistoryGroupSchema,
  messageMetadataSchema,
  proxyRepostDeferralSchema,
  referencedMessageSchema,
  referenceAuthorRoleSchema,
  storedReferencedMessageSchema,
  sttTranscriptionMetadataSchema,
  type CrossChannelMessage,
  type CrossChannelHistoryGroupEntry,
} from './message.js';

describe('messageMetadataSchema turnMode', () => {
  it('leaves an absent key absent', () => {
    const parsed = messageMetadataSchema.parse({ incognito: true });

    expect('turnMode' in parsed).toBe(false);
  });

  it('passes a valid value through', () => {
    const turnMode = { usesPast: false, leavesTrace: true, knowsYou: true };

    expect(messageMetadataSchema.parse({ turnMode }).turnMode).toEqual(turnMode);
  });

  it.each([
    ['null', null],
    ['a string', 'x'],
    ['an empty object', {}],
    ['a partial object', { leavesTrace: true }],
  ])('reads %s as all off and keeps incognito beside it', (_name, turnMode) => {
    const parsed = messageMetadataSchema.parse({ incognito: true, turnMode });

    expect(parsed.turnMode).toEqual({ usesPast: false, leavesTrace: false, knowsYou: false });
    expect(parsed.incognito).toBe(true);
  });
});

describe('messageMetadataSchema deletedMessageIds', () => {
  it('accepts valid snowflake ids and leaves absent key absent', () => {
    const parsed = messageMetadataSchema.parse({
      deletedMessageIds: ['123456789012345678', '9876543210987654321'],
    });
    expect(parsed.deletedMessageIds).toEqual(['123456789012345678', '9876543210987654321']);

    const absent = messageMetadataSchema.parse({ incognito: false });
    expect('deletedMessageIds' in absent).toBe(false);
  });

  it('rejects non-snowflake entries in deletedMessageIds', () => {
    expect(
      messageMetadataSchema.safeParse({ deletedMessageIds: ['not-a-snowflake'] }).success
    ).toBe(false);
    expect(messageMetadataSchema.safeParse({ deletedMessageIds: ['12345'] }).success).toBe(false);
  });
});

describe('messageMetadataSchema proxyRepostDeferral', () => {
  const validDeferral = {
    deferredAt: '2026-06-01T12:00:00.000Z',
    deferredMessageId: '123456789012345678',
    lastCheckedAt: '2026-06-01T13:00:00.000Z',
    candidateCopyIds: ['9876543210987654321'],
    copyMayFollow: false,
  };

  it('accepts a valid deferral with or without optional fields and leaves absent key absent', () => {
    const parsed = messageMetadataSchema.parse({ proxyRepostDeferral: validDeferral });
    expect(parsed.proxyRepostDeferral).toEqual(validDeferral);

    const minimal = proxyRepostDeferralSchema.parse({
      deferredAt: '2026-06-01T12:00:00.000Z',
      candidateCopyIds: [],
      copyMayFollow: true,
    });
    expect(minimal.deferredMessageId).toBeUndefined();
    expect(minimal.lastCheckedAt).toBeUndefined();

    const absent = messageMetadataSchema.parse({ incognito: false });
    expect('proxyRepostDeferral' in absent).toBe(false);
  });

  it('rejects invalid deferredAt or lastCheckedAt timestamps', () => {
    expect(
      proxyRepostDeferralSchema.safeParse({ ...validDeferral, deferredAt: 'not-a-timestamp' })
        .success
    ).toBe(false);
    expect(
      proxyRepostDeferralSchema.safeParse({ ...validDeferral, lastCheckedAt: 'not-a-timestamp' })
        .success
    ).toBe(false);
  });

  it('drops a malformed proxyRepostDeferral to undefined on messageMetadataSchema while preserving sibling keys', () => {
    expect(proxyRepostDeferralSchema.safeParse({ deferredAt: 'bad' }).success).toBe(false);

    const parsed = messageMetadataSchema.safeParse({
      incognito: true,
      proxyRepostDeferral: { deferredAt: 'bad' },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data).toEqual({
        incognito: true,
        proxyRepostDeferral: undefined,
      });
    }
  });

  it('rejects non-snowflake candidateCopyIds and deferredMessageId', () => {
    expect(
      proxyRepostDeferralSchema.safeParse({
        ...validDeferral,
        candidateCopyIds: ['not-a-snowflake'],
      }).success
    ).toBe(false);
    expect(
      proxyRepostDeferralSchema.safeParse({
        ...validDeferral,
        deferredMessageId: '12345',
      }).success
    ).toBe(false);
  });

  it('rejects candidateCopyIds exceeding DEFERRED_MAX_CANDIDATES', () => {
    const overCap = Array.from({ length: PROXY_REPOST.DEFERRED_MAX_CANDIDATES + 1 }, (_, i) =>
      String(100000000000000000n + BigInt(i))
    );
    expect(
      proxyRepostDeferralSchema.safeParse({ ...validDeferral, candidateCopyIds: overCap }).success
    ).toBe(false);
  });
});

describe('messageMetadataSchema voiceTranscription', () => {
  const validMeta = {
    engine: 'parakeet-cpp',
    version: 'parakeet.cpp-v0.6.1/tdt-0.6b-v3-q8_0',
    transcribedAt: '2027-01-02T04:00:00.000Z',
  };

  it('accepts valid voiceTranscription metadata and leaves absent key absent', () => {
    const parsed = messageMetadataSchema.parse({ voiceTranscription: validMeta });
    expect(parsed.voiceTranscription).toEqual(validMeta);

    const absent = messageMetadataSchema.parse({ incognito: false });
    expect('voiceTranscription' in absent).toBe(false);
  });

  it('drops malformed voiceTranscription to undefined while preserving sibling keys', () => {
    expect(sttTranscriptionMetadataSchema.safeParse({ engine: '', version: 'v1' }).success).toBe(
      false
    );
    expect(
      sttTranscriptionMetadataSchema.safeParse({
        engine: 'nemo',
        version: 'nvidia/parakeet-tdt-0.6b-v3',
        transcribedAt: 'not-iso',
      }).success
    ).toBe(false);

    const parsed = messageMetadataSchema.safeParse({
      incognito: true,
      voiceTranscription: { engine: '', version: '', transcribedAt: 'bad' },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data).toEqual({
        incognito: true,
        voiceTranscription: undefined,
      });
    }
  });
});

describe('crossChannelMessageSchema', () => {
  it('should accept a valid message with all fields', () => {
    const msg: CrossChannelMessage = {
      id: 'msg-1',
      role: MessageRole.User,
      content: 'Hello from another channel',
      tokenCount: 10,
      createdAt: '2026-02-26T10:00:00.000Z',
      personaId: 'persona-1',
      personaName: 'Alice',
      discordUsername: 'alice#1234',
      personalityId: 'pers-1',
      personalityName: 'TestBot',
    };

    const result = crossChannelMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
  });

  it('should accept a minimal message with only required fields', () => {
    const msg = {
      role: MessageRole.Assistant,
      content: 'Response',
    };

    const result = crossChannelMessageSchema.safeParse(msg);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.id).toBeUndefined();
      expect(result.data.tokenCount).toBeUndefined();
      expect(result.data.createdAt).toBeUndefined();
      expect(result.data.personaId).toBeUndefined();
      expect(result.data.personaName).toBeUndefined();
      expect(result.data.discordUsername).toBeUndefined();
      expect(result.data.personalityId).toBeUndefined();
      expect(result.data.personalityName).toBeUndefined();
    }
  });

  it('should reject invalid role value', () => {
    const msg = {
      role: 'invalid-role',
      content: 'Hello',
    };

    const result = crossChannelMessageSchema.safeParse(msg);
    expect(result.success).toBe(false);
  });

  it('should reject missing content', () => {
    const msg = {
      role: MessageRole.User,
    };

    const result = crossChannelMessageSchema.safeParse(msg);
    expect(result.success).toBe(false);
  });

  it('should reject missing role', () => {
    const msg = {
      content: 'Hello',
    };

    const result = crossChannelMessageSchema.safeParse(msg);
    expect(result.success).toBe(false);
  });

  it('survives the Zod strip: a quote-bearing row keeps discordMessageId, isForwarded, and messageMetadata', () => {
    const quoteBearingRow = {
      role: MessageRole.User,
      content: 'replying to it',
      discordMessageId: ['d-1'],
      isForwarded: true,
      messageMetadata: {
        referencedMessages: [
          {
            discordMessageId: 'quoted-1',
            authorUsername: 'bob',
            authorDisplayName: 'Bob',
            content: 'original',
            timestamp: '2026-02-26T10:00:00.000Z',
            locationContext: '#general',
          },
        ],
        forwardedFrom: { authorName: 'Bob' },
      },
    };

    const result = crossChannelMessageSchema.safeParse(quoteBearingRow);

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.discordMessageId).toEqual(['d-1']);
    expect(result.data.isForwarded).toBe(true);
    expect(result.data.messageMetadata?.referencedMessages?.[0].discordMessageId).toBe('quoted-1');
    expect(result.data.messageMetadata?.forwardedFrom?.authorName).toBe('Bob');
  });
});

describe('crossChannelHistoryGroupSchema', () => {
  it('should accept a valid guild group', () => {
    const group: CrossChannelHistoryGroupEntry = {
      channelEnvironment: {
        type: 'guild',
        guild: { id: 'g-1', name: 'Test Server' },
        channel: { id: 'ch-1', name: 'general', type: 'text' },
      },
      messages: [
        { role: MessageRole.User, content: 'Hello', personaName: 'Alice' },
        { role: MessageRole.Assistant, content: 'Hi there' },
      ],
    };

    const result = crossChannelHistoryGroupSchema.safeParse(group);
    expect(result.success).toBe(true);
  });

  it('should accept a valid DM group', () => {
    const group: CrossChannelHistoryGroupEntry = {
      channelEnvironment: {
        type: 'dm',
        channel: { id: 'dm-1', name: 'Direct Message', type: 'dm' },
      },
      messages: [{ role: MessageRole.User, content: 'DM message' }],
    };

    const result = crossChannelHistoryGroupSchema.safeParse(group);
    expect(result.success).toBe(true);
  });

  it('should reject invalid channelEnvironment type', () => {
    const group = {
      channelEnvironment: {
        type: 'invalid',
        channel: { id: 'ch-1', name: 'test', type: 'text' },
      },
      messages: [{ role: MessageRole.User, content: 'Hello' }],
    };

    const result = crossChannelHistoryGroupSchema.safeParse(group);
    expect(result.success).toBe(false);
  });

  it('should reject missing channel in environment', () => {
    const group = {
      channelEnvironment: { type: 'guild' },
      messages: [{ role: MessageRole.User, content: 'Hello' }],
    };

    const result = crossChannelHistoryGroupSchema.safeParse(group);
    expect(result.success).toBe(false);
  });

  it('should accept group with empty messages array', () => {
    const group = {
      channelEnvironment: {
        type: 'dm',
        channel: { id: 'dm-1', name: 'DM', type: 'dm' },
      },
      messages: [],
    };

    const result = crossChannelHistoryGroupSchema.safeParse(group);
    expect(result.success).toBe(true);
  });

  it('should reject when messages contain invalid role', () => {
    const group = {
      channelEnvironment: {
        type: 'dm',
        channel: { id: 'dm-1', name: 'DM', type: 'dm' },
      },
      messages: [{ role: 'invalid', content: 'Hello' }],
    };

    const result = crossChannelHistoryGroupSchema.safeParse(group);
    expect(result.success).toBe(false);
  });

  it('should accept guild environment with optional thread and category', () => {
    const group = {
      channelEnvironment: {
        type: 'guild',
        guild: { id: 'g-1', name: 'Server' },
        category: { id: 'cat-1', name: 'General' },
        channel: { id: 'ch-1', name: 'general', type: 'text' },
        thread: {
          id: 'thread-1',
          name: 'My Thread',
          parentChannel: { id: 'ch-1', name: 'general', type: 'text' },
        },
      },
      messages: [{ role: MessageRole.User, content: 'Thread message' }],
    };

    const result = crossChannelHistoryGroupSchema.safeParse(group);
    expect(result.success).toBe(true);
  });

  it('survives the Zod strip: a quote-bearing row in a group keeps referencedMessages', () => {
    const group = {
      channelEnvironment: {
        type: 'dm',
        channel: { id: 'dm-1', name: 'DM', type: 'dm' },
      },
      messages: [
        {
          role: MessageRole.User,
          content: 'replying to it',
          discordMessageId: ['d-1'],
          isForwarded: true,
          messageMetadata: {
            referencedMessages: [
              {
                discordMessageId: 'quoted-1',
                authorUsername: 'bob',
                authorDisplayName: 'Bob',
                content: 'original',
                timestamp: '2026-02-26T10:00:00.000Z',
                locationContext: '#general',
              },
            ],
          },
        },
      ],
    };

    const result = crossChannelHistoryGroupSchema.safeParse(group);

    expect(result.success).toBe(true);
    if (!result.success) return;
    const msg = result.data.messages[0];
    expect(msg.messageMetadata?.referencedMessages?.[0].discordMessageId).toBe('quoted-1');
  });
});

describe('referencedMessageSchema', () => {
  const base = {
    referenceNumber: 1,
    discordMessageId: 'd1',
    discordUserId: 'u1',
    authorUsername: 'someone',
    authorDisplayName: 'Someone',
    content: 'referenced',
    embeds: '',
    timestamp: '2026-06-01T00:00:00.000Z',
    locationContext: '',
  };

  it('accepts a minimal reference without authorIsBot (presence-encoded)', () => {
    const result = referencedMessageSchema.safeParse(base);
    expect(result.success).toBe(true);
    expect(result.success && result.data.authorIsBot).toBeUndefined();
  });

  it('accepts authorIsBot true for bot-authored references', () => {
    const result = referencedMessageSchema.safeParse({ ...base, authorIsBot: true });
    expect(result.success).toBe(true);
    expect(result.success && result.data.authorIsBot).toBe(true);
  });

  it('rejects a non-boolean authorIsBot', () => {
    const result = referencedMessageSchema.safeParse({ ...base, authorIsBot: 'yes' });
    expect(result.success).toBe(false);
  });

  it('rejects an explicit false (presence-encoding enforced at parse time)', () => {
    const result = referencedMessageSchema.safeParse({ ...base, authorIsBot: false });
    expect(result.success).toBe(false);
  });

  it('accepts a reference without authorRole (legacy / pre-classifier)', () => {
    const result = referencedMessageSchema.safeParse(base);
    expect(result.success).toBe(true);
    expect(result.success && result.data.authorRole).toBeUndefined();
  });

  it('accepts a valid authorRole', () => {
    const result = referencedMessageSchema.safeParse({ ...base, authorRole: 'bot' });
    expect(result.success).toBe(true);
    expect(result.success && result.data.authorRole).toBe('bot');
  });

  it('rejects an invalid authorRole', () => {
    const result = referencedMessageSchema.safeParse({ ...base, authorRole: 'system' });
    expect(result.success).toBe(false);
  });

  it('carries authorPersonalityId across the bot-client → worker boundary', () => {
    // bot-client resolves it; ai-worker renders `from_id` from it. Between
    // them the payload is parsed in strip mode, so an undeclared key would be
    // deleted with nothing failing — the same seam attachmentEnrichment sits on.
    const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const result = referencedMessageSchema.safeParse({ ...base, authorPersonalityId: id });
    expect(result.success).toBe(true);
    expect(result.success && result.data.authorPersonalityId).toBe(id);
  });

  it('accepts a reference without authorPersonalityId (human author, or a resolver miss)', () => {
    const result = referencedMessageSchema.safeParse(base);
    expect(result.success && result.data.authorPersonalityId).toBeUndefined();
  });

  it('preserves sourceChannelId when present and accepts its absence', () => {
    const withChannel = referencedMessageSchema.safeParse({
      ...base,
      sourceChannelId: 'chan-123',
    });
    expect(withChannel.success).toBe(true);
    expect(withChannel.success && withChannel.data.sourceChannelId).toBe('chan-123');

    const withoutChannel = referencedMessageSchema.safeParse(base);
    expect(withoutChannel.success).toBe(true);
    expect(withoutChannel.success && withoutChannel.data.sourceChannelId).toBeUndefined();
  });
});

describe('referenceAuthorRoleSchema', () => {
  it('accepts the three valid roles', () => {
    for (const role of ['assistant', 'user', 'bot'] as const) {
      expect(referenceAuthorRoleSchema.safeParse(role).success).toBe(true);
    }
  });

  it('rejects an unknown role', () => {
    expect(referenceAuthorRoleSchema.safeParse('system').success).toBe(false);
  });
});

describe('attachmentEnrichmentSchema', () => {
  const entry = { url: 'https://cdn/a.png', kind: 'image', description: 'a cat' };

  it('accepts both modalities', () => {
    expect(attachmentEnrichmentSchema.safeParse(entry).success).toBe(true);
    expect(
      attachmentEnrichmentSchema.safeParse({ ...entry, kind: 'voice', description: 'hello' })
        .success
    ).toBe(true);
  });

  it('rejects a modality with no element to render as', () => {
    // `file` is deliberately absent: RenderableFile has no enrichment slot, so
    // an entry claiming one could never be drawn.
    expect(attachmentEnrichmentSchema.safeParse({ ...entry, kind: 'file' }).success).toBe(false);
  });

  it('requires the URL — it is the key the enrichment is found by at replay', () => {
    const { url: _dropped, ...withoutUrl } = entry;
    expect(attachmentEnrichmentSchema.safeParse(withoutUrl).success).toBe(false);
  });
});

describe('storedReferencedMessageSchema — what survives the DB round trip', () => {
  // `parseMessageMetadata` runs this schema over every history row on the way
  // OUT of Postgres, in strip mode. An undeclared key is therefore deleted
  // silently between the INSERT and the renderer, which is precisely how a
  // reference's enrichment could stop being persisted without anything failing.
  const stored = {
    discordMessageId: 'msg-1',
    authorUsername: 'alice',
    authorDisplayName: 'Alice',
    content: 'look at this',
    timestamp: '2026-07-31T12:00:00.000Z',
    locationContext: '',
    attachmentEnrichment: [{ url: 'https://cdn/a.png', kind: 'image', description: 'a cat' }],
  };

  it('carries attachmentEnrichment through', () => {
    const parsed = storedReferencedMessageSchema.parse(stored);

    expect(parsed.attachmentEnrichment).toEqual(stored.attachmentEnrichment);
  });

  it('carries authorPersonalityId through, so a replayed quote can still bind by id', () => {
    const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

    expect(
      storedReferencedMessageSchema.parse({ ...stored, authorPersonalityId: id })
        .authorPersonalityId
    ).toBe(id);
    expect(
      messageMetadataSchema.parse({
        referencedMessages: [{ ...stored, authorPersonalityId: id }],
      }).referencedMessages?.[0].authorPersonalityId
    ).toBe(id);
  });

  it('preserves sourceChannelId when present and accepts its absence', () => {
    expect(
      storedReferencedMessageSchema.parse({ ...stored, sourceChannelId: 'chan-456' })
        .sourceChannelId
    ).toBe('chan-456');
    expect(
      messageMetadataSchema.parse({
        referencedMessages: [{ ...stored, sourceChannelId: 'chan-456' }],
      }).referencedMessages?.[0].sourceChannelId
    ).toBe('chan-456');
    expect(storedReferencedMessageSchema.parse(stored).sourceChannelId).toBeUndefined();
  });

  it('strips a key the schema does not declare', () => {
    const parsed = storedReferencedMessageSchema.parse({ ...stored, inventedField: 'gone' });

    expect(parsed).not.toHaveProperty('inventedField');
  });

  it('survives nested inside messageMetadata, which is the shape actually stored', () => {
    const parsed = messageMetadataSchema.parse({ referencedMessages: [stored] });

    expect(parsed.referencedMessages?.[0].attachmentEnrichment).toEqual(
      stored.attachmentEnrichment
    );
  });

  /**
   * The Zod strip is invisible to a mocked client: an undeclared key is deleted
   * before any consumer sees it, so a forward would silently render
   * unattributed again with every unit test still green. `isForwarded` was lost
   * exactly this way once (see the regression tests in schemas.test.ts); these
   * pin the survival of its successor at the boundary itself.
   */
  it('preserves forwardedFrom through the boundary parse', () => {
    const parsed = messageMetadataSchema.parse({
      isForwarded: true,
      forwardedFrom: {
        authorName: 'COLD',
        authorId: '1472768398135001108',
        timestamp: '2026-08-18T11:13:53.053Z',
        channelName: 'lilith',
      },
    });

    expect(parsed.forwardedFrom).toEqual({
      authorName: 'COLD',
      authorId: '1472768398135001108',
      timestamp: '2026-08-18T11:13:53.053Z',
      channelName: 'lilith',
    });
  });

  it('accepts a partially-resolved origin and a forward with none at all', () => {
    // The original was unreadable but the snapshot still carried its post time.
    expect(
      messageMetadataSchema.parse({
        forwardedFrom: { timestamp: '2026-08-18T11:13:53.053Z' },
      }).forwardedFrom
    ).toEqual({ timestamp: '2026-08-18T11:13:53.053Z' });

    // A row written before this field existed stays valid and simply has none.
    expect(messageMetadataSchema.parse({ isForwarded: true }).forwardedFrom).toBeUndefined();
  });
});
