import { describe, it, expect } from 'vitest';
import { buildFooterLines } from '@tzurot/common-types/constants/footerLines';
import { endsInFooter, extractTrailingFooter, stripTrailingFooter } from './footer.js';

const MODEL_LINE = `-# ${buildFooterLines({ modelUsed: 'anthropic/claude-x' })[0]}`;

/** Footer lines older replies carry; an edit of such a reply must still carry them. */
const LEGACY_FRESH = '-# 🌱 Fresh Mode • Memories not being used';
const LEGACY_INCOGNITO = '-# 👻 Incognito Mode • Memories not being saved';
const LEGACY_GUEST = '-# 🆓 Using free model (no API key required)';

describe('extractTrailingFooter', () => {
  it('returns an empty string when the message ends in no footer', () => {
    expect(extractTrailingFooter('Just a reply.\nSecond line.')).toBe('');
  });

  it('returns the model footer with its leading newline', () => {
    expect(extractTrailingFooter(`Reply text\n${MODEL_LINE}`)).toBe(`\n${MODEL_LINE}`);
  });

  it('returns a multi-line footer block in order', () => {
    const block = `${MODEL_LINE}\n${LEGACY_FRESH}\n${LEGACY_INCOGNITO}`;

    expect(extractTrailingFooter(`Reply\n${block}`)).toBe(`\n${block}`);
  });

  it('stops at the first non-footer line walking up from the end', () => {
    const content = `Reply\n${LEGACY_FRESH}\nmiddle prose\n${LEGACY_INCOGNITO}`;

    expect(extractTrailingFooter(content)).toBe(`\n${LEGACY_INCOGNITO}`);
  });

  it('leaves a footer-looking line in the middle of the text alone', () => {
    expect(extractTrailingFooter(`${LEGACY_FRESH}\nmore text`)).toBe('');
  });

  it('does not treat a user small-text line as a footer', () => {
    expect(extractTrailingFooter('Reply\n-# just a note')).toBe('');
  });

  it('walks past a trailing TTS notice line and drops it from the footer', () => {
    const content = `Reply\n${MODEL_LINE}\n${LEGACY_FRESH}\n-# ⚠️ Mistral skipped: reference audio too long`;

    expect(extractTrailingFooter(content)).toBe(`\n${MODEL_LINE}\n${LEGACY_FRESH}`);
  });

  it('returns no footer when the only trailing lines are TTS notices', () => {
    expect(extractTrailingFooter('Reply\n-# ⚠️ a notice')).toBe('');
  });

  it("drops a reply's own trailing `-# ⚠️` line as a notice (accepted residue)", () => {
    // Notice detection is prefix-only, so a reply whose own last content line
    // starts with the notice prefix is dropped like a TTS notice and the walk
    // continues past it to the footer above.
    const content = `Reply\n-# ⚠️ written by the model\n${MODEL_LINE}`;

    expect(extractTrailingFooter(content)).toBe(`\n${MODEL_LINE}`);
  });

  it('adds the leading newline for a footer-only message', () => {
    expect(extractTrailingFooter(MODEL_LINE)).toBe(`\n${MODEL_LINE}`);
  });

  it('finds the footer past trailing blank lines', () => {
    expect(extractTrailingFooter(`Reply\n\n${MODEL_LINE}\n\n`)).toBe(`\n${MODEL_LINE}`);
  });

  it('recognises a footer line that ends in a trailing space', () => {
    expect(extractTrailingFooter(`Reply\n${MODEL_LINE} `)).toBe(`\n${MODEL_LINE}`);
  });

  it('recognises a footer line that ends in a carriage return', () => {
    expect(extractTrailingFooter(`Reply\n${MODEL_LINE}\r`)).toBe(`\n${MODEL_LINE}`);
  });

  it('ignores an earlier footer copy above a blank line', () => {
    const freshLine = `${LEGACY_FRESH}`;

    expect(extractTrailingFooter(`Reply\n${freshLine}\n\n${MODEL_LINE}`)).toBe(`\n${MODEL_LINE}`);
  });

  it('carries a reply whose own last line matches a footer pattern as footer', () => {
    // Pins current behaviour: the extractor cannot tell a model-written footer-shaped
    // last line from the bot's, so it is preserved as footer rather than edited.
    expect(extractTrailingFooter(`Reply\n${LEGACY_FRESH}`)).toBe(`\n${LEGACY_FRESH}`);
  });

  it('returns no footer for a TTS-notice-shaped line above no real footer line', () => {
    expect(extractTrailingFooter('Reply\n-# ⚠️ model text')).toBe('');
  });

  it('gives the same answer on repeated calls (no shared global-regex state)', () => {
    const content = `Reply\n${MODEL_LINE}`;

    expect(extractTrailingFooter(content)).toBe(extractTrailingFooter(content));
  });

  it('collapses a doubled footer block to one copy, keeping the last', () => {
    const block = `${MODEL_LINE}\n${LEGACY_INCOGNITO}`;

    expect(extractTrailingFooter(`Reply\n${block}\n${block}`)).toBe(`\n${block}`);
  });

  it('keeps the sender order on a partial re-paste (A B then A yields A B)', () => {
    const freshLine = `${LEGACY_FRESH}`;

    expect(extractTrailingFooter(`Reply\n${MODEL_LINE}\n${freshLine}\n${MODEL_LINE}`)).toBe(
      `\n${MODEL_LINE}\n${freshLine}`
    );
  });

  it('orders a partial paste of a later kind before the sender block by sender rank (F then M F yields M F)', () => {
    const freshLine = `${LEGACY_FRESH}`;

    expect(extractTrailingFooter(`Reply\n${freshLine}\n${MODEL_LINE}\n${freshLine}`)).toBe(
      `\n${MODEL_LINE}\n${freshLine}`
    );
  });

  it('drops a TTS notice line even when its body overlaps the piggyback note pattern', () => {
    const overlappingNotice =
      '-# ⚠️ z.ai/glm-5.3-flash is temporarily unavailable, so a fallback free model answered.';

    expect(extractTrailingFooter(`Reply\n${MODEL_LINE}\n${overlappingNotice}`)).toBe(
      `\n${MODEL_LINE}`
    );
  });

  it('returns the maximal current footer unchanged: model line with every tag plus a notice', () => {
    // Pins one-line-per-kind: the largest footer the sender emits must survive
    // the kind-dedupe intact, so a future kind collision fails here.
    for (const style of ['compact', 'words'] as const) {
      const maximal = buildFooterLines({
        style,
        modelUsed: 'openrouter/free',
        routedModel: 'google/gemma-3-27b:free',
        isGuestMode: true,
        freshModeEnabled: true,
        incognitoModeActive: true,
        isLateReply: true,
        isAutoResponse: true,
        piggybackSkipped: true,
        piggybackModel: 'z-ai/glm-5.3-flash',
      })
        .map(line => `-# ${line}`)
        .join('\n');
      expect(maximal.split('\n')).toHaveLength(2);
      expect(extractTrailingFooter(`Reply\n${maximal}`)).toBe(`\n${maximal}`);
    }
  });

  it('carries a mode-only line and a failure notice (footer style off)', () => {
    const block = buildFooterLines({
      style: 'off',
      modelUsed: 'x/y',
      freshModeEnabled: true,
      failure: { category: 'credit_exhaustion', referenceId: 'a1b2c3' },
    })
      .map(line => `-# ${line}`)
      .join('\n');
    expect(block).toBe('-# Mode: 🌱\n-# Failed: out of credit · ref a1b2c3');
    expect(extractTrailingFooter(`Reply\n${block}`)).toBe(`\n${block}`);
  });

  it('drops the owner-only Voice line, as it did the older ⚠️ notice', () => {
    expect(extractTrailingFooter(`Reply\n${MODEL_LINE}\n-# Voice: 2 notices · /inspect`)).toBe(
      `\n${MODEL_LINE}`
    );
  });

  it('treats a single free-form `-# Voice:` notice like the collapsed count: a run of only it is no footer', () => {
    expect(extractTrailingFooter('Reply\n-# Voice: Mistral spoke this reply')).toBe('');
  });

  it('drops a single free-form `-# Voice:` notice below a real footer, as it does the collapsed count', () => {
    expect(extractTrailingFooter(`Reply\n${MODEL_LINE}\n-# Voice: Mistral spoke this reply`)).toBe(
      `\n${MODEL_LINE}`
    );
  });

  it('returns the maximal LEGACY footer unchanged, so an old reply keeps its footer on edit', () => {
    const maximal = [
      '-# Model: [claude-x](<https://openrouter.ai/anthropic/claude-x>) • via OpenRouter • 📍 auto',
      '-# `glm-5.3-flash` is temporarily unavailable, so a fallback free model answered.',
      LEGACY_GUEST,
      LEGACY_FRESH,
      LEGACY_INCOGNITO,
    ].join('\n');

    expect(extractTrailingFooter(`Reply\n${maximal}`)).toBe(`\n${maximal}`);
  });

  it.each([
    [
      'bare-link model line',
      '-# [anthropic/claude-haiku-4.5](<https://openrouter.ai/anthropic/claude-haiku-4.5>) · 🆓',
    ],
    [
      'legacy Model: line',
      '-# Model: [claude-haiku-4.5](<https://openrouter.ai/anthropic/claude-haiku-4.5>) · 🆓',
    ],
    ['current via transcript line', '-# via [Mistral](<https://mistral.ai/news/voxtral>)'],
    ['legacy Transcript: line', '-# Transcript: [Mistral](<https://mistral.ai/news/voxtral>)'],
  ])('extracts and strips %s', (_label, line) => {
    expect(extractTrailingFooter(`Reply\n${line}`)).toBe(`\n${line}`);
    expect(stripTrailingFooter(`Reply\n${line}`)).toBe('Reply');
  });

  it('keeps a character-authored trailing subtext link to a non-model URL in the editable body', () => {
    const content = 'Here is the answer.\n-# [source](<https://en.wikipedia.org/wiki/Example>)';

    expect(extractTrailingFooter(content)).toBe('');
    expect(stripTrailingFooter(content)).toBe(content);

    const withModelFooter =
      'Here is the answer.\n-# [anthropic/claude-haiku-4.5](<https://openrouter.ai/anthropic/claude-haiku-4.5>)';
    expect(extractTrailingFooter(withModelFooter)).toBe(
      '\n-# [anthropic/claude-haiku-4.5](<https://openrouter.ai/anthropic/claude-haiku-4.5>)'
    );
    expect(stripTrailingFooter(withModelFooter)).toBe('Here is the answer.');
  });

  it('keeps a character-authored trailing via link to a non-STT URL in the editable body', () => {
    const content =
      'Here is the quote.\n-# via [Wikipedia](<https://en.wikipedia.org/wiki/Example>)';

    expect(extractTrailingFooter(content)).toBe('');
    expect(stripTrailingFooter(content)).toBe(content);

    const withTranscriptFooter =
      'Here is the quote.\n-# via [Mistral](<https://mistral.ai/news/voxtral>)';
    expect(extractTrailingFooter(withTranscriptFooter)).toBe(
      '\n-# via [Mistral](<https://mistral.ai/news/voxtral>)'
    );
    expect(stripTrailingFooter(withTranscriptFooter)).toBe('Here is the quote.');
  });

  it('extracts and strips MODE_ENDED lines and ranks them after MODEL/FAILED', () => {
    const endedLine =
      '-# 👻 Incognito for Lilith ended <t:1766613600:R>. From this reply on, chats are remembered again.';
    const content = `Reply\n${MODEL_LINE}\n${endedLine}`;
    expect(extractTrailingFooter(content)).toBe(`\n${MODEL_LINE}\n${endedLine}`);
    expect(stripTrailingFooter(content)).toBe('Reply');

    // Out-of-order paste (ended before model) reorders to sender rank (model then ended).
    expect(extractTrailingFooter(`Reply\n${endedLine}\n${MODEL_LINE}`)).toBe(
      `\n${MODEL_LINE}\n${endedLine}`
    );
  });

  it('keeps two different PRESET_NOTICE lines, collapses identical ones, and ranks after MODE_ENDED', () => {
    const endedLine =
      '-# 👻 Incognito for Lilith ended <t:1766613600:R>. From this reply on, chats are remembered again.';
    const noticeA = '-# Preset Alpha was updated — your replies now use the new settings.';
    const noticeB = "-# Preset Beta is no longer shared; you'll keep using it.";

    // Distinct preset notices both survive in order; identical copies collapse.
    const doubled = `Reply\n${MODEL_LINE}\n${endedLine}\n${noticeA}\n${noticeB}\n${noticeA}`;
    expect(extractTrailingFooter(doubled)).toBe(
      `\n${MODEL_LINE}\n${endedLine}\n${noticeA}\n${noticeB}`
    );
    expect(stripTrailingFooter(doubled)).toBe('Reply');

    // Out-of-order paste reorders preset notices after MODE_ENDED.
    expect(extractTrailingFooter(`Reply\n${noticeA}\n${endedLine}\n${MODEL_LINE}`)).toBe(
      `\n${MODEL_LINE}\n${endedLine}\n${noticeA}`
    );
  });
});

describe('stripTrailingFooter', () => {
  const INCOGNITO_LINE = `${LEGACY_INCOGNITO}`;

  it('removes a pasted model footer, leaving the reply text only', () => {
    expect(stripTrailingFooter(`Reply text\n${MODEL_LINE}`)).toBe('Reply text');
  });

  it('removes a pasted footer and a trailing newline', () => {
    expect(stripTrailingFooter(`Reply text\n${MODEL_LINE}\n`)).toBe('Reply text');
  });

  it('returns text with no trailing footer identical, trailing newline included', () => {
    const text = 'Reply with no footer.\n';

    expect(stripTrailingFooter(text)).toBe(text);
  });

  it('returns an empty string for a footer-only submission', () => {
    expect(stripTrailingFooter(`${MODEL_LINE}\n${INCOGNITO_LINE}`)).toBe('');
  });

  it('leaves a footer-looking line in the middle of the text alone', () => {
    const text = `${INCOGNITO_LINE}\nmore text after it`;

    expect(stripTrailingFooter(text)).toBe(text);
  });

  it('strips a doubled pasted footer block wholly', () => {
    const block = `${MODEL_LINE}\n${INCOGNITO_LINE}`;

    expect(stripTrailingFooter(`Reply text\n${block}\n${block}`)).toBe('Reply text');
  });

  it('strips a footer run that ends in a TTS notice line', () => {
    expect(stripTrailingFooter(`Reply\n${MODEL_LINE}\n-# ⚠️ notice`)).toBe('Reply');
  });

  it('strips a single free-form `-# Voice:` notice as a footer run (like the collapsed count)', () => {
    expect(stripTrailingFooter('Reply\n-# Voice: Mistral spoke this reply')).toBe('Reply');
  });

  it('strips a model-written `-# Voice:` line as the cost of the free-form anchor (deliberate asymmetry)', () => {
    // The asymmetry stripTrailingFooter's JSDoc documents: a model-written
    // free-form Voice line is indistinguishable from the owner notice, so it
    // leaves the editable body even with no real footer lines anywhere.
    expect(stripTrailingFooter('Reply text\n-# Voice: whisper')).toBe('Reply text');
  });

  it('keeps whitespace on the last real reply line', () => {
    expect(stripTrailingFooter('Reply  \n' + MODEL_LINE)).toBe('Reply  ');
  });

  it('drops blank lines between the reply and the footer', () => {
    expect(stripTrailingFooter(`Reply\n\n${MODEL_LINE}`)).toBe('Reply');
  });

  it('keeps a model-written TTS-notice-shaped line above the first real footer line', () => {
    const text = 'Reply\n-# ⚠️ model text';

    expect(stripTrailingFooter(text)).toBe(text);
  });

  it('strips the footer from the first real footer line, keeping the notice-shaped line above it', () => {
    expect(stripTrailingFooter(`Reply\n-# ⚠️ model text\n${MODEL_LINE}\n-# ⚠️ notice`)).toBe(
      'Reply\n-# ⚠️ model text'
    );
  });

  it('treats a run of only TTS-notice-shaped lines as reply text', () => {
    const text = '-# ⚠️ a\n-# ⚠️ b';

    expect(stripTrailingFooter(text)).toBe(text);
  });

  it('keeps a pasted owner-only TTS notice with no footer line above it as reply text (known limit)', () => {
    const text = 'Reply\n-# ⚠️ Mistral skipped: reference audio too long';

    expect(stripTrailingFooter(text)).toBe(text);
    expect(extractTrailingFooter(text)).toBe('');
  });

  it('strips a footer line that ends in a trailing space', () => {
    expect(stripTrailingFooter(`Reply\n${MODEL_LINE} `)).toBe('Reply');
  });

  it('strips a footer line that ends in a carriage return', () => {
    expect(stripTrailingFooter(`Reply\n${MODEL_LINE}\r`)).toBe('Reply');
  });

  it('strips a CRLF footer without leaving the separator carriage return on the reply', () => {
    expect(stripTrailingFooter(`Line one\r\nReply\r\n${MODEL_LINE}\r\n`)).toBe('Line one\r\nReply');
  });

  it('strips footer copies split by a blank line', () => {
    expect(stripTrailingFooter(`Reply\n${MODEL_LINE}\n\n${MODEL_LINE}`)).toBe('Reply');
  });
});

describe('stripTrailingFooter known limit', () => {
  it('stops at a notice-only last block below a blank line (known limit)', () => {
    const text = `Reply\n${MODEL_LINE}\n\n-# ⚠️ notice`;

    expect(stripTrailingFooter(text)).toBe(text);
    expect(endsInFooter(text)).toBe(false);
  });

  it('stops at a notice-only block separated by blank lines between footer copies (known limit)', () => {
    const text = `Reply\n${MODEL_LINE}\n\n-# ⚠️ notice\n\n${MODEL_LINE}`;

    expect(stripTrailingFooter(text)).toBe(`Reply\n${MODEL_LINE}\n\n-# ⚠️ notice`);
    expect(endsInFooter(text)).toBe(true);
  });
});

describe('endsInFooter', () => {
  it('is true when the text ends in a real footer line', () => {
    expect(endsInFooter(`Reply\n${MODEL_LINE}`)).toBe(true);
  });

  it('is true for footer copies split by blank lines', () => {
    expect(endsInFooter(`Reply\n${MODEL_LINE}\n\n${MODEL_LINE}`)).toBe(true);
  });

  it('is false for plain reply text', () => {
    expect(endsInFooter('Just a reply.\nSecond line.')).toBe(false);
  });

  it('is false when the only trailing lines are TTS notices', () => {
    expect(endsInFooter('Reply\n-# ⚠️ a notice')).toBe(false);
  });

  it('is true for a single free-form `-# Voice:` notice (it anchors the run like the collapsed count)', () => {
    expect(endsInFooter('Reply\n-# Voice: Mistral spoke this reply')).toBe(true);
  });
});
