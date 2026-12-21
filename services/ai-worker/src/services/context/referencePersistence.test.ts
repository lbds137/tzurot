import { describe, it, expect, vi, beforeEach } from 'vitest';
import { type StoredReferencedMessage } from '@tzurot/common-types/types/schemas/message';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { writeTriggerReferences } from '@tzurot/conversation-history';
import { persistBuiltReferences } from './referencePersistence.js';

vi.mock('@tzurot/conversation-history', () => ({ writeTriggerReferences: vi.fn() }));

const reference: StoredReferencedMessage = {
  discordMessageId: 'ref-1',
  authorUsername: 'alice',
  authorDisplayName: 'Alice',
  content: 'quoted text',
  timestamp: '2026-07-31T12:00:00.000Z',
  locationContext: '',
  attachmentEnrichment: [{ url: 'https://cdn/a.png', kind: 'image', description: 'a cat' }],
};

describe('persistBuiltReferences', () => {
  const writeTriggerReferencesMock = vi.mocked(writeTriggerReferences);
  const prisma = {} as PrismaClient;

  beforeEach(() => {
    writeTriggerReferencesMock.mockReset().mockResolvedValue(1);
  });

  it('forwards the references and the trigger id to the history write', async () => {
    await persistBuiltReferences({
      prisma,
      references: [reference],
      personalityId: 'personality-1',
      scope: {
        channelId: 'chan-1',
        activePersonaId: 'persona-1',
        triggerMessageId: 'discord-42',
      },
    });

    expect(writeTriggerReferencesMock).toHaveBeenCalledWith(
      prisma,
      { channelId: 'chan-1', personalityId: 'personality-1', personaId: 'persona-1' },
      [reference],
      'discord-42'
    );
  });

  it('does nothing when the turn quoted nothing', async () => {
    await persistBuiltReferences({
      prisma,
      references: [],
      personalityId: 'personality-1',
      scope: { channelId: 'chan-1', activePersonaId: 'persona-1' },
    });

    expect(writeTriggerReferencesMock).not.toHaveBeenCalled();
  });

  it('skips an anonymous summon, which has no history row of its own', async () => {
    await persistBuiltReferences({
      prisma,
      references: [reference],
      personalityId: 'personality-1',
      scope: { channelId: 'chan-1', activePersonaId: undefined },
    });

    expect(writeTriggerReferencesMock).not.toHaveBeenCalled();
  });

  it('skips when there is no channel to scope the row by', async () => {
    await persistBuiltReferences({
      prisma,
      references: [reference],
      personalityId: 'personality-1',
      scope: { channelId: '', activePersonaId: 'persona-1' },
    });

    expect(writeTriggerReferencesMock).not.toHaveBeenCalled();
  });

  it('in a guild channel, persists only same-channel refs and drops cross-channel and untagged refs', async () => {
    const sameChannelRef: StoredReferencedMessage = {
      ...reference,
      discordMessageId: 'ref-same',
      sourceChannelId: 'chan-1',
    };
    const crossChannelRef: StoredReferencedMessage = {
      ...reference,
      discordMessageId: 'ref-other',
      sourceChannelId: 'chan-2',
    };
    const untaggedRef: StoredReferencedMessage = {
      ...reference,
      discordMessageId: 'ref-untagged',
    };

    await persistBuiltReferences({
      prisma,
      references: [sameChannelRef, crossChannelRef, untaggedRef],
      personalityId: 'personality-1',
      scope: {
        channelId: 'chan-1',
        serverId: 'guild-1',
        activePersonaId: 'persona-1',
        triggerMessageId: 'discord-42',
      },
    });

    expect(writeTriggerReferencesMock).toHaveBeenCalledWith(
      prisma,
      { channelId: 'chan-1', personalityId: 'personality-1', personaId: 'persona-1' },
      [sameChannelRef],
      'discord-42'
    );
  });

  it('in a guild channel, skips writeTriggerReferences when all refs are filtered out', async () => {
    const crossChannelRef: StoredReferencedMessage = {
      ...reference,
      discordMessageId: 'ref-other',
      sourceChannelId: 'chan-2',
    };
    const untaggedRef: StoredReferencedMessage = {
      ...reference,
      discordMessageId: 'ref-untagged',
    };

    await persistBuiltReferences({
      prisma,
      references: [crossChannelRef, untaggedRef],
      personalityId: 'personality-1',
      scope: {
        channelId: 'chan-1',
        serverId: 'guild-1',
        activePersonaId: 'persona-1',
        triggerMessageId: 'discord-42',
      },
    });

    expect(writeTriggerReferencesMock).not.toHaveBeenCalled();
  });

  it('in a DM channel (serverId undefined), persists cross-channel and untagged refs', async () => {
    const crossChannelRef: StoredReferencedMessage = {
      ...reference,
      discordMessageId: 'ref-other',
      sourceChannelId: 'chan-2',
    };
    const untaggedRef: StoredReferencedMessage = {
      ...reference,
      discordMessageId: 'ref-untagged',
    };

    await persistBuiltReferences({
      prisma,
      references: [crossChannelRef, untaggedRef],
      personalityId: 'personality-1',
      scope: {
        channelId: 'dm-1',
        serverId: undefined,
        activePersonaId: 'persona-1',
        triggerMessageId: 'discord-42',
      },
    });

    expect(writeTriggerReferencesMock).toHaveBeenCalledWith(
      prisma,
      { channelId: 'dm-1', personalityId: 'personality-1', personaId: 'persona-1' },
      [crossChannelRef, untaggedRef],
      'discord-42'
    );
  });
});
