import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MessageRole } from '@tzurot/common-types/constants/message';
import type { ConversationMessage } from '@tzurot/common-types/types/conversationMessage';
import { markLiveOnlyMessages } from './liveOnlyMarking.js';

const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('@tzurot/common-types/utils/logger', () => ({
  createLogger: () => mockLogger,
}));

const CHANNEL = 'chan-1';
const DAY_MS = 24 * 60 * 60 * 1000;

function userMsg(overrides: Partial<ConversationMessage> = {}): ConversationMessage {
  return {
    id: 'row-live',
    role: MessageRole.User,
    content: 'hello',
    createdAt: new Date('2026-12-27T10:00:00Z'),
    personaId: 'persona-a',
    discordMessageId: ['111'],
    channelId: CHANNEL,
    guildId: 'guild-1',
    ...overrides,
  };
}

function assistantMsg(overrides: Partial<ConversationMessage> = {}): ConversationMessage {
  return userMsg({ role: MessageRole.Assistant, personaId: '', ...overrides });
}

describe('markLiveOnlyMessages', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('runs no lookup when no live user message is a candidate', async () => {
    const dataSource = { getStoredTurnMessageIds: vi.fn() };
    const stored = userMsg({ id: 'stored', discordMessageId: ['111'] });

    const result = await markLiveOnlyMessages(
      [userMsg({ discordMessageId: ['111'] })],
      [stored],
      CHANNEL,
      dataSource
    );

    expect(dataSource.getStoredTurnMessageIds).not.toHaveBeenCalled();
    expect(result[0]?.liveOnly).toBeUndefined();
  });

  it('passes the channel, the candidate ids and a bound one day before the oldest candidate', async () => {
    const dataSource = { getStoredTurnMessageIds: vi.fn().mockResolvedValue([]) };
    const older = userMsg({
      discordMessageId: ['111'],
      createdAt: new Date('2026-12-27T10:00:00Z'),
    });
    const newer = userMsg({
      personaId: 'persona-b',
      discordMessageId: ['222'],
      createdAt: new Date('2026-12-28T09:00:00Z'),
    });

    await markLiveOnlyMessages([older, newer], [], CHANNEL, dataSource);

    expect(dataSource.getStoredTurnMessageIds).toHaveBeenCalledTimes(1);
    expect(dataSource.getStoredTurnMessageIds).toHaveBeenCalledWith({
      channelId: CHANNEL,
      messageIds: ['111', '222'],
      notBefore: new Date(older.createdAt.getTime() - DAY_MS),
    });
  });

  it('leaves the bound out when a candidate has an unusable date', async () => {
    const dataSource = { getStoredTurnMessageIds: vi.fn().mockResolvedValue([]) };
    const broken = userMsg({ createdAt: new Date('not a date') });

    await markLiveOnlyMessages([broken], [], CHANNEL, dataSource);

    expect(dataSource.getStoredTurnMessageIds).toHaveBeenCalledWith({
      channelId: CHANNEL,
      messageIds: ['111'],
      notBefore: undefined,
    });
  });

  it('marks a candidate with no stored row and leaves one with a stored row unmarked', async () => {
    const dataSource = {
      getStoredTurnMessageIds: vi.fn().mockResolvedValue(['222']),
    };
    const nearby = userMsg({ personaId: 'persona-a', discordMessageId: ['111'] });
    const taking = userMsg({ personaId: 'persona-b', discordMessageId: ['222'] });

    const result = await markLiveOnlyMessages([nearby, taking], [], CHANNEL, dataSource);

    expect(result[0]).toEqual({ ...nearby, liveOnly: true });
    expect(result[1]).toBe(taking);
    expect(result[1]?.liveOnly).toBeUndefined();
  });

  it('treats the whole candidate set as nearby when the lookup fails, and warns without content', async () => {
    const dataSource = {
      getStoredTurnMessageIds: vi.fn().mockRejectedValue(new Error('db down')),
    };
    const first = userMsg({ personaId: 'persona-a', discordMessageId: ['111'] });
    const second = userMsg({ personaId: 'persona-b', discordMessageId: ['222'] });

    const result = await markLiveOnlyMessages([first, second], [], CHANNEL, dataSource);

    expect(result[0]?.liveOnly).toBe(true);
    expect(result[1]?.liveOnly).toBe(true);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ candidateCount: 2 }),
      expect.any(String)
    );
    // The warning carries no message content or persona names.
    const logged = JSON.stringify(mockLogger.warn.mock.calls);
    expect(logged).not.toContain('hello');
    expect(logged).not.toContain('persona-a');
  });

  it('leaves assistant messages untouched', async () => {
    const dataSource = { getStoredTurnMessageIds: vi.fn().mockResolvedValue([]) };
    const assistant = assistantMsg({ discordMessageId: ['333'] });

    const result = await markLiveOnlyMessages([assistant], [], CHANNEL, dataSource);

    expect(dataSource.getStoredTurnMessageIds).not.toHaveBeenCalled();
    expect(result[0]).toBe(assistant);
  });

  it('does not treat a user message already in the stored history as a candidate', async () => {
    const dataSource = { getStoredTurnMessageIds: vi.fn() };
    const stored = userMsg({ id: 'stored-row', discordMessageId: ['111'] });
    const live = userMsg({ discordMessageId: ['111'] });

    const result = await markLiveOnlyMessages([live], [stored], CHANNEL, dataSource);

    expect(dataSource.getStoredTurnMessageIds).not.toHaveBeenCalled();
    expect(result[0]).toBe(live);
  });
});
