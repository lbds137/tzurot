/**
 * Tests for verifyUserCanAccessChannel
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ChannelType, PermissionsBitField, type Channel } from 'discord.js';
import { getChannelGuildId, verifyUserCanAccessChannel } from './channelAccess.js';

const USER_ID = 'user-123';

function createGuildChannel(
  overrides: {
    id?: string;
    membersFetch?: ReturnType<typeof vi.fn>;
    permissionsFor?: ReturnType<typeof vi.fn>;
    isThread?: boolean;
    type?: ChannelType;
    threadMembersFetch?: ReturnType<typeof vi.fn>;
    guild?: unknown;
  } = {}
): {
  channel: Channel;
  membersFetch: ReturnType<typeof vi.fn>;
  permissionsFor: ReturnType<typeof vi.fn>;
  permissionsHas: ReturnType<typeof vi.fn>;
  threadMembersFetch: ReturnType<typeof vi.fn>;
} {
  const membersFetch = overrides.membersFetch ?? vi.fn().mockResolvedValue({ id: USER_ID });
  const permissionsHas = vi.fn(() => true);
  const permissionsFor = overrides.permissionsFor ?? vi.fn(() => ({ has: permissionsHas }));
  const threadMembersFetch =
    overrides.threadMembersFetch ?? vi.fn().mockResolvedValue({ id: USER_ID });

  const guild =
    'guild' in overrides
      ? overrides.guild
      : {
          id: 'guild-123',
          members: { fetch: membersFetch },
        };

  const channel = {
    id: overrides.id ?? 'channel-123',
    type: overrides.type ?? ChannelType.GuildText,
    isDMBased: vi.fn(() => false),
    isThread: vi.fn(() => overrides.isThread ?? false),
    guild,
    permissionsFor,
    members: { fetch: threadMembersFetch },
  } as unknown as Channel;

  return { channel, membersFetch, permissionsFor, permissionsHas, threadMembersFetch };
}

describe('verifyUserCanAccessChannel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('missing or empty userId', () => {
    it.each([
      { label: 'undefined', value: undefined },
      { label: 'empty string', value: '' },
      { label: 'whitespace-only string', value: '   ' },
    ])('returns false when userId is $label', async ({ value }) => {
      const { channel, membersFetch } = createGuildChannel();

      const result = await verifyUserCanAccessChannel(channel, value);

      expect(result).toBe(false);
      expect(membersFetch).not.toHaveBeenCalled();
    });
  });

  describe('DM channels', () => {
    it('returns true when DM recipientId matches userId', async () => {
      const channel = {
        id: 'dm-1',
        isDMBased: vi.fn(() => true),
        recipientId: USER_ID,
      } as unknown as Channel;

      await expect(verifyUserCanAccessChannel(channel, USER_ID)).resolves.toBe(true);
    });

    it('returns false when DM recipientId does not match userId', async () => {
      const channel = {
        id: 'dm-1',
        isDMBased: vi.fn(() => true),
        recipientId: 'other-user-456',
      } as unknown as Channel;

      await expect(verifyUserCanAccessChannel(channel, USER_ID)).resolves.toBe(false);
    });

    it('returns false when DM recipientId is missing', async () => {
      const channel = {
        id: 'dm-1',
        isDMBased: vi.fn(() => true),
        recipientId: undefined,
      } as unknown as Channel;

      await expect(verifyUserCanAccessChannel(channel, USER_ID)).resolves.toBe(false);
    });
  });

  describe('guild channels', () => {
    it('returns true when member has ViewChannel and ReadMessageHistory', async () => {
      const { channel, membersFetch, permissionsFor, permissionsHas } = createGuildChannel();

      const result = await verifyUserCanAccessChannel(channel, USER_ID);

      expect(result).toBe(true);
      expect(membersFetch).toHaveBeenCalledWith(USER_ID);
      expect(permissionsFor).toHaveBeenCalledWith({ id: USER_ID });
      expect(permissionsHas).toHaveBeenCalledWith([
        PermissionsBitField.Flags.ViewChannel,
        PermissionsBitField.Flags.ReadMessageHistory,
      ]);
    });

    it('returns false when member lacks ViewChannel', async () => {
      const permissionsHas = vi.fn((flags: bigint[]) => {
        return !flags.includes(PermissionsBitField.Flags.ViewChannel);
      });
      const { channel } = createGuildChannel({
        permissionsFor: vi.fn(() => ({ has: permissionsHas })),
      });

      await expect(verifyUserCanAccessChannel(channel, USER_ID)).resolves.toBe(false);
    });

    it('returns false when member has ViewChannel but lacks ReadMessageHistory', async () => {
      const permissionsHas = vi.fn((flags: bigint[]) => {
        return !flags.includes(PermissionsBitField.Flags.ReadMessageHistory);
      });
      const { channel } = createGuildChannel({
        permissionsFor: vi.fn(() => ({ has: permissionsHas })),
      });

      await expect(verifyUserCanAccessChannel(channel, USER_ID)).resolves.toBe(false);
    });

    it('returns false when guild members.fetch rejects', async () => {
      const { channel, permissionsFor } = createGuildChannel({
        membersFetch: vi.fn().mockRejectedValue(new Error('Unknown Member')),
      });

      await expect(verifyUserCanAccessChannel(channel, USER_ID)).resolves.toBe(false);
      expect(permissionsFor).not.toHaveBeenCalled();
    });

    it.each([
      { label: 'null', value: null },
      { label: 'undefined', value: undefined },
    ])('returns false when guild members.fetch resolves $label', async ({ value }) => {
      const { channel, permissionsFor } = createGuildChannel({
        membersFetch: vi.fn().mockResolvedValue(value),
      });

      await expect(verifyUserCanAccessChannel(channel, USER_ID)).resolves.toBe(false);
      expect(permissionsFor).not.toHaveBeenCalled();
    });

    it('returns false when permissionsFor returns null', async () => {
      const { channel } = createGuildChannel({
        permissionsFor: vi.fn(() => null),
      });

      await expect(verifyUserCanAccessChannel(channel, USER_ID)).resolves.toBe(false);
    });
  });

  describe('threads', () => {
    it('returns true for private thread when user is a thread member', async () => {
      const { channel, threadMembersFetch } = createGuildChannel({
        isThread: true,
        type: ChannelType.PrivateThread,
        threadMembersFetch: vi.fn().mockResolvedValue({ id: USER_ID }),
      });

      await expect(verifyUserCanAccessChannel(channel, USER_ID)).resolves.toBe(true);
      expect(threadMembersFetch).toHaveBeenCalledWith(USER_ID);
    });

    it('returns false for private thread when user is not a thread member', async () => {
      const { channel, threadMembersFetch } = createGuildChannel({
        isThread: true,
        type: ChannelType.PrivateThread,
        threadMembersFetch: vi.fn().mockRejectedValue(new Error('Unknown Member')),
      });

      await expect(verifyUserCanAccessChannel(channel, USER_ID)).resolves.toBe(false);
      expect(threadMembersFetch).toHaveBeenCalledWith(USER_ID);
    });

    it('returns true for public thread without fetching thread members', async () => {
      const { channel, threadMembersFetch } = createGuildChannel({
        isThread: true,
        type: ChannelType.PublicThread,
      });

      await expect(verifyUserCanAccessChannel(channel, USER_ID)).resolves.toBe(true);
      expect(threadMembersFetch).not.toHaveBeenCalled();
    });
  });

  describe('unexpected channel states and errors', () => {
    it('returns false when non-DM channel has null guild', async () => {
      const { channel } = createGuildChannel({ guild: null });

      await expect(verifyUserCanAccessChannel(channel, USER_ID)).resolves.toBe(false);
    });

    it('returns false when channel has neither DM nor guild property', async () => {
      const channel = {
        id: 'orphan-channel',
        isDMBased: vi.fn(() => false),
      } as unknown as Channel;

      await expect(verifyUserCanAccessChannel(channel, USER_ID)).resolves.toBe(false);
    });

    it('fails closed when an unexpected error is thrown', async () => {
      const { channel } = createGuildChannel({
        permissionsFor: vi.fn(() => {
          throw new Error('Unexpected Discord.js failure');
        }),
      });

      await expect(verifyUserCanAccessChannel(channel, USER_ID)).resolves.toBe(false);
    });
  });
});

describe('getChannelGuildId', () => {
  it('returns guildId when present as a string', () => {
    const channel = { id: 'ch-1', guildId: 'guild-1' } as unknown as Channel;
    expect(getChannelGuildId(channel)).toBe('guild-1');
  });

  it('falls back to guild.id when guildId is absent', () => {
    const channel = { id: 'ch-1', guild: { id: 'guild-2' } } as unknown as Channel;
    expect(getChannelGuildId(channel)).toBe('guild-2');
  });

  it('returns null for DM or non-guild channels', () => {
    const dmChannel = { id: 'dm-1' } as unknown as Channel;
    const nullGuildChannel = { id: 'ch-2', guild: null } as unknown as Channel;
    expect(getChannelGuildId(dmChannel)).toBeNull();
    expect(getChannelGuildId(nullGuildChannel)).toBeNull();
  });
});
