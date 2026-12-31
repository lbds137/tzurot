import { describe, it, expect } from 'vitest';
import { FACT_TAG_KINDS } from './factTags.js';

describe('FACT_TAG_KINDS', () => {
  it('pins the exact six fact tag kinds, in order', () => {
    expect(FACT_TAG_KINDS).toEqual([
      'commitment:promise',
      'commitment:decision',
      'commitment:address',
      'commitment:advice',
      'relationship:reference',
      'relationship:disposition',
    ]);
  });
});
