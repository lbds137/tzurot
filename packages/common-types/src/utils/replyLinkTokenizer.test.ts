import { describe, it, expect } from 'vitest';
import {
  OVERLONG_LINK_LENGTH,
  scanReplyLinkTokens,
  type ReplyLinkToken,
} from './replyLinkTokenizer.js';

function collect(text: string, scanCodeContents = false): ReplyLinkToken[] {
  const tokens: ReplyLinkToken[] = [];
  scanReplyLinkTokens(text, text.length, scanCodeContents, tok => {
    tokens.push(tok);
  });
  return tokens;
}

describe('scanReplyLinkTokens', () => {
  it('recognizes escape pairs, closed code, autolinks, and bare links in priority order', () => {
    const tokens = collect('\\<https://a.example> `https://b.example` <https://c.example>');
    expect(tokens).toEqual([
      { kind: 'escape', raw: '\\<' },
      {
        kind: 'link',
        url: 'https://a.example',
        suffix: '',
        isMaskedTarget: false,
        maskedFollowerOk: false,
      },
      { kind: 'text', raw: '> ' },
      { kind: 'code', raw: '`https://b.example`' },
      { kind: 'text', raw: ' ' },
      { kind: 'autolink', raw: '<https://c.example>', url: 'https://c.example' },
    ]);
  });

  it('marks masked link targets and checks what follows the closing parenthesis', () => {
    const good = collect('[t](https://a.example "title").');
    expect(good[1]).toEqual({
      kind: 'link',
      url: 'https://a.example',
      suffix: '',
      isMaskedTarget: true,
      maskedFollowerOk: true,
    });

    const bad = collect('[t](https://a.example "title")tail');
    expect(bad[1]).toEqual({
      kind: 'link',
      url: 'https://a.example',
      suffix: '',
      isMaskedTarget: true,
      maskedFollowerOk: false,
    });
  });

  it('scans inside code spans when scanCodeContents is true or long text has whitespace in inline code', () => {
    const insideFence = collect('```\nhttps://fenced.example\n```', true);
    expect(insideFence.some(t => t.kind === 'link' && t.url === 'https://fenced.example')).toBe(
      true
    );

    const longInput = `${'x'.repeat(OVERLONG_LINK_LENGTH)}\`a https://split.example b\``;
    const longTokens = collect(longInput, false);
    expect(longTokens.some(t => t.kind === 'link' && t.url === 'https://split.example')).toBe(true);
  });

  it.each([
    { input: 'https://e.example/a_(b)', url: 'https://e.example/a_(b)', suffix: '' },
    { input: 'https://e.example/a_(b).', url: 'https://e.example/a_(b)', suffix: '.' },
    { input: 'https://e.example/a)', url: 'https://e.example/a', suffix: ')' },
    { input: 'https://e.example/a_(b))', url: 'https://e.example/a_(b)', suffix: ')' },
    { input: '(https://e.example/a_(b))', url: 'https://e.example/a_(b)', suffix: ')' },
  ])('trims trailing punctuation identically for $input', ({ input, url, suffix }) => {
    const linkTokens = collect(input).filter(
      (t): t is Extract<ReplyLinkToken, { kind: 'link' }> => t.kind === 'link'
    );
    expect(linkTokens).toHaveLength(1);
    expect(linkTokens[0].url).toBe(url);
    expect(linkTokens[0].suffix).toBe(suffix);
  });

  it('caps masked title scanning at 2,000 characters and treats longer titles as unclosed', () => {
    const overCap = `[t](https://e.example/a "${'a'.repeat(2005)}")`;
    const link = collect(overCap).find(
      (t): t is Extract<ReplyLinkToken, { kind: 'link' }> => t.kind === 'link'
    );
    expect(link?.isMaskedTarget).toBe(true);
    expect(link?.maskedFollowerOk).toBe(false);
  });
});
