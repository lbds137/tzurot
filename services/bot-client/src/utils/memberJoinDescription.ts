/**
 * Member join notices for model context.
 *
 * A join is a system message with no text in `message.content`, so without a
 * description it reaches a character as nothing at all: dropped from extended
 * context, and an empty quote when somebody replies to it. It renders as one
 * bracketed line, like the sticker and poll descriptions.
 *
 * A join is context only. It never wakes a character: the trigger path keeps
 * filtering through `isUserContentMessage`, which rejects the type.
 */

import { type Message, MessageType } from 'discord.js';
import { flatten } from './stickerPollDescriptions.js';

/** Whether this is Discord's "a member joined the server" system message. */
export function isMemberJoin(message: Message): boolean {
  return message.type === MessageType.UserJoin;
}

/**
 * `[<name> joined the server]`, or an empty string when the message is not a
 * join (or carries no usable name). `member` is null when the joiner has left
 * or is not cached, so the name falls back to the author's.
 */
export function describeMemberJoin(message: Message): string {
  if (!isMemberJoin(message)) {
    return '';
  }
  const name = flatten(
    message.member?.displayName ?? message.author.globalName ?? message.author.username ?? ''
  );
  return name.length === 0 ? '' : `[${name} joined the server]`;
}

/** `text` with the join line appended, or `text` unchanged for any other message. */
export function withMemberJoinDescription(message: Message, text: string): string {
  return [text, describeMemberJoin(message)].filter(part => part.length > 0).join('\n\n');
}
