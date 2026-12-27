import { describe, it, expect } from 'vitest';
import { EDIT_RESPONSE_MAX_CONTENT_LENGTH } from '@tzurot/common-types/constants/discord';
import { BRACKETED_TOO_LONG_MESSAGE, prepareEditedText } from './prepareEditedText.js';

describe('prepareEditedText', () => {
  it('brackets newly added links while keeping links already bare in the stored text', () => {
    const stored = 'Check https://kept.example';
    const submitted = 'Check https://kept.example and https://added.example';

    expect(prepareEditedText(submitted, stored)).toEqual({
      kind: 'ready',
      text: 'Check https://kept.example and <https://added.example>',
    });
  });

  it('returns unchanged when the only edit removes angle brackets from a stored link', () => {
    const stored = 'Check <https://stored.example>';
    const submitted = 'Check https://stored.example';

    expect(prepareEditedText(submitted, stored)).toEqual({ kind: 'unchanged' });
  });

  it('returns too-long when wrapping new links pushes the text past the edit cap', () => {
    const link = 'https://new.example';
    const padding = 'a'.repeat(EDIT_RESPONSE_MAX_CONTENT_LENGTH - link.length);
    const submitted = `${padding}${link}`;
    expect(submitted.length).toBe(EDIT_RESPONSE_MAX_CONTENT_LENGTH);

    expect(prepareEditedText(submitted, 'old')).toEqual({
      kind: 'too-long',
      message: BRACKETED_TOO_LONG_MESSAGE,
    });
  });
});
