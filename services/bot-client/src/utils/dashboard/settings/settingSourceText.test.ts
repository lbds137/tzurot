import { describe, it, expect } from 'vitest';
import { describeWhoDecided, safeBotName } from './settingSourceText.js';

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

describe('describeWhoDecided on a channel page', () => {
  it('says the channel override is not used when the user default wins', () => {
    expect(
      describeWhoDecided({
        level: 'channel',
        source: 'user-default',
        hasLocalOverride: true,
      })
    ).toBe('From your own defaults.' + NOT_IN_USE);
  });

  it('says the channel override is not used when the user-personality tier wins', () => {
    expect(
      describeWhoDecided({
        level: 'channel',
        source: 'user-personality',
        hasLocalOverride: true,
      })
    ).toBe('From your choice for this character.' + NOT_IN_USE);
  });

  it('says the channel chose it when the channel tier holds the value', () => {
    expect(
      describeWhoDecided({ level: 'channel', source: 'channel', hasLocalOverride: true })
    ).toBe('Set for this channel.');
  });

  it('names no unused note when the channel has no override', () => {
    expect(
      describeWhoDecided({ level: 'channel', source: 'channel', hasLocalOverride: false })
    ).toBe("From this channel's settings.");
  });
});

describe('describeWhoDecided on a user-default page', () => {
  it('says the user chose it when the user-default tier holds the value', () => {
    expect(
      describeWhoDecided({
        level: 'user-default',
        source: 'user-default',
        hasLocalOverride: true,
      })
    ).toBe('You chose this for yourself.');
  });
});

describe('safeBotName', () => {
  it('returns the fallback when the name is missing or empty', () => {
    expect(safeBotName(undefined, 'the bot')).toBe('the bot');
    expect(safeBotName('', 'the bot')).toBe('the bot');
  });

  it('returns a plain name unchanged', () => {
    expect(safeBotName('Tzurot', 'the bot')).toBe('Tzurot');
  });

  it('escapes markdown in the name so it cannot format the embed', () => {
    expect(safeBotName('Test*Bot', 'the bot')).toBe('Test\\*Bot');
  });
});
