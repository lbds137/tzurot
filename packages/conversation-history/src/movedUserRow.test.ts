import { describe, expect, it } from 'vitest';
import { MessageRole } from '@tzurot/common-types/constants/message';
import { isMovedUserRow } from './movedUserRow.js';

describe('isMovedUserRow', () => {
  const OLDER = '100000000000000000';
  const NEWER = '200000000000000000';

  it('returns true for a user row whose first id is newer than its last id', () => {
    expect(isMovedUserRow({ role: MessageRole.User, discordMessageId: [NEWER, OLDER] })).toBe(true);
  });

  it('returns false for a single-id user row, equal ids, or ascending user ids', () => {
    expect(isMovedUserRow({ role: MessageRole.User, discordMessageId: [OLDER] })).toBe(false);
    expect(isMovedUserRow({ role: MessageRole.User, discordMessageId: [OLDER, OLDER] })).toBe(
      false
    );
    expect(isMovedUserRow({ role: MessageRole.User, discordMessageId: [OLDER, NEWER] })).toBe(
      false
    );
  });

  it('returns false for an assistant row even with descending ids', () => {
    expect(isMovedUserRow({ role: MessageRole.Assistant, discordMessageId: [NEWER, OLDER] })).toBe(
      false
    );
  });

  it('returns false when either endpoint is not a valid Discord snowflake', () => {
    expect(isMovedUserRow({ role: MessageRole.User, discordMessageId: ['bad', OLDER] })).toBe(
      false
    );
    expect(isMovedUserRow({ role: MessageRole.User, discordMessageId: [NEWER, 'bad'] })).toBe(
      false
    );
  });
});
