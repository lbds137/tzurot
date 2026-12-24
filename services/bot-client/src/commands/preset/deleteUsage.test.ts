/**
 * Tests for describeDeleteUsage: the delete-confirmation wording per usage flag.
 */

import { describe, it, expect } from 'vitest';
import { describeDeleteUsage } from './deleteUsage.js';

const NONE = {
  ownDefaultChat: false,
  ownDefaultVision: false,
  ownCharacterChat: false,
  ownCharacterVision: false,
  characterChatDefault: false,
  characterVisionDefault: false,
  otherPeople: false,
};

describe('describeDeleteUsage', () => {
  it('returns an empty list when nothing points at the preset', () => {
    expect(describeDeleteUsage(NONE)).toEqual([]);
  });

  it.each([
    ['ownDefaultChat', 'Your default chat preset'],
    ['ownDefaultVision', 'Your default vision preset'],
    ['ownCharacterChat', 'Your chat preset for one or more characters'],
    ['ownCharacterVision', 'Your vision preset for one or more characters'],
    ['characterChatDefault', 'The chat preset of one or more characters'],
    ['characterVisionDefault', 'The vision preset of one or more characters'],
    ['otherPeople', 'Settings of other people who use this preset'],
  ] as const)('gives %s its own line', (key, line) => {
    expect(describeDeleteUsage({ ...NONE, [key]: true })).toEqual([line]);
  });

  it('lists every flag in the confirmation order when all are set', () => {
    const all = {
      ownDefaultChat: true,
      ownDefaultVision: true,
      ownCharacterChat: true,
      ownCharacterVision: true,
      characterChatDefault: true,
      characterVisionDefault: true,
      otherPeople: true,
    };

    expect(describeDeleteUsage(all)).toEqual([
      'Your default chat preset',
      'Your default vision preset',
      'Your chat preset for one or more characters',
      'Your vision preset for one or more characters',
      'The chat preset of one or more characters',
      'The vision preset of one or more characters',
      'Settings of other people who use this preset',
    ]);
  });
});
