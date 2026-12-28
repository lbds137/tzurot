import { describe, it, expect } from 'vitest';
import {
  USER_REFERENCE_PATTERNS,
  RESOLVABLE_PERSONALITY_FIELDS,
  replaceImportedMentions,
  setPersonalityField,
} from './UserReferencePatterns.js';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';

describe('UserReferencePatterns', () => {
  describe('USER_REFERENCE_PATTERNS', () => {
    describe('SHAPES_MARKDOWN', () => {
      it('should match @[username](user:uuid) format', () => {
        const text = '@[lbds137](user:98a94b95-cbd0-430b-8be2-602e1c75d8b0)';
        const matches = [...text.matchAll(USER_REFERENCE_PATTERNS.SHAPES_MARKDOWN)];

        expect(matches).toHaveLength(1);
        expect(matches[0][1]).toBe('lbds137');
        expect(matches[0][2]).toBe('98a94b95-cbd0-430b-8be2-602e1c75d8b0');
      });

      it('should match multiple shapes references', () => {
        const text =
          '@[alice](user:11111111-1111-1111-1111-111111111111) and @[bob](user:22222222-2222-2222-2222-222222222222)';
        const matches = [...text.matchAll(USER_REFERENCE_PATTERNS.SHAPES_MARKDOWN)];

        expect(matches).toHaveLength(2);
      });

      it('should not match invalid UUIDs', () => {
        const text = '@[user](user:not-a-uuid)';
        const matches = [...text.matchAll(USER_REFERENCE_PATTERNS.SHAPES_MARKDOWN)];

        expect(matches).toHaveLength(0);
      });
    });
  });

  describe('replaceImportedMentions', () => {
    const UUID_A = '11111111-1111-1111-1111-111111111111';
    const UUID_B = '22222222-2222-2222-2222-222222222222';

    it('replaces several imported mentions, each with its written name', () => {
      const text = `@[alice](user:${UUID_A}) met @[bob](user:${UUID_B}) and @[alice](user:${UUID_A})`;

      expect(replaceImportedMentions(text)).toBe('alice met bob and alice');
    });

    it('uses nameFor when it returns a name, and the written name when it returns undefined', () => {
      const text = `@[alice](user:${UUID_A}) and @[bob](user:${UUID_B})`;
      const nameFor = (uuid: string): string | undefined =>
        uuid === UUID_A ? 'Alicia' : undefined;

      expect(replaceImportedMentions(text, nameFor)).toBe('Alicia and bob');
    });

    it('inserts a name containing $& and $1 literally', () => {
      const text = `hi @[alice](user:${UUID_A})`;

      expect(replaceImportedMentions(text, () => 'A$&B$1C')).toBe('hi A$&B$1C');
    });

    it('returns the same text when there is no imported mention', () => {
      const text = 'mail me at a@b.com, @everyone, <@278863839632818186>, @lbds137';

      expect(replaceImportedMentions(text, () => 'unused')).toBe(text);
    });

    it('leaves a discord mention and a bare @username untouched beside an imported one', () => {
      const text = `<@278863839632818186> @lbds137 @[alice](user:${UUID_A})`;

      expect(replaceImportedMentions(text)).toBe('<@278863839632818186> @lbds137 alice');
    });
  });

  describe('RESOLVABLE_PERSONALITY_FIELDS', () => {
    it('should include systemPrompt and characterInfo', () => {
      expect(RESOLVABLE_PERSONALITY_FIELDS).toContain('systemPrompt');
      expect(RESOLVABLE_PERSONALITY_FIELDS).toContain('characterInfo');
    });
  });

  describe('setPersonalityField', () => {
    it('should set a field on the personality object', () => {
      const personality = { systemPrompt: 'original' } as LoadedPersonality;
      setPersonalityField(personality, 'systemPrompt', 'updated');

      expect(personality.systemPrompt).toBe('updated');
    });
  });
});
