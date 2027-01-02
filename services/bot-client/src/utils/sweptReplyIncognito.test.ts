/**
 * Tests for sweptReplyIncognito (3-case footer incognito rule, multi-part last
 * chunk scan, anonymous-tag cutoff boundary, footer-style-off pinning, and
 * retention age checks).
 */

import { describe, it, expect, vi } from 'vitest';
import { CLEANUP_DEFAULTS } from '@tzurot/common-types/constants/timing';
import { msToSnowflake } from '@tzurot/common-types/utils/snowflakeTime';
import { buildResponseFooter } from '../services/responseFooter.js';
import { footerIsIncognito } from './messageCharacterLookup.js';
import {
  ANONYMOUS_FOOTER_TAG_CUTOFF_MS,
  MAX_CONTINUATION_GAP_MS,
  getMessageTimestampMs,
  hasModelOrModeFooter,
  inferSweptReplyIncognitoFromContent,
  isOlderThanHistoryRetention,
  resolveSweptReplyIncognito,
  type TimestampedCharacterMessage,
} from './sweptReplyIncognito.js';

const POST_CUTOFF_MS = ANONYMOUS_FOOTER_TAG_CUTOFF_MS + 86_400_000;
const PRE_CUTOFF_MS = ANONYMOUS_FOOTER_TAG_CUTOFF_MS - 1;
const COMPACT_MODEL_FOOTER =
  '-# [anthropic/claude-haiku-4.5](<https://openrouter.ai/anthropic/claude-haiku-4.5>)';

function makeGuildChunk(
  id: string,
  content: string,
  createdTimestamp: number,
  overrides: Partial<TimestampedCharacterMessage> = {}
): TimestampedCharacterMessage {
  return {
    id,
    content,
    createdTimestamp,
    webhookId: 'wh-1',
    applicationId: 'bot-1',
    author: { id: 'wh-author', username: 'SampleChar · TestBot' },
    ...overrides,
  };
}

function makeDmChunk(
  id: string,
  content: string,
  createdTimestamp: number,
  overrides: Partial<TimestampedCharacterMessage> = {}
): TimestampedCharacterMessage {
  return {
    id,
    content,
    createdTimestamp,
    webhookId: null,
    applicationId: null,
    author: { id: 'bot-1', username: 'TestBot' },
    ...overrides,
  };
}

describe('getMessageTimestampMs and isOlderThanHistoryRetention', () => {
  it('prefers finite createdTimestamp and falls back to snowflake id decoding', () => {
    const sf = msToSnowflake(POST_CUTOFF_MS).toString();
    expect(getMessageTimestampMs({ id: 'non-numeric', createdTimestamp: POST_CUTOFF_MS })).toBe(
      POST_CUTOFF_MS
    );
    expect(getMessageTimestampMs({ id: sf })).toBe(POST_CUTOFF_MS);
    expect(getMessageTimestampMs({ id: 'non-numeric' })).toBeNull();
  });

  it('compares message age against CLEANUP_DEFAULTS.DAYS_TO_KEEP_HISTORY', () => {
    const now = POST_CUTOFF_MS + 60 * 86_400_000;
    const cutoffAgeMs = CLEANUP_DEFAULTS.DAYS_TO_KEEP_HISTORY * 86_400_000;

    expect(isOlderThanHistoryRetention({ id: '1', createdTimestamp: now - cutoffAgeMs }, now)).toBe(
      true
    );
    expect(
      isOlderThanHistoryRetention({ id: '1', createdTimestamp: now - cutoffAgeMs + 1 }, now)
    ).toBe(false);
    expect(isOlderThanHistoryRetention({ id: 'non-numeric' }, now)).toBe(false);
  });
});

describe('inferSweptReplyIncognitoFromContent', () => {
  it.each([
    ['compact model line with incognito emoji', `Reply\n${COMPACT_MODEL_FOOTER} · 👻`],
    ['words model line with incognito word', `Reply\n${COMPACT_MODEL_FOOTER} · incognito`],
    ['mode-only incognito', 'Reply\n-# Mode: 👻'],
    ['mode-only stranger emoji', 'Reply\n-# Mode: 🫥'],
    ['mode-only stranger word', 'Reply\n-# Mode: stranger'],
    ['mode-only off-record emoji', 'Reply\n-# Mode: 🤫'],
    ['mode-only off-record word', 'Reply\n-# Mode: off-record'],
    ['legacy standalone incognito line', 'Reply\n-# 👻 Incognito Mode • Memories not being saved'],
  ])('case 1: treats no-trace footer as incognito (%s)', (_label, content) => {
    expect(inferSweptReplyIncognitoFromContent(content, POST_CUTOFF_MS, footerIsIncognito)).toBe(
      true
    );
  });

  it.each([
    ['compact model line', `Reply\n${COMPACT_MODEL_FOOTER}`],
    ['words model line with fresh tag', `Reply\n${COMPACT_MODEL_FOOTER} · fresh`],
    ['legacy Model: line', 'Reply\n-# Model: [claude-haiku-4.5](<https://x.example/m>)'],
    ['mode-only fresh emoji', 'Reply\n-# Mode: 🌱'],
    ['mode-only free emoji', 'Reply\n-# Mode: 🆓'],
    ['legacy fresh line', 'Reply\n-# 🌱 Fresh Mode • Memories not being used'],
    ['legacy focus line', 'Reply\n-# 🔒 Focus Mode • LTM retrieval disabled'],
    ['legacy guest line', 'Reply\n-# 🆓 Using free model (no API key required)'],
    ['legacy auto-response line', 'Reply\n-# 📍 auto-response'],
  ])(
    'case 2: treats post-cutoff model/mode footer without no-trace tag as NOT incognito (%s)',
    (_label, content) => {
      expect(inferSweptReplyIncognitoFromContent(content, POST_CUTOFF_MS, footerIsIncognito)).toBe(
        false
      );
    }
  );

  it('case 3 & style off: real buildResponseFooter(off) for a normal paid reply produces empty footer and resolves incognito', () => {
    const rendered = buildResponseFooter({
      footerStyle: 'off',
      modelUsed: 'anthropic/claude-haiku-4.5',
    });
    expect(rendered).toBe('');
    expect(
      inferSweptReplyIncognitoFromContent(
        `Normal reply${rendered}`,
        POST_CUTOFF_MS,
        footerIsIncognito
      )
    ).toBe(true);
  });

  it('style off with incognito emits a no-trace Mode line (case 1 → incognito)', () => {
    const rendered = buildResponseFooter({
      footerStyle: 'off',
      modelUsed: 'anthropic/claude-haiku-4.5',
      incognitoModeActive: true,
    });
    expect(rendered).toBe('\n-# Mode: 👻');
    expect(
      inferSweptReplyIncognitoFromContent(`Reply${rendered}`, POST_CUTOFF_MS, footerIsIncognito)
    ).toBe(true);
  });

  it.each([
    [
      'incognito',
      { incognitoModeActive: true, incognitoKind: 'session' as const, freshModeEnabled: true },
    ],
    ['stranger', { incognitoModeActive: true, incognitoKind: 'summon' as const }],
    ['offRecord', { incognitoModeActive: true, incognitoKind: 'session' as const }],
  ])(
    'style off always emits a non-empty no-trace footer for %s (pins continuation-scan invariant)',
    (_mode, modeFlags) => {
      const rendered = buildResponseFooter({
        footerStyle: 'off',
        modelUsed: 'anthropic/claude-haiku-4.5',
        ...modeFlags,
      });
      expect(rendered.length).toBeGreaterThan(0);
      expect(footerIsIncognito(`Reply${rendered}`)).toBe(true);
      expect(
        inferSweptReplyIncognitoFromContent(`Reply${rendered}`, POST_CUTOFF_MS, footerIsIncognito)
      ).toBe(true);
    }
  );

  it('style off with a non-privacy mode tag emits Mode line without no-trace tag (case 2 → not incognito)', () => {
    const rendered = buildResponseFooter({
      footerStyle: 'off',
      modelUsed: 'anthropic/claude-haiku-4.5',
      freshModeEnabled: true,
    });
    expect(rendered).toBe('\n-# Mode: 🌱');
    expect(
      inferSweptReplyIncognitoFromContent(`Reply${rendered}`, POST_CUTOFF_MS, footerIsIncognito)
    ).toBe(false);
  });

  it.each([
    ['no footer at all', 'Just plain reply text'],
    ['fallback notice only', 'Reply\n-# Fallback: rate limited'],
    ['failure notice only', 'Reply\n-# Failed: provider error'],
    ['voice notice only', 'Reply\n-# Voice: 2 notices · /inspect'],
    [
      'quoted model line in body followed by non-footer prose',
      `Quoted:\n${COMPACT_MODEL_FOOTER}\nFollowed by normal text.`,
    ],
  ])('case 3: treats %s as incognito', (_label, content) => {
    expect(inferSweptReplyIncognitoFromContent(content, POST_CUTOFF_MS, footerIsIncognito)).toBe(
      true
    );
  });

  it('cutoff boundary: strictly before ANONYMOUS_FOOTER_TAG_CUTOFF_MS treats tag-free model footer as incognito', () => {
    const content = `Old reply\n${COMPACT_MODEL_FOOTER}`;
    expect(inferSweptReplyIncognitoFromContent(content, PRE_CUTOFF_MS, footerIsIncognito)).toBe(
      true
    );
    expect(
      inferSweptReplyIncognitoFromContent(
        content,
        ANONYMOUS_FOOTER_TAG_CUTOFF_MS,
        footerIsIncognito
      )
    ).toBe(false);
    expect(inferSweptReplyIncognitoFromContent(content, null, footerIsIncognito)).toBe(true);
  });

  it('hasModelOrModeFooter rejects notice-only trailing footers', () => {
    expect(hasModelOrModeFooter('\n-# Fallback: rate limited')).toBe(false);
    expect(hasModelOrModeFooter(`\n${COMPACT_MODEL_FOOTER}`)).toBe(true);
  });
});

describe('resolveSweptReplyIncognito (multi-part continuation scan)', () => {
  it('scans forward in a multi-part guild reply and returns false when the last chunk carries a normal footer', async () => {
    const chunk0 = makeGuildChunk('1000', 'Part one', POST_CUTOFF_MS);
    const chunk1 = makeGuildChunk(
      '1001',
      `Part two\n${COMPACT_MODEL_FOOTER}`,
      POST_CUTOFF_MS + 1_000
    );
    const fetch = vi.fn().mockResolvedValue(new Map([['1001', chunk1]]));

    const result = await resolveSweptReplyIncognito(
      chunk0,
      { messages: { fetch } },
      false,
      footerIsIncognito
    );

    expect(result).toBe(false);
    expect(fetch).toHaveBeenCalledWith({ after: '1000', limit: 19 });
  });

  it('returns true when the last chunk of a multi-part guild reply carries a no-trace footer', async () => {
    const chunk0 = makeGuildChunk('1000', 'Part one', POST_CUTOFF_MS);
    const chunk1 = makeGuildChunk(
      '1001',
      `Part two\n${COMPACT_MODEL_FOOTER} · 👻`,
      POST_CUTOFF_MS + 1_000
    );
    const fetch = vi.fn().mockResolvedValue(new Map([['1001', chunk1]]));

    const result = await resolveSweptReplyIncognito(
      chunk0,
      { messages: { fetch } },
      false,
      footerIsIncognito
    );

    expect(result).toBe(true);
  });

  it('finds a footer-only overflow chunk after two body chunks (even when fetch returns reverse order)', async () => {
    const chunk0 = makeGuildChunk('1000', 'Part one', POST_CUTOFF_MS);
    const chunk1 = makeGuildChunk('1001', 'Part two', POST_CUTOFF_MS + 1_000);
    const chunk2 = makeGuildChunk('1002', COMPACT_MODEL_FOOTER, POST_CUTOFF_MS + 2_000);
    // Discord returns messages newest-first in a Collection; verify ascending sort.
    const fetch = vi.fn().mockResolvedValue(
      new Map([
        ['1002', chunk2],
        ['1001', chunk1],
      ])
    );

    const result = await resolveSweptReplyIncognito(
      chunk0,
      { messages: { fetch } },
      false,
      footerIsIncognito
    );

    expect(result).toBe(false);
  });

  it('stops scanning and returns true when interrupted by a different sender', async () => {
    const chunk0 = makeGuildChunk('1000', 'Part one', POST_CUTOFF_MS);
    const intruder = makeGuildChunk('1001', 'User interrupted', POST_CUTOFF_MS + 1_000, {
      webhookId: null,
      author: { id: 'user-1', username: 'Alice' },
    });
    const laterReply = makeGuildChunk(
      '1002',
      `Later turn\n${COMPACT_MODEL_FOOTER}`,
      POST_CUTOFF_MS + 2_000
    );
    const fetch = vi.fn().mockResolvedValue([laterReply, intruder]);

    const result = await resolveSweptReplyIncognito(
      chunk0,
      { messages: { fetch } },
      false,
      footerIsIncognito
    );

    expect(result).toBe(true);
  });

  it('stops scanning and returns true when the gap between chunks exceeds MAX_CONTINUATION_GAP_MS', async () => {
    const chunk0 = makeGuildChunk('1000', 'Part one', POST_CUTOFF_MS);
    const tooLate = makeGuildChunk(
      '1001',
      `Much later turn\n${COMPACT_MODEL_FOOTER}`,
      POST_CUTOFF_MS + MAX_CONTINUATION_GAP_MS + 1
    );
    const fetch = vi.fn().mockResolvedValue([tooLate]);

    const result = await resolveSweptReplyIncognito(
      chunk0,
      { messages: { fetch } },
      false,
      footerIsIncognito
    );

    expect(result).toBe(true);
  });

  it('scans DM continuation chunks without a prefix and stops at a new **Name:** DM reply', async () => {
    const dmChunk0 = makeDmChunk('2000', '**SampleChar:** First part', POST_CUTOFF_MS);
    const dmChunk1 = makeDmChunk(
      '2001',
      `Second part\n${COMPACT_MODEL_FOOTER}`,
      POST_CUTOFF_MS + 1_000
    );
    const fetchCont = vi.fn().mockResolvedValue([dmChunk1]);

    expect(
      await resolveSweptReplyIncognito(
        dmChunk0,
        { messages: { fetch: fetchCont } },
        true,
        footerIsIncognito
      )
    ).toBe(false);

    const nextReply = makeDmChunk(
      '2002',
      `**SampleChar:** Brand new turn\n${COMPACT_MODEL_FOOTER}`,
      POST_CUTOFF_MS + 1_000
    );
    const fetchNextTurn = vi.fn().mockResolvedValue([nextReply]);

    expect(
      await resolveSweptReplyIncognito(
        dmChunk0,
        { messages: { fetch: fetchNextTurn } },
        true,
        footerIsIncognito
      )
    ).toBe(true);
  });

  it('fails soft to true when messages.fetch throws', async () => {
    const chunk0 = makeGuildChunk('1000', 'Part one', POST_CUTOFF_MS);
    const fetch = vi.fn().mockRejectedValue(new Error('Discord 500'));

    const result = await resolveSweptReplyIncognito(
      chunk0,
      { messages: { fetch } },
      false,
      footerIsIncognito
    );

    expect(result).toBe(true);
  });

  it('does not fetch when target message is pre-cutoff or already has a trailing footer', async () => {
    const fetch = vi.fn();

    const preCutoff = makeGuildChunk('1000', 'Pre-cutoff part one', PRE_CUTOFF_MS);
    expect(
      await resolveSweptReplyIncognito(preCutoff, { messages: { fetch } }, false, footerIsIncognito)
    ).toBe(true);

    const withFooter = makeGuildChunk(
      '1001',
      `Single chunk\n${COMPACT_MODEL_FOOTER}`,
      POST_CUTOFF_MS
    );
    expect(
      await resolveSweptReplyIncognito(
        withFooter,
        { messages: { fetch } },
        false,
        footerIsIncognito
      )
    ).toBe(false);

    expect(fetch).not.toHaveBeenCalled();
  });
});
