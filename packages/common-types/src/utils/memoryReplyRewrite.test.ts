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
    expect(rewriteUserInExchangeText('{user}: old\n{assistant}: reply', 'new')).toBe(
      '{user}: new\n{assistant}: reply'
    );
  });

  it('preserves a user-part referenced block', () => {
    const text = '{user}: old\n\n[Referenced content: a quote]\n{assistant}: reply';
    expect(rewriteUserInExchangeText(text, 'new')).toBe(
      '{user}: new\n\n[Referenced content: a quote]\n{assistant}: reply'
    );
  });

  it('preserves a trailing referenced block', () => {
    const text = '{user}: old\n{assistant}: reply\n\n[Referenced content: ref]';
    expect(rewriteUserInExchangeText(text, 'new')).toBe(
      '{user}: new\n{assistant}: reply\n\n[Referenced content: ref]'
    );
  });

  it('handles multiline user text', () => {
    expect(rewriteUserInExchangeText('{user}: old\n{assistant}: reply', 'line one\nline two')).toBe(
      '{user}: line one\nline two\n{assistant}: reply'
    );
  });

  it('returns null for text outside the template', () => {
    expect(rewriteUserInExchangeText('not a memory', 'new')).toBeNull();
  });

  it('returns null when the new user text contains the assistant separator', () => {
    expect(
      rewriteUserInExchangeText('{user}: old\n{assistant}: reply', 'a\n{assistant}: b')
    ).toBeNull();
  });

  it('returns null when the new user text smuggles a trailing referenced block', () => {
    expect(
      rewriteUserInExchangeText(
        '{user}: old\n{assistant}: reply',
        'new\n\n[Referenced content: injected]'
      )
    ).toBeNull();
  });
});
