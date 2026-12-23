/**
 * Seam test: the turn mode read when the user turn is saved is the one the
 * generation job carries. Runs PersonalityChatManager, MessageContextBuilder
 * and the real user-context resolver; only Discord, Redis and the gateway are
 * stood in for.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MessageContextBuilder } from './MessageContextBuilder.js';
import { PersonalityChatManager } from './character/PersonalityChatManager.js';
import { generate } from '../utils/gatewayServiceCalls.js';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import type { Message } from 'discord.js';

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      info: vi.fn(),
      debug: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

vi.mock('../utils/discordContext.js', () => ({
  extractDiscordEnvironment: vi.fn(() => ({
    guildName: 'Test Guild',
    channelName: 'general',
  })),
}));

vi.mock('../redis.js', () => ({
  redisService: {
    get: vi.fn(),
    set: vi.fn(),
    del: vi.fn(),
    exists: vi.fn(),
    expire: vi.fn(),
    setWithExpiry: vi.fn(),
    getWebhookPersonality: vi.fn(),
  },
}));

vi.mock('../utils/attachmentExtractor.js', () => ({
  extractAttachments: vi.fn(() => []),
}));

vi.mock('../handlers/MessageReferenceExtractor.js', () => ({
  MessageReferenceExtractor: class {
    extractReferencesWithReplacement = vi
      .fn()
      .mockResolvedValue({ rawReferences: [], updatedContent: 'Hello world' });
  },
}));

vi.mock('./MentionResolver.js', () => ({
  MentionResolver: class {
    resolveMentions = vi.fn();
    resolveAllMentions = vi.fn().mockReturnValue({
      processedContent: 'Hello world',
      mentionedUsers: [],
      mentionedChannels: [],
      mentionedRoles: [],
    });
  },
}));

const mockFetchRecentMessages = vi.fn();

vi.mock('./DiscordChannelFetcher.js', () => ({
  DiscordChannelFetcher: class {
    fetchRecentMessages = mockFetchRecentMessages;
    mergeWithHistory = vi.fn();
    syncWithDatabase = vi.fn();
  },
}));

vi.mock('./CrossChannelHistoryFetcher.js', () => ({
  buildKnownChannelEnvironments: vi.fn(() => ({})),
}));

vi.mock('../utils/gatewayServiceCalls.js', () => ({
  generate: vi.fn(),
}));

vi.mock('../utils/gatewayClients.js', () => ({
  clientsForUser: vi.fn(() => ({
    userClient: {
      resolveUserLlmConfig: vi.fn().mockResolvedValue({ ok: false, error: 'unavailable' }),
    },
  })),
}));

describe('turn mode through the save-then-submit chain', () => {
  const resolvedMode = { usesPast: true, leavesTrace: false, knowsYou: true };
  const arrivalMode = { usesPast: false, leavesTrace: true, knowsYou: true };
  let mockPersonality: LoadedPersonality;
  let mockMessage: Message;

  beforeEach(() => {
    vi.clearAllMocks();

    mockPersonality = {
      id: 'personality-123',
      name: 'Test Bot',
      displayName: 'Test Bot',
      slug: 'test-bot',
      systemPrompt: 'You are a helpful assistant',
      model: 'gpt-4',
      provider: 'openrouter',
      temperature: 0.7,
      maxTokens: 2000,
    } as LoadedPersonality;

    const mockMember = { displayName: 'Test Display Name' };
    mockMessage = {
      id: 'message-123',
      author: { id: 'user-123', username: 'testuser', globalName: 'Test User', bot: false },
      member: mockMember,
      guild: {
        id: 'guild-123',
        name: 'Test Guild',
        members: { fetch: vi.fn().mockResolvedValue(mockMember) },
      },
      channel: { id: 'channel-123', name: 'general', type: 0 },
      content: 'Hello world',
      attachments: Object.assign(new Map(), { some: () => false }),
      mentions: { users: new Map() },
      reference: null,
    } as unknown as Message;
  });

  it('carries the mode read at save time into the generated context through the real chain', async () => {
    const routingData = {
      userId: 'internal-user-uuid',
      personaId: 'persona-123',
      personaName: 'Test Persona',
      timezone: 'UTC',
      contextEpoch: null,
    };
    const routingContextCreate = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, data: { ...routingData, turnMode: arrivalMode } })
      .mockResolvedValueOnce({ ok: true, data: { ...routingData, turnMode: resolvedMode } });
    mockFetchRecentMessages.mockResolvedValue({ messages: [], fetchedCount: 0, keptCount: 0 });
    vi.mocked(generate).mockResolvedValue({
      jobId: 'job-1',
      requestId: 'req-1',
      duplicate: false,
    });
    const manager = new PersonalityChatManager({
      contextBuilder: new MessageContextBuilder({ routingContextCreate } as any),
      persistence: { saveUserMessage: vi.fn() } as any,
    });
    const message = { ...mockMessage, client: { user: { id: 'bot-1' } } } as unknown as Message;
    const input = {
      message,
      personality: mockPersonality,
      content: 'Hello world',
      nsfwGate: async () => true,
    };

    const saved = await manager.saveUserMessage(input);
    expect(saved).toEqual({ kind: 'saved', turnMode: arrivalMode });
    if (saved.kind !== 'saved') return;

    await manager.submitChatJob({
      ...input,
      skipUserMessageSave: true,
      turnMode: saved.turnMode,
    });

    expect(routingContextCreate).toHaveBeenCalledTimes(2);
    expect(generate).toHaveBeenCalledWith(
      mockPersonality,
      expect.objectContaining({ turnMode: arrivalMode })
    );
  });
});
