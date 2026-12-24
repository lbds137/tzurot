import { describe, it, expect, vi, beforeEach } from 'vitest';
import { escapeMarkdown, type ChatInputCommandInteraction } from 'discord.js';
import { FOOTER_MODE_TAGS } from '@tzurot/common-types/constants/footerVocabulary';
import {
  readSummonIncognito,
  buildStrangerNotice,
  buildStrangerTagNotice,
  SUMMON_AS_CHOICES,
  SUMMON_AS_DESCRIPTION_CHIME_IN,
  SUMMON_AS_DESCRIPTION_RANDOM,
} from './summonAs.js';

const { mockWarn } = vi.hoisted(() => ({ mockWarn: vi.fn() }));

vi.mock('@tzurot/common-types/utils/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: mockWarn,
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

const STRANGER_EMOJI = FOOTER_MODE_TAGS.stranger.emoji;

/**
 * An interaction whose option readers answer from the given values. `as` is a
 * string option; `incognito` is the old boolean a stale client may still send.
 */
const makeInteraction = (values: { as?: string | null; incognito?: boolean | null }) =>
  ({
    options: {
      getString: (name: string) => (name === 'as' ? (values.as ?? null) : null),
      getBoolean: (name: string) => (name === 'incognito' ? (values.incognito ?? null) : null),
    },
  }) as unknown as ChatInputCommandInteraction;

describe('readSummonIncognito', () => {
  beforeEach(() => {
    mockWarn.mockClear();
  });

  it('reads as=stranger as the private side', () => {
    expect(readSummonIncognito(makeInteraction({ as: 'stranger' }))).toBe(true);
  });

  it('reads as=me as the personal side', () => {
    expect(readSummonIncognito(makeInteraction({ as: 'me' }))).toBe(false);
  });

  it('returns null when neither as nor the old option was given', () => {
    expect(readSummonIncognito(makeInteraction({}))).toBeNull();
  });

  it('reads the old incognito=true alone as a stranger', () => {
    expect(readSummonIncognito(makeInteraction({ incognito: true }))).toBe(true);
  });

  it('reads the old incognito=false alone as the personal side', () => {
    expect(readSummonIncognito(makeInteraction({ incognito: false }))).toBe(false);
  });

  it('lets as=me win over an old incognito=true', () => {
    expect(readSummonIncognito(makeInteraction({ as: 'me', incognito: true }))).toBe(false);
  });

  it('lets as=stranger win over an old incognito=false', () => {
    expect(readSummonIncognito(makeInteraction({ as: 'stranger', incognito: false }))).toBe(true);
  });

  it('treats an unknown as value as the private side and warns without its value', () => {
    expect(readSummonIncognito(makeInteraction({ as: 'someone-else' }))).toBe(true);
    expect(mockWarn).toHaveBeenCalledTimes(1);
    const [message] = mockWarn.mock.calls[0] as [string];
    expect(message).not.toContain('someone-else');
  });

  it('treats an unknown as value as private even when the old option says personal', () => {
    expect(readSummonIncognito(makeInteraction({ as: 'x', incognito: false }))).toBe(true);
  });
});

describe('summon as option definition', () => {
  it('offers the two choices with the values the resolver reads', () => {
    expect(SUMMON_AS_CHOICES.map(choice => choice.value)).toEqual(['me', 'stranger']);
    expect(SUMMON_AS_CHOICES.map(choice => choice.name)).toEqual([
      'Me — my persona and memories',
      'A stranger — no persona, no memories, nothing kept',
    ]);
  });

  it("keeps every description and choice name within Discord's 100-character limit", () => {
    expect(SUMMON_AS_DESCRIPTION_RANDOM.length).toBeLessThanOrEqual(100);
    expect(SUMMON_AS_DESCRIPTION_CHIME_IN.length).toBeLessThanOrEqual(100);
    for (const choice of SUMMON_AS_CHOICES) {
      expect(choice.name.length).toBeLessThanOrEqual(100);
    }
  });
});

describe('buildStrangerNotice', () => {
  it('states the one-character notice exactly, with no message line when none was sent', () => {
    expect(buildStrangerNotice('Ana', false)).toBe(
      `${STRANGER_EMOJI} **Ana was summoned as a stranger.** It isn't given your persona or its memories of you, and it won't remember this.`
    );
  });

  it('adds the message line exactly when a message was sent', () => {
    const notice = buildStrangerNotice('Ana', true);
    const [head, messageLine] = notice.split('\n');
    expect(head).toBe(buildStrangerNotice('Ana', false));
    expect(messageLine).toBe(
      "Your message is posted here under your persona's name (or your Discord name if you have none), so people in the channel can see it. The character doesn't know who you are for this reply. Later on, it can still read that message in this channel, with the name on it."
    );
  });

  it('escapes markdown in the display name so the bold wrapper holds', () => {
    const notice = buildStrangerNotice('A**b', false);
    expect(notice).toContain(escapeMarkdown('A**b'));
    expect(notice).not.toContain('A**b');
  });

  it('keeps a worst-case escaped name within the 2000-character message limit alongside the message line', () => {
    const longName = '*'.repeat(255);
    expect(buildStrangerNotice(longName, true).length).toBeLessThanOrEqual(2000);
  });
});

describe('buildStrangerTagNotice', () => {
  it('states the tag notice exactly', () => {
    expect(buildStrangerTagNotice()).toBe(
      `${STRANGER_EMOJI} **You summoned these characters as a stranger.** They aren't given your persona or their memories of you, and they won't remember this.`
    );
  });
});
