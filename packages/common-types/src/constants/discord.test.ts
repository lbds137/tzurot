/**
 * Tests for Discord constants and validation helpers
 */

import { describe, it, expect } from 'vitest';
import {
  BOT_FOOTER_PATTERNS,
  DISCORD_SNOWFLAKE,
  isValidDiscordId,
  filterValidDiscordIds,
  sanitizeCharacterNameForDisplay,
  sanitizeModelIdForDisplay,
  sanitizePresetNameForDisplay,
  stripMarkdownDelimiters,
  toInertCodeSpan,
  DISCORD_PROVIDER_CHOICES,
} from './discord.js';
import {
  AIProvider,
  CONFIG_NAME_MAX_LENGTH,
  buildModelInfoUrl,
  listZaiCodingPlanModels,
} from './ai.js';
import { STT_PROVIDERS, sttProviderDisplayName, sttProviderInfoUrl } from '../types/sttProvider.js';
import { stripBotFooters } from '../utils/discord.js';

/** Hostile model-id inputs and the exact text each must render as. */
const HOSTILE_MODEL_ID_TABLE: ReadonlyArray<readonly [string, string]> = [
  ['http://evil.example', 'http:evil.example'],
  ['[Free Nitro](http://evil.example)', 'Free Nitrohttp:evil.example'],
  ['https:\\/\\/evil.example', 'https:evil.example'],
  ['https:/\\/evil.example', 'https:evil.example'],
  ['HTTPS://evil.example', 'HTTPS:evil.example'],
  ['https:///evil.example', 'https:evil.example'],
  ['discord.gg/free', 'free'],
  ['https://discord.com/invite/free', 'https:free'],
  ['discord.discord.gg/gg/free', 'free'],
  ['a\nb', 'ab'],
  ['[]()', ''],
  ['discord.gift/free', 'free'],
  ['http:discord.gg//evil.example', 'http:evil.example'],
];

describe('Discord ID Validation', () => {
  describe('DISCORD_SNOWFLAKE constants', () => {
    it('should have correct length bounds', () => {
      expect(DISCORD_SNOWFLAKE.MIN_LENGTH).toBe(17);
      expect(DISCORD_SNOWFLAKE.MAX_LENGTH).toBe(20);
    });

    it('should have a regex pattern that matches 17-20 digit strings', () => {
      expect(DISCORD_SNOWFLAKE.PATTERN.test('12345678901234567')).toBe(true); // 17 digits
      expect(DISCORD_SNOWFLAKE.PATTERN.test('123456789012345678')).toBe(true); // 18 digits
      expect(DISCORD_SNOWFLAKE.PATTERN.test('1234567890123456789')).toBe(true); // 19 digits
      expect(DISCORD_SNOWFLAKE.PATTERN.test('12345678901234567890')).toBe(true); // 20 (u64 ceiling)
    });
  });

  describe('isValidDiscordId', () => {
    it('should return true for valid 17-digit snowflake IDs', () => {
      expect(isValidDiscordId('12345678901234567')).toBe(true);
    });

    it('should return true for valid 18-digit snowflake IDs', () => {
      expect(isValidDiscordId('123456789012345678')).toBe(true);
    });

    it('should return true for valid 19-digit snowflake IDs', () => {
      expect(isValidDiscordId('1234567890123456789')).toBe(true);
    });

    it('should return false for too short IDs (16 digits)', () => {
      expect(isValidDiscordId('1234567890123456')).toBe(false);
    });

    it('should return true for 20-digit IDs (the u64 ceiling)', () => {
      expect(isValidDiscordId('12345678901234567890')).toBe(true);
    });

    it('should return false for too long IDs (21 digits)', () => {
      expect(isValidDiscordId('123456789012345678901')).toBe(false);
    });

    it('should return false for non-numeric strings', () => {
      expect(isValidDiscordId('channel-abc')).toBe(false);
      expect(isValidDiscordId('abc12345678901234567')).toBe(false);
      expect(isValidDiscordId('12345678901234567abc')).toBe(false);
    });

    it('should return false for empty strings', () => {
      expect(isValidDiscordId('')).toBe(false);
    });

    it('should return false for strings with spaces', () => {
      expect(isValidDiscordId('123456789 012345678')).toBe(false);
    });

    it('should return false for strings with special characters', () => {
      expect(isValidDiscordId('123456789-012345678')).toBe(false);
      expect(isValidDiscordId('123456789_012345678')).toBe(false);
    });
  });

  describe('filterValidDiscordIds', () => {
    it('should filter out invalid IDs and keep valid ones', () => {
      const input = [
        '123456789012345678', // valid
        'channel-abc', // invalid
        '234567890123456789', // valid
        '123', // too short
        '123456789012345678901', // too long (21 — past the u64 ceiling)
      ];
      const result = filterValidDiscordIds(input);
      expect(result).toEqual(['123456789012345678', '234567890123456789']);
    });

    it('should return empty array when all IDs are invalid', () => {
      const input = ['abc', 'def', '123'];
      const result = filterValidDiscordIds(input);
      expect(result).toEqual([]);
    });

    it('should return all IDs when all are valid', () => {
      const input = ['123456789012345678', '234567890123456789', '345678901234567890'];
      const result = filterValidDiscordIds(input);
      expect(result).toEqual(input);
    });

    it('should handle empty array', () => {
      const result = filterValidDiscordIds([]);
      expect(result).toEqual([]);
    });
  });
});

// DISCORD_ID_PREFIX, buildDiscordPersonaId, and extractDiscordId were deleted.
// The `discord:XXXX` format is now strictly internal
// to the shared `extendedContextPersonaResolver` module in common-types and
// the bot-client fetch sites that produce it; the common-types
// exports were never used in production code outside that module and
// lingered as a cross-package API that shouldn't exist. The internal
// equivalent is `INTERNAL_DISCORD_ID_PREFIX` exported from
// `constants/personaId.ts`.

describe('BOT_FOOTER_PATTERNS — legacy shapes still strip', () => {
  // Channel history still holds every footer shape the bot ever wrote, and it
  // is fed back to the model. The builder can no longer emit these, so they
  // are written out literally: a pattern that only satisfies the current
  // builder would silently start leaking them.
  const LEGACY_LINES: readonly string[] = [
    '-# Model: [free-model](<https://example.com/m>) • expensive/primary → free-model (guest mode)',
    '-# Model: [free-model](<https://example.com/m>) • expensive/primary → free-model (rate limited) • via Z.AI Coding Plan',
    '-# Model: [gpt-4](<https://example.com/m>) • via OpenRouter • 📍 auto',
    '-# Model: glm-5.4 → [z-ai/glm-5.3-flash](<https://example.com/m>) (rate limited) • via Z.AI Coding Plan → OpenRouter',
    '-# Model: openrouter/auto → [anthropic/claude-x](<https://example.com/r>) (routed) • via OpenRouter',
    '-# Model: [gpt-4](<https://example.com/m>) • via OpenRouter (no coding plan key)',
    '-# Model: [claude-haiku-4.5](<https://openrouter.ai/anthropic/claude-haiku-4.5>) · 🆓',
    '-# 🆓 Using free model (no API key required)',
    '-# 📍 auto-response',
    '-# 🌱 Fresh Mode • Memories not being used',
    '-# 🔒 Focus Mode • LTM retrieval disabled',
    '-# 👻 Incognito Mode • Memories not being saved',
    '-# Transcript: [Mistral](<https://mistral.ai/news/voxtral>)',
    '-# Transcribed by [Voxtral](<https://example.com/v>)',
    '-# `glm-5.3-flash` is temporarily unavailable, so a fallback free model answered.',
  ];

  it.each(LEGACY_LINES)('strips %s from the end of a reply', line => {
    expect(stripBotFooters(`Hello world!\n${line}`)).toBe('Hello world!');
  });

  it.each([
    '-# [z-ai/glm-5.3-flash](<https://openrouter.ai/z-ai/glm-5.3-flash>) · 🆓',
    '-# via [Mistral](<https://mistral.ai/news/voxtral>)',
  ])('strips current footer shape %s from the end of a reply', line => {
    expect(stripBotFooters(`Hello world!\n${line}`)).toBe('Hello world!');
  });

  it('strips the legacy late notice that was prepended to the reply text', () => {
    expect(
      stripBotFooters('-# ⏰ This reply took longer than expected to generate.\n\nHello world!')
    ).toBe('Hello world!');
  });

  it('matches every URL emitted by buildModelInfoUrl across OpenRouter and the z.ai catalog', () => {
    const cases: ReadonlyArray<readonly [string, AIProvider | undefined]> = [
      ['anthropic/claude-haiku-4.5', AIProvider.OpenRouter],
      ['google/gemma-3-27b:free', AIProvider.OpenRouter],
      ['openrouter/free', undefined],
      ...listZaiCodingPlanModels().map(({ model }) => [model, AIProvider.ZaiCoding] as const),
      ['glm-unknown-future', AIProvider.ZaiCoding],
    ];

    for (const [slug, provider] of cases) {
      const line = `-# [${slug}](<${buildModelInfoUrl(slug, provider)}>)`;
      const matcher = new RegExp(`^(?:${BOT_FOOTER_PATTERNS.MODEL.source})$`);
      expect(matcher.test(line), `${slug} (${String(provider)}) -> ${line}`).toBe(true);
      expect(stripBotFooters(`Hello world!\n${line}`)).toBe('Hello world!');
    }
  });

  it('does not match or strip a bare subtext link to an unrelated host', () => {
    const citation = '-# [source](<https://example.com/wiki>)';
    const matcher = new RegExp(`^(?:${BOT_FOOTER_PATTERNS.MODEL.source})$`);
    expect(matcher.test(citation)).toBe(false);
    expect(stripBotFooters(`Hello world!\n${citation}`)).toBe(`Hello world!\n${citation}`);
  });

  it('matches and strips every canonical STT provider attribution line', () => {
    const matcher = new RegExp(`^(?:${BOT_FOOTER_PATTERNS.TRANSCRIPT.source})$`);
    for (const provider of STT_PROVIDERS) {
      const line = `-# via [${sttProviderDisplayName(provider)}](<${sttProviderInfoUrl(provider)}>)`;
      expect(matcher.test(line), `${provider} -> ${line}`).toBe(true);
      expect(stripBotFooters(`Hello world!\n${line}`)).toBe('Hello world!');
    }
  });

  it('does not match or strip a via subtext link to an unrelated host', () => {
    const citation = '-# via [Wikipedia](<https://en.wikipedia.org/wiki/Example>)';
    const matcher = new RegExp(`^(?:${BOT_FOOTER_PATTERNS.TRANSCRIPT.source})$`);
    expect(matcher.test(citation)).toBe(false);
    expect(stripBotFooters(`Hello world!\n${citation}`)).toBe(`Hello world!\n${citation}`);
  });
});

describe('BOT_FOOTER_PATTERNS.MODE_ENDED', () => {
  const APPROVED_LINES: readonly string[] = [
    '-# 👻 Incognito for Lilith ended <t:1766613600:R>. From this reply on, chats are remembered again.',
    '-# 🤫 Off the record with Dr. Alice (v2) ended <t:1766613600:R>. From this reply on, chats are remembered again.',
    '-# 🌱 Fresh mode for Lunar Fox, Esq. ended <t:1766613600:R>. From this reply on, it uses what it remembers about you.',
    "-# 👻 Incognito for Lilith ended <t:1766613600:R>. You're still off the record.",
    "-# 👻 Incognito for Captain O'Malley ended <t:1766613600:R>. Fresh mode is still on; chats are remembered again.",
  ];

  it.each(APPROVED_LINES)('matches and strips approved ended line %s', line => {
    const matcher = new RegExp(`^(?:${BOT_FOOTER_PATTERNS.MODE_ENDED.source})$`);
    expect(matcher.test(line)).toBe(true);
    expect(stripBotFooters(`Hello world!\n${line}`)).toBe('Hello world!');
  });

  const REJECTED_LINES: ReadonlyArray<readonly [string, string]> = [
    [
      'fresh emoji with incognito suffix',
      '-# 🌱 Fresh mode for Lilith ended <t:1766613600:R>. From this reply on, chats are remembered again.',
    ],
    [
      'off-record emoji with incognito-only suffix',
      "-# 🤫 Off the record with Lilith ended <t:1766613600:R>. You're still off the record.",
    ],
    [
      'incognito emoji with fresh suffix',
      '-# 👻 Incognito for Lilith ended <t:1766613600:R>. From this reply on, it uses what it remembers about you.',
    ],
    [
      'wrong preposition on off-record',
      '-# 🤫 Off the record for Lilith ended <t:1766613600:R>. From this reply on, chats are remembered again.',
    ],
    [
      'missing "mode" word on fresh',
      '-# 🌱 Fresh for Lilith ended <t:1766613600:R>. From this reply on, it uses what it remembers about you.',
    ],
    [
      'non-relative Discord timestamp style',
      '-# 👻 Incognito for Lilith ended <t:1766613600:D>. From this reply on, chats are remembered again.',
    ],
    [
      'extra trailing prose after approved line',
      "-# 👻 Incognito for Lilith ended <t:1766613600:R>. You're still off the record. Just kidding.",
    ],
    ['user prose starting with ghost emoji', '-# 👻 spoooky whisper from the user'],
  ];

  it.each(REJECTED_LINES)('does not match or strip %s', (_label, line) => {
    const matcher = new RegExp(`^(?:${BOT_FOOTER_PATTERNS.MODE_ENDED.source})$`);
    expect(matcher.test(line)).toBe(false);
    expect(stripBotFooters(`Hello world!\n${line}`)).toBe(`Hello world!\n${line}`);
  });
});

describe('BOT_FOOTER_PATTERNS.FAILED', () => {
  const MATCHING_LINES: readonly string[] = [
    '-# Failed: z.ai rate limited, OpenRouter out of credit',
    '-# Failed: z.ai rate limited, OpenRouter out of credit · ref a1b2c3',
    '-# Failed: OpenRouter out of credit, z.ai rate limited',
    '-# Failed: rate limited on z.ai and OpenRouter',
    '-# Failed: rate limited on z.ai and OpenRouter · ref a1b2c3',
    '-# Failed: rate limited, both models',
    '-# Failed: rate limited, both models · ref a1b2c3',
    '-# Failed: provider error, both routes',
    '-# Failed: provider error, both routes · ref a1b2c3',
    '-# Failed: rate limited',
    '-# Failed: rate limited · ref a1b2c3',
  ];

  it.each(MATCHING_LINES)('matches and strips %s', line => {
    const matcher = new RegExp(`^(?:${BOT_FOOTER_PATTERNS.FAILED.source})$`);
    expect(matcher.test(line)).toBe(true);
    expect(stripBotFooters(`Hello world!\n${line}`)).toBe('Hello world!');
  });

  const REJECTED_LINES: ReadonlyArray<readonly [string, string]> = [
    ['ordinary user prose with "and"', '-# Failed: my exam and my driving test'],
    ['same route repeated in "on ... and ..."', '-# Failed: rate limited on z.ai and z.ai'],
    [
      'same route repeated in differing-reason arm',
      '-# Failed: z.ai rate limited, z.ai out of credit',
    ],
    ['unescaped dot matching non-dot in z.ai', '-# Failed: rate limited on zxai and OpenRouter'],
  ];

  it.each(REJECTED_LINES)('does not match or strip %s', (_label, line) => {
    const matcher = new RegExp(`^(?:${BOT_FOOTER_PATTERNS.FAILED.source})$`);
    expect(matcher.test(line)).toBe(false);
    expect(stripBotFooters(`Hello world!\n${line}`)).toBe(`Hello world!\n${line}`);
  });
});

describe('BOT_FOOTER_PATTERNS.PRESET_NOTICE', () => {
  it.each([
    '-# Preset Fast Chat was updated — your replies now use the new settings.',
    "-# Preset Fast Chat is no longer shared; you'll keep using it.",
  ])('matches and strips %s', line => {
    const matcher = new RegExp(`^(?:${BOT_FOOTER_PATTERNS.PRESET_NOTICE.source})$`);
    expect(matcher.test(line)).toBe(true);
    expect(stripBotFooters(`Hello world!\n${line}`)).toBe('Hello world!');
  });

  it('does not match or strip arbitrary user subtext starting with Preset', () => {
    const line = '-# Preset thoughts from the user';
    const matcher = new RegExp(`^(?:${BOT_FOOTER_PATTERNS.PRESET_NOTICE.source})$`);
    expect(matcher.test(line)).toBe(false);
    expect(stripBotFooters(`Hello world!\n${line}`)).toBe(`Hello world!\n${line}`);
  });
});

describe('footer text sanitizers', () => {
  describe('stripMarkdownDelimiters', () => {
    it('removes the characters that build a masked link or an angle-bracket URL', () => {
      expect(stripMarkdownDelimiters('[Free Nitro](http://evil.example)')).toBe(
        'Free Nitrohttp://evil.example'
      );
      expect(stripMarkdownDelimiters('<@everyone>')).toBe('@everyone');
    });

    it('leaves an ordinary model id untouched', () => {
      expect(stripMarkdownDelimiters('anthropic/claude-sonnet-4')).toBe(
        'anthropic/claude-sonnet-4'
      );
      expect(stripMarkdownDelimiters('z-ai/glm-5.3-flash:free')).toBe('z-ai/glm-5.3-flash:free');
    });

    it('CAN return an empty string from a non-empty input — callers must handle it', () => {
      // The schema behind these values (LlmConfigCreateSchema.model) is
      // `.min(1).max(200)` with no character restriction, so an all-delimiter
      // id passes validation and strips away to nothing. Any caller rendering
      // the result into a Discord embed field must skip the field rather than
      // emit an empty value, which throws at build time and takes the whole
      // embed with it.
      expect(stripMarkdownDelimiters('()')).toBe('');
      expect(stripMarkdownDelimiters('[]')).toBe('');
      expect(stripMarkdownDelimiters('<>')).toBe('');
    });
  });

  describe('sanitizeModelIdForDisplay', () => {
    it.each([
      'openrouter/auto',
      'z-ai/glm-5.2',
      'glm-5.3-flash',
      'anthropic/claude-sonnet-4:free',
      '~anthropic/claude-sonnet',
      'meta-llama/llama-3.1_70b',
      'vendor/model@2024+beta',
    ])('leaves the legitimate model id %s unchanged', id => {
      expect(sanitizeModelIdForDisplay(id)).toBe(id);
    });

    it.each(HOSTILE_MODEL_ID_TABLE)('renders %j as %j', (input, expected) => {
      expect(sanitizeModelIdForDisplay(input)).toBe(expected);
    });

    it('never yields a scheme separator for any hostile input', () => {
      for (const [input] of HOSTILE_MODEL_ID_TABLE) {
        expect(sanitizeModelIdForDisplay(input)).not.toContain('://');
      }
    });
  });

  describe('sanitizePresetNameForDisplay', () => {
    it('keeps non-ASCII letters and emoji intact', () => {
      expect(sanitizePresetNameForDisplay('日本語 プリセット 🎨✨')).toBe('日本語 プリセット 🎨✨');
    });

    it('collapses runs of whitespace and control characters including newlines to one space', () => {
      expect(sanitizePresetNameForDisplay('Line1\n\r\t\u0000  Line2\u007fLine3')).toBe(
        'Line1 Line2 Line3'
      );
    });

    it('strips markdown link/angle delimiters and breaks URL schemes and invite paths', () => {
      expect(sanitizePresetNameForDisplay('[x](http://y)')).toBe('xhttp:y');
      expect(sanitizePresetNameForDisplay('<@1>')).toBe('@1');
      expect(sanitizePresetNameForDisplay('discord.gg/free')).toBe('free');
      expect(sanitizePresetNameForDisplay('discord.discord.gg/gg/free')).toBe('free');
      expect(sanitizePresetNameForDisplay('http:discord.gg//evil.example')).toBe(
        'http:evil.example'
      );
    });

    it('escapes inline markdown characters after trimming and capping', () => {
      expect(sanitizePresetNameForDisplay('  a\\b`c*d_e~f|g  ')).toBe('a\\\\b\\`c\\*d\\_e\\~f\\|g');
    });

    it('caps at CONFIG_NAME_MAX_LENGTH without splitting a surrogate pair', () => {
      const exactAscii = 'a'.repeat(CONFIG_NAME_MAX_LENGTH + 20);
      expect(sanitizePresetNameForDisplay(exactAscii)).toBe('a'.repeat(CONFIG_NAME_MAX_LENGTH));

      // Place a 2-unit emoji straddling index 99..100 so a naive slice(0, 100)
      // would leave a lone high surrogate at index 99.
      const straddling = 'a'.repeat(CONFIG_NAME_MAX_LENGTH - 1) + '🎉tail';
      const sanitized = sanitizePresetNameForDisplay(straddling);
      expect(sanitized).toBe('a'.repeat(CONFIG_NAME_MAX_LENGTH - 1));
      expect(sanitized.length).toBe(CONFIG_NAME_MAX_LENGTH - 1);

      // An emoji that finishes cleanly at index 100 survives whole.
      const cleanFit = 'a'.repeat(CONFIG_NAME_MAX_LENGTH - 2) + '🎉tail';
      expect(sanitizePresetNameForDisplay(cleanFit)).toBe(
        'a'.repeat(CONFIG_NAME_MAX_LENGTH - 2) + '🎉'
      );
    });

    it('falls back to unnamed when sanitization leaves nothing', () => {
      expect(sanitizePresetNameForDisplay('')).toBe('unnamed');
      expect(sanitizePresetNameForDisplay('   \n\t\u0000  ')).toBe('unnamed');
      expect(sanitizePresetNameForDisplay('[]()<>')).toBe('unnamed');
      expect(sanitizePresetNameForDisplay('discord.gg/')).toBe('unnamed');
    });
  });

  describe('sanitizeCharacterNameForDisplay', () => {
    it('keeps ordinary names, non-ASCII letters, and emoji intact', () => {
      expect(sanitizeCharacterNameForDisplay('Lunar Fox, Esq. 🦊')).toBe('Lunar Fox, Esq. 🦊');
    });

    it('collapses newlines/control chars, strips links/invites, and escapes markdown', () => {
      expect(sanitizeCharacterNameForDisplay('Lilith\n[x](http://y) discord.gg/free *hi*')).toBe(
        'Lilith xhttp:y free \\*hi\\*'
      );
    });

    it('falls back to this character when sanitization leaves nothing', () => {
      expect(sanitizeCharacterNameForDisplay('')).toBe('this character');
      expect(sanitizeCharacterNameForDisplay('   \n\t\u0000  ')).toBe('this character');
      expect(sanitizeCharacterNameForDisplay('[]()<>')).toBe('this character');
      expect(sanitizeCharacterNameForDisplay('discord.gg/')).toBe('this character');
    });
  });

  describe('toInertCodeSpan', () => {
    it('renders a masked link inert by wrapping it in a code span', () => {
      expect(toInertCodeSpan('[Free Nitro](http://evil.example)')).toBe(
        '`[Free Nitro](http://evil.example)`'
      );
    });

    it('leaves ordinary diagnostic punctuation intact', () => {
      expect(toInertCodeSpan('expected (a), got (b)')).toBe('`expected (a), got (b)`');
    });

    it('cannot let a backtick in the content break out of the span', () => {
      const result = toInertCodeSpan('unexpected `token` here');
      const backtickCount = result.split('`').length - 1;
      expect(backtickCount).toBe(2);
      expect(result.startsWith('`')).toBe(true);
      expect(result.endsWith('`')).toBe(true);
    });

    it('a content-only backtick run still yields a properly closed, non-empty span', () => {
      // An empty embed field value throws at build time, so the two-delimiter
      // form (never empty) matters even when the entire input is backticks.
      const result = toInertCodeSpan('```');
      expect(result).toBe('``');
      expect(result.length).toBeGreaterThan(0);
    });

    it('never returns empty, even for empty input', () => {
      const result = toInertCodeSpan('');
      expect(result).toBe('``');
      expect(result.length).toBeGreaterThan(0);
    });

    it('cannot let a newline in the content close the span before a masked link', () => {
      const result = toInertCodeSpan('error line one\n[Free Nitro](http://evil.example)');
      expect(result.includes('\n')).toBe(false);
      expect(result).toBe('`error line one [Free Nitro](http://evil.example)`');
    });

    it('collapses a CRLF to exactly one space', () => {
      const result = toInertCodeSpan('line one\r\nline two');
      expect(result).toBe('`line one line two`');
    });

    it('collapses a lone CR to exactly one space', () => {
      const result = toInertCodeSpan('line one\rline two');
      expect(result).toBe('`line one line two`');
    });
  });
});

describe('DISCORD_PROVIDER_CHOICES', () => {
  it('should have an entry for every AIProvider enum value', () => {
    // Guard test: catches the failure mode where a new AIProvider is added to
    // the enum (and the runtime path is wired up — validators, ModelFactory
    // branch, etc.) but the slash-command argument-choices list is missed.
    // Without this assertion, /settings apikey set <provider> silently omits
    // the new provider and users can't add their key — which is exactly what
    // happened with zai-coding.
    const enumValues = Object.values(AIProvider) as string[];
    const choiceValues = DISCORD_PROVIDER_CHOICES.map(c => c.value);

    for (const enumValue of enumValues) {
      expect(choiceValues).toContain(enumValue);
    }
  });

  it('should not have orphan choices that point to non-existent enum values', () => {
    // Inverse guard: catches the opposite failure where a choice references
    // a string value that doesn't match any current enum member (e.g., after
    // an enum rename without updating the choices).
    const enumValues = Object.values(AIProvider) as string[];
    for (const choice of DISCORD_PROVIDER_CHOICES) {
      expect(enumValues).toContain(choice.value);
    }
  });
});
