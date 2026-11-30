import { describe, it, expect } from 'vitest';
import { BOT_FOOTER_TEXT, buildModelFooterText } from '@tzurot/common-types/constants/discord';
import {
  endsInTtsNoticeShapedRun,
  extractTrailingFooter,
  stripTrailingBotFooterLines,
  stripTrailingFooter,
} from './footer.js';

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

  it('carries a reply whose own last line matches a footer pattern as footer', () => {
    // Pins current behaviour: the extractor cannot tell a model-written footer-shaped
    // last line from the bot's, so it is preserved as footer rather than edited.
    expect(extractTrailingFooter(`Reply\n-# ${BOT_FOOTER_TEXT.FRESH_MODE}`)).toBe(
      `\n-# ${BOT_FOOTER_TEXT.FRESH_MODE}`
    );
  });

  it('gives the same answer on repeated calls (no shared global-regex state)', () => {
    const content = `Reply\n${MODEL_LINE}`;

    expect(extractTrailingFooter(content)).toBe(extractTrailingFooter(content));
  });

  it('collapses a doubled footer block to one copy, keeping the last', () => {
    const block = `${MODEL_LINE}\n-# ${BOT_FOOTER_TEXT.INCOGNITO_MODE}`;

    expect(extractTrailingFooter(`Reply\n${block}\n${block}`)).toBe(`\n${block}`);
  });

  it('returns the maximal footer unchanged: auto-badged model line plus every mode line', () => {
    // Pins one-line-per-kind: the largest footer the sender emits must survive
    // the kind-dedupe intact, so a future kind collision fails here.
    const autoModelLine = `-# ${buildModelFooterText(
      'anthropic/claude-x',
      'https://openrouter.ai/anthropic/claude-x',
      { withAutoBadge: true }
    )}`;
    const maximal = [
      autoModelLine,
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
});

describe('stripTrailingBotFooterLines', () => {
  it('removes a trailing real footer line', () => {
    expect(stripTrailingBotFooterLines(`Reply\n${MODEL_LINE}`)).toBe('Reply');
  });

  it('keeps a trailing TTS notice line, which may be reply text', () => {
    expect(stripTrailingBotFooterLines('Reply\n-# ⚠️ x')).toBe('Reply\n-# ⚠️ x');
  });

  it('drops the footer after a kept TTS notice line and keeps the notice', () => {
    expect(stripTrailingBotFooterLines(`Reply\n-# ⚠️ x\n${MODEL_LINE}`)).toBe('Reply\n-# ⚠️ x');
  });

  it('returns text with no footer run identical', () => {
    const text = 'Reply with no footer.\n';

    expect(stripTrailingBotFooterLines(text)).toBe(text);
  });
});

describe('endsInTtsNoticeShapedRun', () => {
  it('is true when the trailing footer run contains a TTS notice line', () => {
    expect(endsInTtsNoticeShapedRun('Reply\n-# ⚠️ x')).toBe(true);
  });

  it('is true for a footer run that mixes a model line and a TTS notice line', () => {
    expect(endsInTtsNoticeShapedRun(`Reply\n${MODEL_LINE}\n-# ⚠️ x`)).toBe(true);
  });

  it('is false for a trailing model footer with no TTS notice line', () => {
    expect(endsInTtsNoticeShapedRun(`Reply\n${MODEL_LINE}`)).toBe(false);
  });

  it('is false for text with no footer run', () => {
    expect(endsInTtsNoticeShapedRun('Reply')).toBe(false);
  });
});
