import { describe, it, expect } from 'vitest';
import { DISCORD_LIMITS } from '@tzurot/common-types/constants/discord';
import {
  OLD_COMMAND_POINTER,
  formatEnds,
  formatModeSetReply,
  formatModeStatusReply,
  formatOldFreshDisableFallbackReply,
  formatOldFreshDisableReply,
  formatOldFreshEnableFallbackReply,
  formatOldFreshEnableReply,
  formatOldIncognitoDisableReply,
  formatOldIncognitoEnableReply,
  formatStatusLine,
  formatUntil,
  type SessionModeEntry,
} from './modeText.js';

const EXPIRES_ISO = '2026-12-25T00:00:00.000Z';
const EXPIRES_TS = `<t:${Math.floor(Date.parse(EXPIRES_ISO) / 1000)}:R>`;

function makeEntry(overrides: Partial<SessionModeEntry> = {}): SessionModeEntry {
  return {
    personalityId: 'pers-1',
    mode: 'fresh',
    expiresAt: EXPIRES_ISO,
    nextMode: 'normal',
    ...overrides,
  };
}

describe('formatEnds / formatUntil', () => {
  it('formats a non-null expiry as a Discord relative timestamp', () => {
    expect(formatEnds(EXPIRES_ISO)).toBe(EXPIRES_TS);
    expect(formatUntil(EXPIRES_ISO)).toBe(`until ${EXPIRES_TS}`);
  });

  it('formats null expiry without "until when you turn it off"', () => {
    expect(formatEnds(null)).toBe('when you turn it off');
    expect(formatUntil(null)).toBe('until you turn it off');
    expect(formatUntil(null)).not.toContain('until when');
  });
});

describe('formatModeSetReply', () => {
  it('renders the exact approved Fresh confirmation', () => {
    const reply = formatModeSetReply({
      entry: makeEntry({ mode: 'fresh' }),
      effectiveMode: 'fresh',
      previousMode: 'normal',
      characterName: 'Lilith',
    });
    expect(reply).toBe(
      [
        `🌱 **Fresh mode is on for Lilith** · ends ${EXPIRES_TS}`,
        "It won't use what it remembers about you: memories, facts, or your chats in other channels. It still knows your persona and can still see recent messages in this channel.",
        '**This chat is still remembered afterwards.** To keep nothing, choose Incognito.',
        'Change or turn off: `/memory mode set`',
      ].join('\n')
    );
  });

  it('renders the exact approved Incognito confirmation', () => {
    const reply = formatModeSetReply({
      entry: makeEntry({ mode: 'incognito', expiresAt: null, nextMode: null }),
      effectiveMode: 'incognito',
      previousMode: 'normal',
      characterName: 'Lilith',
    });
    expect(reply).toBe(
      [
        '👻 **Incognito is on for Lilith** · ends when you turn it off',
        "It starts from a blank slate and won't remember this chat. No memories are used or saved, and nothing from here shows up when you talk to it elsewhere.",
        "**What this can't do:** your messages stay in Discord, where people in this channel can read them and the character can see them while you're here. The AI provider still receives them. The bot keeps its own copy for about 30 days, and a debugging copy for 7.",
        'It still knows your persona.',
        'Change or turn off: `/memory mode set`',
      ].join('\n')
    );
  });

  it('renders the exact approved Off the record confirmation', () => {
    const reply = formatModeSetReply({
      entry: makeEntry({ mode: 'offRecord' }),
      effectiveMode: 'offRecord',
      previousMode: 'normal',
      characterName: null,
    });
    expect(reply).toBe(
      [
        `🤫 **You're off the record with all characters** · ends ${EXPIRES_TS}`,
        "It still knows you and uses what it remembers. It won't remember this chat, and nothing from here shows up when you talk to it elsewhere.",
        "**What this can't do:** your messages stay in Discord, where people in this channel can read them and the character can see them while you're here. The AI provider still receives them. The bot keeps its own copy for about 30 days, and a debugging copy for 7.",
        'Change or turn off: `/memory mode set`',
      ].join('\n')
    );
  });

  it.each(['normal', 'fresh'] as const)(
    'renders Normal without the "stays out of its memory" line when previousMode is %s',
    previousMode => {
      const reply = formatModeSetReply({
        entry: makeEntry({ mode: 'normal', expiresAt: null, nextMode: null }),
        effectiveMode: 'normal',
        previousMode,
        characterName: 'Lilith',
      });
      expect(reply).toBe(
        [
          '✅ **Back to normal with Lilith**',
          'It uses what it remembers about you, and it remembers your chats from here on.',
        ].join('\n')
      );
      expect(reply).not.toContain('stays out of its memory');
    }
  );

  it.each([
    ['offRecord', 'Off the record'],
    ['incognito', 'Incognito'],
  ] as const)(
    'appends the "stays out of its memory" line on Normal when previousMode is %s',
    (previousMode, label) => {
      const reply = formatModeSetReply({
        entry: makeEntry({ mode: 'normal', expiresAt: null, nextMode: null }),
        effectiveMode: 'normal',
        previousMode,
        characterName: 'Lilith',
      });
      expect(reply).toBe(
        [
          '✅ **Back to normal with Lilith**',
          'It uses what it remembers about you, and it remembers your chats from here on.',
          `What you said while ${label} was on stays out of its memory.`,
        ].join('\n')
      );
    }
  );

  it('escapes markdown characters in character names', () => {
    const reply = formatModeSetReply({
      entry: makeEntry({ mode: 'normal', expiresAt: null, nextMode: null }),
      effectiveMode: 'normal',
      previousMode: 'normal',
      characterName: '*Lilith*_bot',
    });
    expect(reply).toContain('\\*Lilith\\*\\_bot');
  });

  it('replaces the first line when "all" is stricter (timed expiry)', () => {
    const reply = formatModeSetReply({
      entry: makeEntry({ mode: 'normal', expiresAt: null, nextMode: null }),
      effectiveMode: 'incognito',
      previousMode: 'normal',
      characterName: 'Lilith',
      allSession: { mode: 'incognito', expiresAt: EXPIRES_ISO },
    });
    const lines = reply.split('\n');
    expect(lines[0]).toBe(
      `You set Normal for Lilith, but Incognito is on for all characters until ${EXPIRES_TS}, so Incognito applies here too.`
    );
    expect(reply).not.toContain('Back to normal');
    expect(reply).toContain("What this can't do:");
  });

  it('uses "until you turn it off" when "all" has no expiry (never "until when you turn it off")', () => {
    const reply = formatModeSetReply({
      entry: makeEntry({ mode: 'fresh' }),
      effectiveMode: 'incognito',
      previousMode: 'normal',
      characterName: 'Lilith',
      allSession: { mode: 'offRecord', expiresAt: null },
    });
    const lines = reply.split('\n');
    expect(lines[0]).toBe(
      'You set Fresh for Lilith, but Off the record is on for all characters until you turn it off, so Incognito applies here too.'
    );
    expect(reply).not.toContain('until when');
  });

  it('uses a clean fallback first line when allSession could not be read', () => {
    const reply = formatModeSetReply({
      entry: makeEntry({ mode: 'normal', expiresAt: null, nextMode: null }),
      effectiveMode: 'offRecord',
      previousMode: 'normal',
      characterName: 'Lilith',
      allSession: null,
    });
    const lines = reply.split('\n');
    expect(lines[0]).toBe(
      'You set Normal for Lilith, but a stricter mode is on for all characters, so Off the record applies here too.'
    );
  });

  it('stays well under Discord 2000-char limit even with a 100-char character name', () => {
    const longName = 'A'.repeat(100);
    const reply = formatOldIncognitoEnableReply({
      entry: makeEntry({ mode: 'incognito' }),
      effectiveMode: 'incognito',
      previousMode: 'normal',
      characterName: longName,
    });
    expect(reply.length).toBeLessThanOrEqual(DISCORD_LIMITS.MESSAGE_LENGTH);
  });
});

describe('formatStatusLine / formatModeStatusReply', () => {
  it('formats standard status lines for character and all', () => {
    expect(formatStatusLine(makeEntry({ mode: 'incognito' }), 'Lilith')).toBe(
      `👻 **Incognito** with Lilith · ends ${EXPIRES_TS}`
    );
    expect(
      formatStatusLine(
        makeEntry({ personalityId: 'all', mode: 'offRecord', expiresAt: null, nextMode: null }),
        null
      )
    ).toBe('🤫 **Off the record** with all characters · ends when you turn it off');
  });

  it('formats two switches with different ends using "until {ends}, then {nextMode}"', () => {
    expect(
      formatStatusLine(makeEntry({ mode: 'incognito', nextMode: 'offRecord' }), 'Lilith')
    ).toBe(`👻 **Incognito** with Lilith until ${EXPIRES_TS}, then Off the record`);
    expect(formatStatusLine(makeEntry({ mode: 'incognito', nextMode: 'fresh' }), 'Lilith')).toBe(
      `👻 **Incognito** with Lilith until ${EXPIRES_TS}, then Fresh`
    );
  });

  it('renders the approved empty-status sentence when nothing is on', () => {
    expect(formatModeStatusReply({ sessions: [] })).toBe(
      'No mode is on. Characters remember you and your chats as usual.'
    );
  });

  it('includes the effective mode line when a specific character was queried', () => {
    const reply = formatModeStatusReply({
      sessions: [
        { entry: makeEntry({ mode: 'fresh' }), characterName: 'Lilith' },
        {
          entry: makeEntry({
            personalityId: 'all',
            mode: 'offRecord',
            expiresAt: null,
            nextMode: null,
          }),
          characterName: null,
        },
      ],
      queriedCharacter: { name: 'Lilith', effectiveMode: 'incognito' },
    });
    expect(reply).toBe(
      [
        '👻 **Incognito** applies to Lilith.',
        `🌱 **Fresh** with Lilith · ends ${EXPIRES_TS}`,
        '🤫 **Off the record** with all characters · ends when you turn it off',
      ].join('\n')
    );
  });

  it('appends trailingNote when provided', () => {
    const reply = formatModeStatusReply({
      sessions: [],
      trailingNote: OLD_COMMAND_POINTER,
    });
    expect(reply).toBe(
      ['No mode is on. Characters remember you and your chats as usual.', OLD_COMMAND_POINTER].join(
        '\n'
      )
    );
  });
});

describe('old command repoint formatters', () => {
  it('appends the Incognito-changed note and pointer on incognito enable', () => {
    const reply = formatOldIncognitoEnableReply({
      entry: makeEntry({ mode: 'incognito' }),
      effectiveMode: 'incognito',
      previousMode: 'normal',
      characterName: 'Lilith',
    });
    expect(reply).toContain(
      '**Incognito changed:** it now also starts from a blank slate. To let Lilith keep using what it remembers, choose Off the record.'
    );
    expect(reply.endsWith(OLD_COMMAND_POINTER)).toBe(true);
  });

  it('appends the pointer on incognito disable', () => {
    const reply = formatOldIncognitoDisableReply({
      entry: makeEntry({ mode: 'normal', expiresAt: null, nextMode: null }),
      effectiveMode: 'normal',
      previousMode: 'incognito',
      characterName: 'Lilith',
    });
    expect(reply).toContain('What you said while Incognito was on stays out of its memory.');
    expect(reply.endsWith(OLD_COMMAND_POINTER)).toBe(true);
  });

  it('appends the off-record note on fresh enable only when result is Incognito', () => {
    const freshOnly = formatOldFreshEnableReply({
      entry: makeEntry({ mode: 'fresh' }),
      effectiveMode: 'fresh',
      previousMode: 'normal',
      characterName: 'Lilith',
    });
    expect(freshOnly).not.toContain('already off the record');
    expect(freshOnly.endsWith(OLD_COMMAND_POINTER)).toBe(true);

    const combined = formatOldFreshEnableReply({
      entry: makeEntry({ mode: 'incognito', nextMode: 'offRecord' }),
      effectiveMode: 'incognito',
      previousMode: 'normal',
      characterName: 'Lilith',
    });
    expect(combined).toContain(
      'You were already off the record, so nothing from this chat is kept either.'
    );
    expect(combined.endsWith(OLD_COMMAND_POINTER)).toBe(true);

    const globalOffRecord = formatOldFreshEnableReply({
      entry: makeEntry({ mode: 'fresh' }),
      effectiveMode: 'incognito',
      previousMode: 'normal',
      characterName: 'Lilith',
      allSession: { mode: 'offRecord', expiresAt: null },
    });
    expect(globalOffRecord).toContain(
      'You set Fresh for Lilith, but Off the record is on for all characters until you turn it off, so Incognito applies here too.'
    );
    expect(globalOffRecord).not.toContain('You were already off the record');
    expect(globalOffRecord.endsWith(OLD_COMMAND_POINTER)).toBe(true);
  });

  it('appends "This chat is still not kept." on fresh disable when result is Off the record', () => {
    const normal = formatOldFreshDisableReply({
      entry: makeEntry({ mode: 'normal', expiresAt: null, nextMode: null }),
      effectiveMode: 'normal',
      previousMode: 'fresh',
      characterName: 'Lilith',
    });
    expect(normal).not.toContain('still not kept');
    expect(normal.endsWith(OLD_COMMAND_POINTER)).toBe(true);

    const stillOffRecord = formatOldFreshDisableReply({
      entry: makeEntry({ mode: 'offRecord' }),
      effectiveMode: 'offRecord',
      previousMode: 'fresh',
      characterName: 'Lilith',
    });
    expect(stillOffRecord).toContain('This chat is still not kept.');
    expect(stillOffRecord.endsWith(OLD_COMMAND_POINTER)).toBe(true);
  });

  it('provides clean fallbacks when post-write fresh reads fail', () => {
    const enableFallback = formatOldFreshEnableFallbackReply('Lilith');
    expect(enableFallback).toContain('Fresh mode was turned on for Lilith');
    expect(enableFallback.endsWith(OLD_COMMAND_POINTER)).toBe(true);

    const disableFallback = formatOldFreshDisableFallbackReply(null);
    expect(disableFallback).toContain('Fresh mode was turned off for all characters');
    expect(disableFallback.endsWith(OLD_COMMAND_POINTER)).toBe(true);
  });
});
