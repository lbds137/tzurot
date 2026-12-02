import { describe, it, expect } from 'vitest';
import { GUEST_MODE } from '@tzurot/common-types/constants/ai';
import {
  BOT_FOOTER_TEXT,
  buildModelFooterText,
  buildPiggybackNoteLine,
} from '@tzurot/common-types/constants/discord';
import { endsInFooter, extractTrailingFooter, stripTrailingFooter } from './footer.js';

const MODEL_LINE = `-# ${buildModelFooterText('anthropic/claude-x', 'https://openrouter.ai/anthropic/claude-x', {})}`;

describe('extractTrailingFooter', () => {
  it('returns an empty string when the message ends in no footer', () => {
    expect(extractTrailingFooter('Just a reply.\nSecond line.')).toBe('');
  });

  it('returns the model footer with its leading newline', () => {
    expect(extractTrailingFooter(`Reply text\n${MODEL_LINE}`)).toBe(`\n${MODEL_LINE}`);
  });

  it('returns a multi-line footer block in order', () => {
    const block = `${MODEL_LINE}\n-# ${BOT_FOOTER_TEXT.FRESH_MODE}\n-# ${BOT_FOOTER_TEXT.INCOGNITO_MODE}`;

    expect(extractTrailingFooter(`Reply\n${block}`)).toBe(`\n${block}`);
  });

  it('stops at the first non-footer line walking up from the end', () => {
    const content = `Reply\n-# ${BOT_FOOTER_TEXT.FRESH_MODE}\nmiddle prose\n-# ${BOT_FOOTER_TEXT.INCOGNITO_MODE}`;

    expect(extractTrailingFooter(content)).toBe(`\n-# ${BOT_FOOTER_TEXT.INCOGNITO_MODE}`);
  });

  it('leaves a footer-looking line in the middle of the text alone', () => {
    expect(extractTrailingFooter(`-# ${BOT_FOOTER_TEXT.FRESH_MODE}\nmore text`)).toBe('');
  });

  it('does not treat a user small-text line as a footer', () => {
    expect(extractTrailingFooter('Reply\n-# just a note')).toBe('');
  });

  it('walks past a trailing TTS notice line and drops it from the footer', () => {
    const content = `Reply\n${MODEL_LINE}\n-# ${BOT_FOOTER_TEXT.FRESH_MODE}\n-# ⚠️ Mistral skipped: reference audio too long`;

    expect(extractTrailingFooter(content)).toBe(
      `\n${MODEL_LINE}\n-# ${BOT_FOOTER_TEXT.FRESH_MODE}`
    );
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
    const freshLine = `-# ${BOT_FOOTER_TEXT.FRESH_MODE}`;

    expect(extractTrailingFooter(`Reply\n${freshLine}\n\n${MODEL_LINE}`)).toBe(`\n${MODEL_LINE}`);
  });

  it('carries a reply whose own last line matches a footer pattern as footer', () => {
    // Pins current behaviour: the extractor cannot tell a model-written footer-shaped
    // last line from the bot's, so it is preserved as footer rather than edited.
    expect(extractTrailingFooter(`Reply\n-# ${BOT_FOOTER_TEXT.FRESH_MODE}`)).toBe(
      `\n-# ${BOT_FOOTER_TEXT.FRESH_MODE}`
    );
  });

  it('returns no footer for a TTS-notice-shaped line above no real footer line', () => {
    expect(extractTrailingFooter('Reply\n-# ⚠️ model text')).toBe('');
  });

  it('gives the same answer on repeated calls (no shared global-regex state)', () => {
    const content = `Reply\n${MODEL_LINE}`;

    expect(extractTrailingFooter(content)).toBe(extractTrailingFooter(content));
  });

  it('collapses a doubled footer block to one copy, keeping the last', () => {
    const block = `${MODEL_LINE}\n-# ${BOT_FOOTER_TEXT.INCOGNITO_MODE}`;

    expect(extractTrailingFooter(`Reply\n${block}\n${block}`)).toBe(`\n${block}`);
  });

  it('keeps the sender order on a partial re-paste (A B then A yields A B)', () => {
    const freshLine = `-# ${BOT_FOOTER_TEXT.FRESH_MODE}`;

    expect(extractTrailingFooter(`Reply\n${MODEL_LINE}\n${freshLine}\n${MODEL_LINE}`)).toBe(
      `\n${MODEL_LINE}\n${freshLine}`
    );
  });

  it('orders a partial paste of a later kind before the sender block by sender rank (F then M F yields M F)', () => {
    const freshLine = `-# ${BOT_FOOTER_TEXT.FRESH_MODE}`;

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

  it('returns the maximal footer unchanged: auto-badged model line plus every mode line', () => {
    // Pins one-line-per-kind: the largest footer the sender emits must survive
    // the kind-dedupe intact, so a future kind collision fails here. Line order
    // mirrors buildResponseFooter: model line, piggyback note, guest, fresh,
    // incognito.
    const autoModelLine = `-# ${buildModelFooterText(
      'anthropic/claude-x',
      'https://openrouter.ai/anthropic/claude-x',
      { withAutoBadge: true }
    )}`;
    const piggybackLine = buildPiggybackNoteLine('z.ai/glm-5.3-flash').slice(1);
    const maximal = [
      autoModelLine,
      piggybackLine,
      `-# ${GUEST_MODE.FOOTER_MESSAGE}`,
      `-# ${BOT_FOOTER_TEXT.FRESH_MODE}`,
      `-# ${BOT_FOOTER_TEXT.INCOGNITO_MODE}`,
    ].join('\n');

    expect(extractTrailingFooter(`Reply\n${maximal}`)).toBe(`\n${maximal}`);
  });
});

describe('stripTrailingFooter', () => {
  const INCOGNITO_LINE = `-# ${BOT_FOOTER_TEXT.INCOGNITO_MODE}`;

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
});
