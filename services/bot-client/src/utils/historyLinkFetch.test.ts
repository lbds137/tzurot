import { describe, it, expect, vi } from 'vitest';
import type { Channel, Client, Message } from 'discord.js';
import {
  resolveLinksWithConcurrency,
  type LinkFetchContext,
  type LinkToResolve,
} from './historyLinkFetch.js';

vi.mock('./MessageContentBuilder.js', () => ({
  buildMessageContent: vi.fn().mockResolvedValue({ content: 'resolved content', attachments: [] }),
}));

const TALKER_ID = 'talker-100000000000001';
const POSTER_ID = 'poster-200000000000001';

function makeFetchedMessage(): Message {
  return {
    id: 'target-1',
    content: 'linked words',
    createdAt: new Date('2026-06-01T00:00:00Z'),
    member: null,
    webhookId: null,
    author: { id: 'author-1', globalName: null, username: 'someone' },
  } as unknown as Message;
}

/** Channel double whose guild denies member lookups for the listed ids. */
function makeChannel(deniedMembers: string[] = []) {
  const membersFetch = vi.fn(async (id: string) => {
    if (deniedMembers.includes(id)) {
      throw new Error('Unknown Member');
    }
    return { id };
  });
  const messagesFetch = vi.fn().mockResolvedValue(makeFetchedMessage());
  const channel = {
    id: 'chan-1',
    isDMBased: vi.fn(() => false),
    isThread: vi.fn(() => false),
    guild: { id: 'guild-1', members: { fetch: membersFetch } },
    permissionsFor: vi.fn(() => ({ has: vi.fn(() => true) })),
    messages: { fetch: messagesFetch },
  } as unknown as Channel;
  return { channel, membersFetch, messagesFetch };
}

function makeClient(channel: Channel): Client {
  return {
    guilds: {
      cache: {
        get: vi.fn(() => ({ id: 'guild-1', channels: { cache: { get: () => channel } } })),
      },
    },
    user: undefined,
  } as unknown as Client;
}

function carrier(posterIds: string[]): LinkToResolve {
  return {
    link: {
      fullUrl: 'https://discord.com/channels/guild-1/chan-1/target-1',
      guildId: 'guild-1',
      channelId: 'chan-1',
      messageId: 'target-1',
    },
    posterIds,
    sourceMessageId: 'src-1',
  };
}

function fetchContext(client: Client): LinkFetchContext {
  return { client, fetchTimeout: 3000, invokerDiscordId: TALKER_ID, sourceGuildId: 'guild-1' };
}

describe('historyLinkFetch — resolveLinksWithConcurrency', () => {
  it('resolves when the talker and an eligible poster can both access the channel', async () => {
    const { channel, membersFetch, messagesFetch } = makeChannel();
    const results = await resolveLinksWithConcurrency(
      [carrier([POSTER_ID])],
      fetchContext(makeClient(channel)),
      5
    );

    expect(results).toHaveLength(1);
    expect(results[0].messageId).toBe('target-1');
    // Both sides of the access rule were verified against the target guild.
    expect(membersFetch).toHaveBeenCalledWith(TALKER_ID);
    expect(membersFetch).toHaveBeenCalledWith(POSTER_ID);
    expect(messagesFetch).toHaveBeenCalledWith('target-1');
  });

  it('fails closed when the carrier has no eligible poster (webhook- or bot-authored)', async () => {
    const { channel, messagesFetch } = makeChannel();
    const results = await resolveLinksWithConcurrency(
      [carrier([])],
      fetchContext(makeClient(channel)),
      5
    );

    expect(results).toHaveLength(0);
    expect(messagesFetch).not.toHaveBeenCalled();
  });

  it('fails closed when no poster can access the channel', async () => {
    const { channel, messagesFetch } = makeChannel([POSTER_ID]);
    const results = await resolveLinksWithConcurrency(
      [carrier([POSTER_ID])],
      fetchContext(makeClient(channel)),
      5
    );

    expect(results).toHaveLength(0);
    expect(messagesFetch).not.toHaveBeenCalled();
  });

  it('memoizes access checks per channel AND user within one pass', async () => {
    const { channel, membersFetch } = makeChannel();
    const client = makeClient(channel);
    // Two targets on the SAME channel, both carried by the same poster.
    const second: LinkToResolve = {
      ...carrier([POSTER_ID]),
      link: {
        fullUrl: 'https://discord.com/channels/guild-1/chan-1/target-2',
        guildId: 'guild-1',
        channelId: 'chan-1',
        messageId: 'target-2',
      },
    };

    await resolveLinksWithConcurrency([carrier([POSTER_ID]), second], fetchContext(client), 5);

    // The talker and the poster — one member fetch each despite three checks
    // (talker×2 + poster×2) across the two links.
    expect(membersFetch).toHaveBeenCalledTimes(2);
    expect(membersFetch).toHaveBeenCalledWith(TALKER_ID);
    expect(membersFetch).toHaveBeenCalledWith(POSTER_ID);
  });
});
