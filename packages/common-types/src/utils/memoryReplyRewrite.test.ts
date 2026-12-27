import { describe, expect, it } from 'vitest';
import { rewriteReplyInExchangeText, rewriteUserInExchangeText } from './memoryReplyRewrite.js';

describe('rewriteReplyInExchangeText', () => {
  it('replaces the assistant half', () => {
    expect(rewriteReplyInExchangeText('{user}: hi\n{assistant}: old', 'new')).toBe(
      '{user}: hi\n{assistant}: new'
    );
  });

  it('keeps the trailing referenced block', () => {
    const text = '{user}: hi\n{assistant}: old\n\n[Referenced content: ref]';
    expect(rewriteReplyInExchangeText(text, 'new')).toBe(
      '{user}: hi\n{assistant}: new\n\n[Referenced content: ref]'
    );
  });

  it('rewrites a user-part-block exchange when the new reply ends in a bracket', () => {
    const text = '{user}: hi\n\n[Referenced content: a quote]\n{assistant}: old reply';
    expect(rewriteReplyInExchangeText(text, '*smiles* [waves]')).toBe(
      '{user}: hi\n\n[Referenced content: a quote]\n{assistant}: *smiles* [waves]'
    );
  });

  it('returns null for text outside the template', () => {
    expect(rewriteReplyInExchangeText('not a memory', 'new')).toBeNull();
  });

  it('returns null when the new reply carries the separator', () => {
    expect(
      rewriteReplyInExchangeText('{user}: hi\n{assistant}: old', 'a\n{assistant}: b')
    ).toBeNull();
  });
});

describe('rewriteUserInExchangeText', () => {
  it('replaces the user half in a standard exchange', () => {
    expect(rewriteUserInExchangeText('{user}: old\n{assistant}: reply', 'old', 'new')).toBe(
      '{user}: new\n{assistant}: reply'
    );
  });

  it('preserves a user-part referenced block', () => {
    const text = '{user}: old\n\n[Referenced content: a quote]\n{assistant}: reply';
    expect(rewriteUserInExchangeText(text, 'old', 'new')).toBe(
      '{user}: new\n\n[Referenced content: a quote]\n{assistant}: reply'
    );
  });

  it('preserves a trailing referenced block', () => {
    const text = '{user}: old\n{assistant}: reply\n\n[Referenced content: ref]';
    expect(rewriteUserInExchangeText(text, 'old', 'new')).toBe(
      '{user}: new\n{assistant}: reply\n\n[Referenced content: ref]'
    );
  });

  it('preserves an attachment description tail when editing the caption', () => {
    const text = '{user}: look at this\n\n[Image: cat.jpg]\nA cat\n{assistant}: Cute!';
    expect(rewriteUserInExchangeText(text, 'look at this', 'look at my cat')).toBe(
      '{user}: look at my cat\n\n[Image: cat.jpg]\nA cat\n{assistant}: Cute!'
    );
  });

  it('preserves a voice transcript tail when editing the accompanying text', () => {
    const text =
      '{user}: listen to this\n\n[Voice message transcript: hello world]\n{assistant}: Heard!';
    expect(rewriteUserInExchangeText(text, 'listen to this', 'check this clip')).toBe(
      '{user}: check this clip\n\n[Voice message transcript: hello world]\n{assistant}: Heard!'
    );
  });

  it('preserves both an attachment tail and a user-part referenced block', () => {
    const text =
      '{user}: look at this\n\n[Image: cat.jpg]\nA cat\n\n[Referenced content: a quote]\n{assistant}: Cute!';
    expect(rewriteUserInExchangeText(text, 'look at this', 'look at my cat')).toBe(
      '{user}: look at my cat\n\n[Image: cat.jpg]\nA cat\n\n[Referenced content: a quote]\n{assistant}: Cute!'
    );
  });

  it('preserves both an attachment tail and a trailing referenced block', () => {
    const text =
      '{user}: look at this\n\n[Image: cat.jpg]\nA cat\n{assistant}: Cute!\n\n[Referenced content: ref]';
    expect(rewriteUserInExchangeText(text, 'look at this', 'look at my cat')).toBe(
      '{user}: look at my cat\n\n[Image: cat.jpg]\nA cat\n{assistant}: Cute!\n\n[Referenced content: ref]'
    );
  });

  it('matches when previousUser carries a legacy [DisplayName]: prefix', () => {
    expect(
      rewriteUserInExchangeText('{user}: old\n{assistant}: reply', '[Alice]: old', 'new')
    ).toBe('{user}: new\n{assistant}: reply');
  });

  it('matches attachment tail when previousUser carries a legacy [DisplayName]: prefix', () => {
    const text = '{user}: look at this\n\n[Image: cat.jpg]\nA cat\n{assistant}: Cute!';
    expect(rewriteUserInExchangeText(text, '[Alice]: look at this', 'look at my cat')).toBe(
      '{user}: look at my cat\n\n[Image: cat.jpg]\nA cat\n{assistant}: Cute!'
    );
  });

  it('matches across whitespace-normalized differences from chunk collation', () => {
    expect(
      rewriteUserInExchangeText(
        '{user}: line one\nline two\n{assistant}: reply',
        'line one line two',
        'edited lines'
      )
    ).toBe('{user}: edited lines\n{assistant}: reply');
  });

  it('handles multiline user text', () => {
    expect(
      rewriteUserInExchangeText('{user}: old\n{assistant}: reply', 'old', 'line one\nline two')
    ).toBe('{user}: line one\nline two\n{assistant}: reply');
  });

  it('returns null when stored user half does not match previousUser (compare-and-swap guard)', () => {
    expect(
      rewriteUserInExchangeText('{user}: hand-edited memory\n{assistant}: reply', 'old', 'new')
    ).toBeNull();
  });

  it('returns null for a voice-only transcript whose stored text differs from previousUser', () => {
    expect(
      rewriteUserInExchangeText(
        '{user}: [Voice message transcript: hi there]\n{assistant}: reply',
        'Hello',
        'new'
      )
    ).toBeNull();
  });

  it('returns null for a forwarded-wrapped turn whose unwrapped text equals previousUser (CAS guard)', () => {
    expect(
      rewriteUserInExchangeText(
        '{user}: [Forwarded content: Book club at 2pm]\n{assistant}: reply',
        'Book club at 2pm',
        'edited text'
      )
    ).toBeNull();
  });

  it('returns null for text outside the template', () => {
    expect(rewriteUserInExchangeText('not a memory', 'not a memory', 'new')).toBeNull();
  });

  it('returns null when the new user text contains the assistant separator', () => {
    expect(
      rewriteUserInExchangeText('{user}: old\n{assistant}: reply', 'old', 'a\n{assistant}: b')
    ).toBeNull();
  });

  it('returns null when the new user text smuggles a trailing referenced block', () => {
    expect(
      rewriteUserInExchangeText(
        '{user}: old\n{assistant}: reply',
        'old',
        'new\n\n[Referenced content: injected]'
      )
    ).toBeNull();
  });
});
