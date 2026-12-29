/**
 * Unit tests for `loadQuotingRows`: empty short-circuit and stored quote
 * snapshot extraction filtered to deleted Discord message ids.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { type Prisma } from '@tzurot/common-types/services/prisma';
import { msToSnowflake } from '@tzurot/common-types/utils/snowflakeTime';
import { loadQuotingRows, loadQuotingRowsByAuthor } from './quotingRows.js';

const BASE_MS = Date.parse('2026-06-01T12:00:00.000Z');
const sf = (offsetSec: number): string => String(msToSnowflake(BASE_MS + offsetSec * 1000));

function makePrismaMock() {
  const tx = {
    conversationHistory: {
      findMany: vi.fn().mockResolvedValue([]),
    },
  };
  return {
    tx,
    txClient: tx as unknown as Prisma.TransactionClient,
  };
}

describe('loadQuotingRows', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns an empty array with no query when rowIds is empty', async () => {
    const { tx, txClient } = makePrismaMock();

    const result = await loadQuotingRows(txClient, [], new Set([sf(10)]));

    expect(result).toEqual([]);
    expect(tx.conversationHistory.findMany).not.toHaveBeenCalled();
  });

  it('queries quoting rows and extracts only references matching deletedIds', async () => {
    const deletedId = sf(10);
    const survivingId = sf(11);
    const { tx, txClient } = makePrismaMock();
    tx.conversationHistory.findMany.mockResolvedValueOnce([
      {
        channelId: 'ch-2',
        personalityId: 'pers-2',
        personaId: 'persona-2',
        discordMessageId: ['d-q1'],
        messageMetadata: {
          referencedMessages: [
            { discordMessageId: survivingId, content: 'keep me' },
            { discordMessageId: deletedId, content: 'deleted text' },
          ],
        },
      },
    ]);

    const result = await loadQuotingRows(txClient, ['q1'], new Set([deletedId]));

    expect(tx.conversationHistory.findMany).toHaveBeenCalledWith({
      where: { id: { in: ['q1'] } },
      select: {
        channelId: true,
        personalityId: true,
        personaId: true,
        discordMessageId: true,
        messageMetadata: true,
      },
      take: 1,
    });
    expect(result).toEqual([
      {
        channelId: 'ch-2',
        personalityId: 'pers-2',
        personaId: 'persona-2',
        discordMessageIds: ['d-q1'],
        quotedReferences: [{ discordMessageId: deletedId, storedTexts: ['deleted text'] }],
      },
    ]);
  });
});

describe('loadQuotingRowsByAuthor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns an empty array with no query when rowIds or authorDiscordId is empty', async () => {
    const { tx, txClient } = makePrismaMock();

    expect(await loadQuotingRowsByAuthor(txClient, [], '900000000000000071')).toEqual([]);
    expect(await loadQuotingRowsByAuthor(txClient, ['q1'], '')).toEqual([]);
    expect(tx.conversationHistory.findMany).not.toHaveBeenCalled();
  });

  it('queries quoting rows with id and extracts only references authored by authorDiscordId', async () => {
    const { tx, txClient } = makePrismaMock();
    tx.conversationHistory.findMany.mockResolvedValueOnce([
      {
        id: 'q1',
        channelId: 'ch-2',
        personalityId: 'pers-2',
        personaId: 'persona-2',
        discordMessageId: ['d-q1'],
        messageMetadata: {
          referencedMessages: [
            {
              discordMessageId: 'd-keep',
              authorDiscordId: '900000000000000099',
              content: 'keep me',
            },
            {
              discordMessageId: 'd-drop',
              authorDiscordId: '900000000000000071',
              content: 'alice quote',
            },
          ],
        },
      },
    ]);

    const result = await loadQuotingRowsByAuthor(txClient, ['q1'], '900000000000000071');

    expect(tx.conversationHistory.findMany).toHaveBeenCalledWith({
      where: { id: { in: ['q1'] } },
      select: {
        id: true,
        channelId: true,
        personalityId: true,
        personaId: true,
        discordMessageId: true,
        messageMetadata: true,
      },
      take: 1,
    });
    expect(result).toEqual([
      {
        id: 'q1',
        channelId: 'ch-2',
        personalityId: 'pers-2',
        personaId: 'persona-2',
        discordMessageIds: ['d-q1'],
        quotedReferences: [{ discordMessageId: 'd-drop', storedTexts: ['alice quote'] }],
      },
    ]);
  });
});
