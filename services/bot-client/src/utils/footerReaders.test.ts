/**
 * One table of footer lines, run through every reader of the footer
 * vocabulary. The table is written out by hand: rows generated from the
 * vocabulary would vanish together with a deleted entry.
 */

import { describe, it, expect } from 'vitest';
import { Collection, MessageReferenceType, type Message } from 'discord.js';
import {
  FOOTER_MODE_TAGS,
  type FooterModeTag,
} from '@tzurot/common-types/constants/footerVocabulary';
import { footerHasModeTag } from '@tzurot/common-types/constants/footerLines';
import { normalizeMessageForContext, stripBotFooters } from '@tzurot/common-types/utils/discord';
import { extractTrailingFooter, stripTrailingFooter } from './editResponse/footer.js';
import { extractForwardedContentForPrompt } from './forwardedMessageUtils.js';
import { footerIsIncognito } from './messageCharacterLookup.js';

const BODY = 'The reply body.';
const MODEL_HEAD =
  '-# [anthropic/claude-haiku-4.5](<https://openrouter.ai/anthropic/claude-haiku-4.5>) · ';

interface FooterRow {
  line: string;
  /** Modes the line states. */
  tags: readonly FooterModeTag[];
  /** A standalone pre-vocabulary line, which `footerHasModeTag` does not read. */
  legacy?: boolean;
  /** A standalone notice line (not a mode-tag line), which `footerHasModeTag` does not read. */
  notice?: boolean;
  /** Where a single-tag row puts its token; the completeness check reads these. */
  position?: 'model' | 'alone';
  token?: string;
}

function afterModel(token: string, tag: FooterModeTag): FooterRow {
  return { line: `${MODEL_HEAD}${token}`, tags: [tag], position: 'model', token };
}

function alone(token: string, tag: FooterModeTag): FooterRow {
  return { line: `-# Mode: ${token}`, tags: [tag], position: 'alone', token };
}

const ROWS: readonly FooterRow[] = [
  { line: '-# 🌱 Fresh Mode • Memories not being used', tags: ['fresh'], legacy: true },
  { line: '-# 👻 Incognito Mode • Memories not being saved', tags: ['incognito'], legacy: true },
  { line: '-# 🔒 Focus Mode • LTM retrieval disabled', tags: [], legacy: true },

  afterModel('free', 'free'),
  afterModel('🆓', 'free'),
  alone('free', 'free'),
  alone('🆓', 'free'),
  afterModel('fresh', 'fresh'),
  afterModel('🌱', 'fresh'),
  alone('fresh', 'fresh'),
  alone('🌱', 'fresh'),
  afterModel('incognito', 'incognito'),
  afterModel('👻', 'incognito'),
  alone('incognito', 'incognito'),
  alone('👻', 'incognito'),
  afterModel('late', 'late'),
  afterModel('⏰', 'late'),
  alone('late', 'late'),
  alone('⏰', 'late'),
  afterModel('auto-reply', 'autoReply'),
  afterModel('📍', 'autoReply'),
  alone('auto-reply', 'autoReply'),
  alone('📍', 'autoReply'),
  afterModel('stranger', 'stranger'),
  afterModel('🫥', 'stranger'),
  alone('stranger', 'stranger'),
  alone('🫥', 'stranger'),
  afterModel('off-record', 'offRecord'),
  afterModel('🤫', 'offRecord'),
  alone('off-record', 'offRecord'),
  alone('🤫', 'offRecord'),

  { line: '-# Mode: 🌱 🫥', tags: ['fresh', 'stranger'] },
  { line: '-# Mode: fresh · off-record', tags: ['fresh', 'offRecord'] },

  {
    line: '-# 👻 Incognito for Lilith ended <t:1766613600:R>. From this reply on, chats are remembered again.',
    tags: [],
    notice: true,
  },
  {
    line: '-# 🤫 Off the record with Lilith ended <t:1766613600:R>. From this reply on, chats are remembered again.',
    tags: [],
    notice: true,
  },
  {
    line: '-# 🌱 Fresh mode for Lilith ended <t:1766613600:R>. From this reply on, it uses what it remembers about you.',
    tags: [],
    notice: true,
  },
  {
    line: "-# 👻 Incognito for Lilith ended <t:1766613600:R>. You're still off the record.",
    tags: [],
    notice: true,
  },
  {
    line: '-# 👻 Incognito for Lilith ended <t:1766613600:R>. Fresh mode is still on; chats are remembered again.',
    tags: [],
    notice: true,
  },
];

const NO_TRACE_TAGS: readonly FooterModeTag[] = ['incognito', 'stranger', 'offRecord'];

function vocabulary(): Record<FooterModeTag, { word: string; emoji: string }> {
  return FOOTER_MODE_TAGS;
}

function forwardOf(content: string): Message {
  return {
    content: '',
    reference: { type: MessageReferenceType.Forward },
    messageSnapshots: new Collection([['1', { content }]]),
  } as unknown as Message;
}

describe.each(ROWS)('footer line $line', ({ line, tags, legacy, notice }) => {
  const content = `${BODY}\n${line}`;

  it('is stripped by stripBotFooters', () => {
    expect(stripBotFooters(content)).toBe(BODY);
  });

  it('is stripped by normalizeMessageForContext', () => {
    expect(normalizeMessageForContext(content)).toBe(BODY);
  });

  it('is stripped by stripTrailingFooter', () => {
    expect(stripTrailingFooter(content)).toBe(BODY);
  });

  it('is stripped from a forwarded snapshot', () => {
    expect(extractForwardedContentForPrompt(forwardOf(content))).toBe(BODY);
  });

  it('is carried unchanged by extractTrailingFooter', () => {
    expect(extractTrailingFooter(content)).toBe(`\n${line}`);
  });

  it.runIf(legacy !== true && notice !== true)(
    'reports exactly its own tags from footerHasModeTag',
    () => {
      const found = (Object.keys(vocabulary()) as FooterModeTag[]).filter(tag =>
        footerHasModeTag(content, tag)
      );
      expect(found.sort()).toEqual([...tags].sort());
    }
  );

  it('is read as incognito by footerIsIncognito only for a no-trace mode', () => {
    expect(footerIsIncognito(content)).toBe(tags.some(tag => NO_TRACE_TAGS.includes(tag)));
  });
});

describe('footer table completeness', () => {
  it.each(['model', 'alone'] as const)(
    'covers exactly the vocabulary words and emoji in the %s position',
    position => {
      const expected = Object.values(vocabulary()).flatMap(({ word, emoji }) => [word, emoji]);
      const covered = ROWS.filter(row => row.position === position).map(row => row.token);
      expect([...covered].sort()).toEqual(expected.sort());
    }
  );
});
