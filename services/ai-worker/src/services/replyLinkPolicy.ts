/**
 * Reply link policy for ai-worker.
 *
 * A link the character was not given is sent in angle brackets, so Discord
 * shows no preview. Only links standing in the user's own message or the
 * character's own card fields count as given; shared system prompt text,
 * referenced messages, attachments, history, and memories do not.
 */

import { type MessageContent } from '@tzurot/common-types/types/ai';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { bracketUngivenLinks, extractLinks } from '@tzurot/common-types/utils/replyLinks';

const CARD_LINK_FIELDS = [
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

function collectGivenLinks(message: MessageContent, personality: LoadedPersonality): Set<string> {
  const given = new Set<string>();
  const messageText = typeof message === 'string' ? message : message.content;
  for (const link of extractLinks(messageText)) {
    given.add(link);
  }
  for (const field of CARD_LINK_FIELDS) {
    const value = personality[field];
    if (typeof value === 'string' && value.length > 0) {
      for (const link of extractLinks(value)) {
        given.add(link);
      }
    }
  }
  return given;
}

/** Wrap links in `reply` that were not given in `message` or `personality`'s card fields. */
export function bracketReplyLinks(
  reply: string,
  message: MessageContent,
  personality: LoadedPersonality
): string {
  return bracketUngivenLinks(reply, collectGivenLinks(message, personality));
}
