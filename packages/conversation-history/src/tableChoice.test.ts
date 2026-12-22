import { describe, it, expect } from 'vitest';
import { forgetUnlessLocked, mergeChoices, nothing } from './tableChoice.js';

describe('tableChoice', () => {
  it('starts from an empty choice, with what is held laid over it', () => {
    expect(nothing()).toEqual({ ids: [], groupIds: [], pinned: false, ambiguous: false });
    expect(nothing({ ambiguous: true })).toEqual({
      ids: [],
      groupIds: [],
      pinned: false,
      ambiguous: true,
    });
  });

  it('forgets the unlocked rows and says when one was pinned', () => {
    const rows = [
      { id: 'a', isLocked: false },
      { id: 'b', isLocked: true },
    ];

    expect(forgetUnlessLocked(rows)).toEqual({ ...nothing(), ids: ['a'], pinned: true });
    expect(forgetUnlessLocked([rows[0]])).toEqual({ ...nothing(), ids: ['a'] });
  });

  it('merges ids and groups without repeats', () => {
    const merged = mergeChoices(
      nothing({ ids: ['a', 'b'], groupIds: ['g1'] }),
      nothing({ ids: ['b', 'c'], groupIds: ['g1', 'g2'] })
    );

    expect(merged).toEqual({ ...nothing(), ids: ['a', 'b', 'c'], groupIds: ['g1', 'g2'] });
  });

  it('holds back for any choice that does, whichever side', () => {
    const held = nothing({ pinned: true, ambiguous: true });

    for (const merged of [mergeChoices(nothing(), held), mergeChoices(held, nothing())]) {
      expect(merged).toEqual(held);
    }
    expect(mergeChoices()).toEqual(nothing());
  });
});
