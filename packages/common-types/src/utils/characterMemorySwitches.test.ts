import { describe, it, expect } from 'vitest';
import {
  partitionRecapSwitches,
  resolveCondensedMemories,
  resolveRecentDaysRecap,
} from './characterMemorySwitches.js';

const CHARACTER = { id: '4f9b0f66-1111-4000-8000-000000000001', slug: 'lyra' };
const OTHER_ID = '4f9b0f66-1111-4000-8000-000000000002';

describe('resolveCondensedMemories', () => {
  it.each([
    { choice: 'on', listed: false, enabled: true, source: 'explicit' },
    { choice: 'on', listed: true, enabled: true, source: 'explicit' },
    { choice: 'off', listed: true, enabled: false, source: 'explicit' },
    { choice: 'off', listed: false, enabled: false, source: 'explicit' },
    { choice: undefined, listed: true, enabled: true, source: 'automatic' },
    { choice: undefined, listed: false, enabled: false, source: 'automatic' },
  ] as const)(
    'choice $choice, listed $listed -> enabled $enabled ($source)',
    ({ choice, listed, enabled, source }) => {
      expect(
        resolveCondensedMemories(CHARACTER, {
          characterMemorySwitches: { [CHARACTER.id]: { condensed: choice } },
          archiveSplitRenderPersonalities: listed ? ['other', 'lyra'] : ['other'],
        })
      ).toEqual({ enabled, source });
    }
  );

  it('follows the list when the character is absent from the map', () => {
    expect(
      resolveCondensedMemories(CHARACTER, {
        characterMemorySwitches: { [OTHER_ID]: { condensed: 'off' } },
        archiveSplitRenderPersonalities: ['lyra'],
      })
    ).toEqual({ enabled: true, source: 'automatic' });
  });

  it('ignores the recap switch', () => {
    expect(
      resolveCondensedMemories(CHARACTER, {
        characterMemorySwitches: { [CHARACTER.id]: { recap: 'off' } },
        archiveSplitRenderPersonalities: ['lyra'],
      })
    ).toEqual({ enabled: true, source: 'automatic' });
  });
});

describe('resolveRecentDaysRecap', () => {
  it.each([
    { choice: 'on', everyone: false, listed: false, enabled: true, source: 'explicit' },
    { choice: 'on', everyone: false, listed: true, enabled: true, source: 'explicit' },
    { choice: 'on', everyone: true, listed: false, enabled: true, source: 'explicit' },
    { choice: 'on', everyone: true, listed: true, enabled: true, source: 'explicit' },
    { choice: 'off', everyone: false, listed: false, enabled: false, source: 'explicit' },
    { choice: 'off', everyone: false, listed: true, enabled: false, source: 'explicit' },
    { choice: 'off', everyone: true, listed: false, enabled: false, source: 'explicit' },
    { choice: 'off', everyone: true, listed: true, enabled: false, source: 'explicit' },
    { choice: undefined, everyone: false, listed: false, enabled: false, source: 'default' },
    { choice: undefined, everyone: false, listed: true, enabled: true, source: 'legacy-list' },
    { choice: undefined, everyone: true, listed: false, enabled: true, source: 'everyone' },
    { choice: undefined, everyone: true, listed: true, enabled: true, source: 'everyone' },
  ] as const)(
    'choice $choice, everyone $everyone, listed $listed -> enabled $enabled ($source)',
    ({ choice, everyone, listed, enabled, source }) => {
      expect(
        resolveRecentDaysRecap(CHARACTER, {
          characterMemorySwitches: { [CHARACTER.id]: { recap: choice } },
          recentDaysDigestForEveryone: everyone,
          recentDaysDigestPersonalities: listed ? ['other', 'lyra'] : ['other'],
        })
      ).toEqual({ enabled, source });
    }
  );

  it('ignores the condensed switch', () => {
    expect(
      resolveRecentDaysRecap(CHARACTER, {
        characterMemorySwitches: { [CHARACTER.id]: { condensed: 'on' } },
        recentDaysDigestForEveryone: false,
        recentDaysDigestPersonalities: [],
      })
    ).toEqual({ enabled: false, source: 'default' });
  });
});

describe('partitionRecapSwitches', () => {
  it('splits explicit recap choices and leaves out everyone else', () => {
    expect(
      partitionRecapSwitches({
        [CHARACTER.id]: { recap: 'on' },
        [OTHER_ID]: { recap: 'off', condensed: 'on' },
        '4f9b0f66-1111-4000-8000-000000000003': { condensed: 'off' },
      })
    ).toEqual({ onIds: [CHARACTER.id], offIds: [OTHER_ID] });
  });

  it('returns two empty sets for an empty map', () => {
    expect(partitionRecapSwitches({})).toEqual({ onIds: [], offIds: [] });
  });
});
