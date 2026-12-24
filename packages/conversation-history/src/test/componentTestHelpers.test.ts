import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { getChannelHistoryWindow } from '../ConversationHistoryService.js';
import { fetchHistory, unexpectedLookup } from './componentTestHelpers.js';

vi.mock('../ConversationHistoryService.js', () => ({
  getChannelHistoryWindow: vi.fn(),
}));

describe('unexpectedLookup', () => {
  it('passes when nothing was looked up', () => {
    const { assertUnused } = unexpectedLookup();

    expect(() => assertUnused()).not.toThrow();
  });

  it('rejects a lookup with its message, and records the id', async () => {
    const { lookup, assertUnused } = unexpectedLookup();

    await expect(lookup('m1')).rejects.toThrow('This test expects no proxy-message lookup');
    expect(() => assertUnused()).toThrow('Unexpected proxy-message lookups: m1');
  });

  it('names every looked-up id, separated by ", ", and clears them after the throw', async () => {
    const { lookup, assertUnused } = unexpectedLookup();
    await expect(lookup('m1')).rejects.toThrow();
    await expect(lookup('m2')).rejects.toThrow();

    expect(() => assertUnused()).toThrow('Unexpected proxy-message lookups: m1, m2');
    expect(() => assertUnused()).not.toThrow();
  });
});

describe('fetchHistory', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns the window messages and drops its meta', async () => {
    const messages = [{ id: 'row-1' }, { id: 'row-2' }];
    vi.mocked(getChannelHistoryWindow).mockResolvedValue({
      messages,
      meta: { hasMore: false },
    } as unknown as Awaited<ReturnType<typeof getChannelHistoryWindow>>);
    const prisma = { marker: 'prisma' } as unknown as PrismaClient;
    const params = { channelId: 'channel-1', cap: 20, personalityId: 'personality-1' };

    const result = await fetchHistory(prisma as never, params);

    expect(getChannelHistoryWindow).toHaveBeenCalledWith(prisma, params);
    expect(result).toBe(messages);
  });
});
