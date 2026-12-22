import { describe, it, expect } from 'vitest';
import { escapeLikeWildcards } from './likeEscape.js';

describe('escapeLikeWildcards', () => {
  it('escapes a backslash', () => {
    expect(escapeLikeWildcards('a\\b')).toBe('a\\\\b');
  });

  it('escapes a percent sign', () => {
    expect(escapeLikeWildcards('50%')).toBe('50\\%');
  });

  it('escapes an underscore', () => {
    expect(escapeLikeWildcards('a_b')).toBe('a\\_b');
  });

  it('escapes every one of a mix, the backslash once', () => {
    expect(escapeLikeWildcards('\\%_%')).toBe('\\\\\\%\\_\\%');
  });

  it('leaves text with none of them alone', () => {
    expect(escapeLikeWildcards('plain text.')).toBe('plain text.');
    expect(escapeLikeWildcards('')).toBe('');
  });
});
