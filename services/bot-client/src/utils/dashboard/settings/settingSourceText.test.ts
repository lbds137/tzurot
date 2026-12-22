import { describe, it, expect } from 'vitest';
import { describeWhoDecided } from './settingSourceText.js';

const NOT_IN_USE = " The value set here isn't being used.";

describe('describeWhoDecided', () => {
  describe('the page own tier holds the value in effect', () => {
    it.each([
      ['global', 'admin', 'You chose this for everyone.'],
      ['channel', 'channel', 'Set for this channel.'],
      ['personality', 'personality', 'Set for this character.'],
      ['user-default', 'user-default', 'You chose this for yourself.'],
      ['user-personality', 'user-personality', 'You chose this for this character.'],
    ] as const)('%s page with its own source says the page chose it', (level, source, expected) => {
      expect(describeWhoDecided({ level, source, hasLocalOverride: true })).toBe(expected);
    });
  });

  describe('another tier holds the value in effect while this page has a local override', () => {
    it('appends the not-in-use note to the inherited sentence', () => {
      expect(
        describeWhoDecided({
          level: 'channel',
          source: 'personality',
          hasLocalOverride: true,
        })
      ).toBe(`From this character's settings.${NOT_IN_USE}`);
    });

    it('does not say "Set here" when a broader tier is the one in effect', () => {
      const text = describeWhoDecided({
        level: 'user-default',
        source: 'admin',
        hasLocalOverride: true,
        botName: 'TestBot',
      });
      expect(text).toBe(`From TestBot's setting for everyone.${NOT_IN_USE}`);
      expect(text).not.toContain('You chose this for yourself.');
    });

    it('appends the note when the in-effect value is the built-in default', () => {
      expect(
        describeWhoDecided({ level: 'personality', source: 'hardcoded', hasLocalOverride: true })
      ).toBe(`Built-in default.${NOT_IN_USE}`);
    });

    it('appends the note for a user-personality page whose value comes from user-default', () => {
      expect(
        describeWhoDecided({
          level: 'user-personality',
          source: 'user-default',
          hasLocalOverride: true,
        })
      ).toBe(`From your own defaults.${NOT_IN_USE}`);
    });
  });

  describe('no local override on this page', () => {
    it.each([
      ['admin', "From TestBot's setting for everyone."],
      ['personality', "From this character's settings."],
      ['channel', "From this channel's settings."],
      ['user-default', 'From your own defaults.'],
      ['user-personality', 'From your choice for this character.'],
      ['hardcoded', 'Built-in default.'],
    ] as const)('source %s reads as its inherited sentence', (source, expected) => {
      expect(
        describeWhoDecided({
          level: 'channel',
          source,
          hasLocalOverride: false,
          botName: 'TestBot',
        })
      ).toBe(expected);
    });

    it('names the page-level value as inherited when the source matches the page tier', () => {
      expect(
        describeWhoDecided({
          level: 'global',
          source: 'admin',
          hasLocalOverride: false,
          botName: 'TestBot',
        })
      ).toBe("From TestBot's setting for everyone.");
    });
  });

  describe('bot name in the admin sentence', () => {
    it('falls back to "the bot" when no name is known', () => {
      expect(
        describeWhoDecided({ level: 'channel', source: 'admin', hasLocalOverride: false })
      ).toBe("From the bot's setting for everyone.");
    });

    it('treats an empty name as absent', () => {
      expect(
        describeWhoDecided({
          level: 'channel',
          source: 'admin',
          hasLocalOverride: false,
          botName: '',
        })
      ).toBe("From the bot's setting for everyone.");
    });

    it('escapes markdown in the bot name', () => {
      expect(
        describeWhoDecided({
          level: 'channel',
          source: 'admin',
          hasLocalOverride: false,
          botName: 'Test*Bot',
        })
      ).toBe("From Test\\*Bot's setting for everyone.");
    });
  });
});
