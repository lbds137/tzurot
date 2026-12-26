import { describe, it, expect } from 'vitest';
import { OWNER_ONLY_SECTION_TAGS, VOLATILE_SECTION_AUDIENCE } from './promptSections.js';

describe('OWNER_ONLY_SECTION_TAGS', () => {
  it('lists the memory archive and the voice anchor as the owner-only sections', () => {
    expect(OWNER_ONLY_SECTION_TAGS).toEqual(['memory_archive', 'voice_anchor']);
  });

  it('holds exactly the ids whose audience is not the viewer', () => {
    for (const [id, audience] of Object.entries(VOLATILE_SECTION_AUDIENCE)) {
      expect(OWNER_ONLY_SECTION_TAGS.some(tag => tag === id)).toBe(audience !== 'viewer');
    }
  });
});
