import { describe, it, expect } from 'vitest';
import { type Message, MessageType } from 'discord.js';
import {
  describeMemberJoin,
  isMemberJoin,
  withMemberJoinDescription,
} from './memberJoinDescription.js';
import { hasMessageContent } from './MessageContentBuilder.js';

interface JoinOptions {
  type?: MessageType;
  memberName?: string;
  globalName?: string | null;
  username?: string;
}

function makeMessage(options: JoinOptions = {}): Message {
  return {
    type: options.type ?? MessageType.UserJoin,
    content: '',
    member: options.memberName === undefined ? null : { displayName: options.memberName },
    author: {
      globalName: options.globalName ?? null,
      username: options.username ?? 'jason_h',
    },
    attachments: new Map(),
    embeds: [],
    stickers: new Map(),
    poll: null,
  } as unknown as Message;
}

describe('isMemberJoin', () => {
  it('accepts the join system message only', () => {
    expect(isMemberJoin(makeMessage())).toBe(true);
    expect(isMemberJoin(makeMessage({ type: MessageType.Default }))).toBe(false);
    expect(isMemberJoin(makeMessage({ type: MessageType.ChannelPinnedMessage }))).toBe(false);
  });
});

describe('describeMemberJoin', () => {
  it('names the member by their server display name first', () => {
    const message = makeMessage({ memberName: 'Jason', globalName: 'Jay' });
    expect(describeMemberJoin(message)).toBe('[Jason joined the server]');
  });

  it('falls back to the global name, then the username, when member is null', () => {
    expect(describeMemberJoin(makeMessage({ globalName: 'Jay' }))).toBe('[Jay joined the server]');
    expect(describeMemberJoin(makeMessage())).toBe('[jason_h joined the server]');
  });

  it('flattens newlines in the name', () => {
    const message = makeMessage({ memberName: 'Ja\nson' });
    expect(describeMemberJoin(message)).toBe('[Ja son joined the server]');
  });

  it('is empty for any other message type', () => {
    expect(describeMemberJoin(makeMessage({ type: MessageType.Default }))).toBe('');
  });

  it('agrees with hasMessageContent, including a blank name', () => {
    for (const message of [makeMessage(), makeMessage({ memberName: '   ' })]) {
      expect(hasMessageContent(message)).toBe(describeMemberJoin(message).length > 0);
    }
  });
});

describe('withMemberJoinDescription', () => {
  it('appends the line to existing text and leaves other messages alone', () => {
    expect(withMemberJoinDescription(makeMessage(), 'hi')).toBe(
      'hi\n\n[jason_h joined the server]'
    );
    expect(withMemberJoinDescription(makeMessage(), '')).toBe('[jason_h joined the server]');
    expect(withMemberJoinDescription(makeMessage({ type: MessageType.Default }), 'hi')).toBe('hi');
  });
});
