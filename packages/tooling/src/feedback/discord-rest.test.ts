/**
 * Tests for Discord REST helpers used by feedback:cleanup-posts.
 */

import { describe, it, expect, vi } from 'vitest';
import {
  deleteDiscordMessage,
  fetchBotUserId,
  fetchChannelMessages,
  type DiscordChannelMessage,
} from './discord-rest.js';

describe('Discord REST helpers (SSRF URL encoding + rate limits)', () => {
  it('encodes channelId and before cursor with encodeURIComponent and retries on 429', async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    const page1: DiscordChannelMessage[] = Array.from({ length: 100 }, (_, i) => ({
      id: `830000000000000${String(200 - i).padStart(3, '0')}`,
      timestamp: '2026-12-01T00:00:00Z',
    }));
    page1[99] = { id: 'bad/id?x=1', timestamp: '2026-12-01T00:00:00Z' };

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ retry_after: 0.5 }), {
          status: 429,
          headers: { 'retry-after': '0.5' },
        })
      )
      .mockResolvedValueOnce(new Response(JSON.stringify(page1), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify([]), { status: 200 }));

    const messages = await fetchChannelMessages({
      channelId: 'chan/1?foo=bar',
      discordToken: 'fake-bot-token',
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch,
      sleep,
    });

    expect(messages).toHaveLength(100);
    expect(sleep).toHaveBeenCalledWith(500);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain(
      '/channels/chan%2F1%3Ffoo%3Dbar/messages?limit=100'
    );
    expect(String(fetchMock.mock.calls[2]?.[0])).toContain('before=bad%2Fid%3Fx%3D1');
  });

  it('encodes messageId on DELETE, treats 404 and code 10008 as already_gone, and retries 429', async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ retry_after: 0.25 }), {
          status: 429,
          headers: { 'retry-after': '0.25' },
        })
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 10008 }), { status: 400 }))
      .mockResolvedValueOnce(new Response('server error', { status: 500 }));

    await expect(
      deleteDiscordMessage({
        channelId: 'chan/1',
        messageId: 'msg/1#frag',
        discordToken: 'fake-bot-token',
        fetchImpl: fetchMock as unknown as typeof globalThis.fetch,
        sleep,
      })
    ).resolves.toBe('deleted');
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain(
      '/channels/chan%2F1/messages/msg%2F1%23frag'
    );
    expect(sleep).toHaveBeenCalledWith(250);

    await expect(
      deleteDiscordMessage({
        channelId: 'chan1',
        messageId: 'msg2',
        discordToken: 'fake-bot-token',
        fetchImpl: fetchMock as unknown as typeof globalThis.fetch,
        sleep,
      })
    ).resolves.toBe('already_gone');

    await expect(
      deleteDiscordMessage({
        channelId: 'chan1',
        messageId: 'msg3',
        discordToken: 'fake-bot-token',
        fetchImpl: fetchMock as unknown as typeof globalThis.fetch,
        sleep,
      })
    ).resolves.toBe('already_gone');

    await expect(
      deleteDiscordMessage({
        channelId: 'chan1',
        messageId: 'msg4',
        discordToken: 'fake-bot-token',
        fetchImpl: fetchMock as unknown as typeof globalThis.fetch,
        sleep,
      })
    ).resolves.toBe('failed');
  });

  it('fetchBotUserId returns the authenticated bot id, retries 429, and rejects invalid responses', async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ retry_after: 0.4 }), {
          status: 429,
          headers: { 'retry-after': '0.4' },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: '999000000000000001' }), { status: 200 })
      )
      .mockResolvedValueOnce(new Response('unauthorized', { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: '' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ username: 'bot' }), { status: 200 }));

    await expect(
      fetchBotUserId({
        discordToken: 'fake-bot-token',
        fetchImpl: fetchMock as unknown as typeof globalThis.fetch,
        sleep,
      })
    ).resolves.toBe('999000000000000001');
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('https://discord.com/api/v10/users/@me');
    expect(sleep).toHaveBeenCalledWith(400);

    await expect(
      fetchBotUserId({
        discordToken: 'fake-bot-token',
        fetchImpl: fetchMock as unknown as typeof globalThis.fetch,
        sleep,
      })
    ).rejects.toThrow(/HTTP 401/);

    await expect(
      fetchBotUserId({
        discordToken: 'fake-bot-token',
        fetchImpl: fetchMock as unknown as typeof globalThis.fetch,
        sleep,
      })
    ).rejects.toThrow(/valid bot user id/);

    await expect(
      fetchBotUserId({
        discordToken: 'fake-bot-token',
        fetchImpl: fetchMock as unknown as typeof globalThis.fetch,
        sleep,
      })
    ).rejects.toThrow(/valid bot user id/);
  });
});
