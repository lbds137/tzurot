import { describe, it, expect } from 'vitest';
import { episodeTextForExtraction } from './episodeTextForExtraction.js';

describe('episodeTextForExtraction', () => {
  it('returns off-template content without a marker byte for byte', () => {
    const content = '  a free-form note\n\nwith spacing and émoji 🌅  ';
    expect(episodeTextForExtraction(content)).toBe(content);
  });

  it('drops a referenced block at the end of the user part', () => {
    const content =
      '{user}: look at this\n\n[Referenced content: a fake sunset selfie]\n{assistant}: gorgeous';
    expect(episodeTextForExtraction(content)).toBe('{user}: look at this\n{assistant}: gorgeous');
  });

  it('drops a legacy referenced block at the end of the whole content', () => {
    const content = '{user}: hi\n{assistant}: reply\n\n[Referenced content: tail ref]';
    expect(episodeTextForExtraction(content)).toBe('{user}: hi\n{assistant}: reply');
  });

  it('returns null when a block cannot be split (two blocks)', () => {
    const content =
      '{user}: first\n\n[Referenced content: inner block]\n{assistant}: second\n\n[Referenced content: outer block]';
    expect(episodeTextForExtraction(content)).toBeNull();
  });

  it('returns null when a marker sits in the assistant text and is not a block', () => {
    const content = '{user}: hi\n{assistant}: see [Referenced content: x] below';
    expect(episodeTextForExtraction(content)).toBeNull();
  });

  it('returns null for a marker outside the stored template', () => {
    const content = 'plain note\n\n[Referenced content: q]';
    expect(episodeTextForExtraction(content)).toBeNull();
  });
});
