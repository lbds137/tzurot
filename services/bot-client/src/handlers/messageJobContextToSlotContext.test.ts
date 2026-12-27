import { describe, it, expect } from 'vitest';
import type { Message } from 'discord.js';
import type { ModeEndedNotice } from '@tzurot/common-types/types/memory-modes';
import { messageJobContextToSlotContext } from './messageJobContextToSlotContext.js';
import type { MessageJobContext } from '../services/JobTracker.js';

function buildJobContext(overrides: Partial<MessageJobContext> = {}): MessageJobContext {
  return {
    kind: 'message',
    message: { author: { id: 'author-1' } } as unknown as Message,
    channel: { id: 'channel-1' } as any,
    guildId: 'guild-1',
    clientId: 'bot-1',
    personality: { id: 'p-1', name: 'Testy' } as any,
    personaId: 'persona-1',
    userMessageContent: 'hello',
    userMessageTime: new Date('2026-05-15T10:00:00Z'),
    ...overrides,
  } as MessageJobContext;
}

describe('messageJobContextToSlotContext', () => {
  it('projects every field through unchanged', () => {
    const jobContext = buildJobContext({ isAutoResponse: true });

    const result = messageJobContextToSlotContext(jobContext);

    expect(result).toEqual({
      message: jobContext.message,
      channel: jobContext.channel,
      guildId: jobContext.guildId,
      clientId: jobContext.clientId,
      personality: jobContext.personality,
      personaId: jobContext.personaId,
      userMessageContent: jobContext.userMessageContent,
      userMessageTime: jobContext.userMessageTime,
      isAutoResponse: true,
      recipientUserId: 'author-1',
    });
  });

  it('defaults isAutoResponse to false when the source field is missing', () => {
    const jobContext = buildJobContext();
    delete (jobContext as { isAutoResponse?: boolean }).isAutoResponse;

    const result = messageJobContextToSlotContext(jobContext);

    expect(result.isAutoResponse).toBe(false);
  });

  it('falls back recipientUserId to empty string when the message has no author', () => {
    const jobContext = buildJobContext({
      message: {} as unknown as Message,
    });

    const result = messageJobContextToSlotContext(jobContext);

    expect(result.recipientUserId).toBe('');
  });

  it('copies non-empty skippedTriggerMessageIds and omits empty or absent arrays', () => {
    const withSkips = messageJobContextToSlotContext(
      buildJobContext({ skippedTriggerMessageIds: ['111111111111111111', '222222222222222222'] })
    );
    expect(withSkips.skippedTriggerMessageIds).toEqual([
      '111111111111111111',
      '222222222222222222',
    ]);

    const withEmpty = messageJobContextToSlotContext(
      buildJobContext({ skippedTriggerMessageIds: [] })
    );
    expect(withEmpty).not.toHaveProperty('skippedTriggerMessageIds');
  });

  it('forwards endedMode when present and omits it when absent', () => {
    const endedMode: ModeEndedNotice = {
      endedMode: 'fresh',
      remainingMode: 'normal',
      scope: 'character',
      endedAt: '2026-12-27T12:30:00.000Z',
      ackMarkers: [
        {
          target: '550e8400-e29b-41d4-a716-446655440002',
          switchName: 'fresh',
          endsAt: '2026-12-27T12:30:00.000Z',
        },
      ],
    };

    const withEnded = messageJobContextToSlotContext(buildJobContext({ endedMode }));
    expect(withEnded.endedMode).toEqual(endedMode);

    const withoutEnded = messageJobContextToSlotContext(buildJobContext());
    expect(withoutEnded).not.toHaveProperty('endedMode');
  });
});
