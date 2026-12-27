import { describe, it, expect } from 'vitest';
import type { MessageContent } from '@tzurot/common-types/types/ai';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { createMockPersonality } from '../test/mocks/index.js';
import { bracketReplyLinks } from './replyLinkPolicy.js';

describe('bracketReplyLinks', () => {
  it('keeps a link given in a string message bare and brackets ungiven links', () => {
    const personality = createMockPersonality();
    const reply = 'Look at https://given.example and https://other.example';

    expect(bracketReplyLinks(reply, 'Please check https://given.example', personality)).toBe(
      'Look at https://given.example and <https://other.example>'
    );
  });

  it('uses object message.content as given, but NOT referencedMessage or attachments', () => {
    const personality = createMockPersonality();
    const message: MessageContent = {
      content: 'My link is https://msg.example',
      referencedMessage: {
        author: 'Someone',
        content: 'Quoted https://ref.example',
      },
      attachments: [{ name: 'pic.png', url: 'https://att.example/pic.png', type: 'image' }],
    };
    const reply =
      'Links: https://msg.example, https://ref.example, and https://att.example/pic.png';

    expect(bracketReplyLinks(reply, message, personality)).toBe(
      'Links: https://msg.example, <https://ref.example>, and <https://att.example/pic.png>'
    );
  });

  const cardFields = [
    'characterInfo',
    'personalityTraits',
    'personalityTone',
    'personalityAge',
    'personalityAppearance',
    'personalityLikes',
    'personalityDislikes',
    'conversationalGoals',
    'conversationalExamples',
    'errorMessage',
  ] as const;

  it.each(cardFields)('treats links in card field %s as given', field => {
    const url = `https://${field.toLowerCase()}.example/page`;
    const personality: LoadedPersonality = createMockPersonality({
      [field]: `Reference: ${url}`,
    });

    expect(bracketReplyLinks(`See ${url} and https://ungiven.example`, 'hi', personality)).toBe(
      `See ${url} and <https://ungiven.example>`
    );
  });

  it('does NOT treat links in systemPrompt as given', () => {
    const personality = createMockPersonality({
      systemPrompt: 'Shared instructions mention https://sysprompt.example',
    });

    expect(bracketReplyLinks('Visit https://sysprompt.example', 'hi', personality)).toBe(
      'Visit <https://sysprompt.example>'
    );
  });
});
