import { describe, it, expect } from 'vitest';
import { groupEpisodesByPersona } from './episodeGrouping.js';

const UNSPLITTABLE =
  '{user}: first\n\n[Referenced content: inner block]\n{assistant}: second\n\n[Referenced content: outer block]';

const row = (id: string, content: string, personaId: string | null, day: number) => ({
  id,
  content,
  personaId,
  isFiction: false,
  createdAt: new Date(Date.UTC(2026, 0, day)),
});

describe('groupEpisodesByPersona', () => {
  it('groups episodes by persona and tracks the newest source time per group', () => {
    const { groups, omittedCount } = groupEpisodesByPersona(
      [row('1', 'one', 'a', 1), row('2', 'two', 'b', 3), row('3', 'three', 'a', 2)],
      false
    );

    expect(omittedCount).toBe(0);
    expect(groups.get('a')).toMatchObject({
      ids: ['1', '3'],
      texts: ['one', 'three'],
      oldestSourceAt: new Date(Date.UTC(2026, 0, 1)),
      newestSourceAt: new Date(Date.UTC(2026, 0, 2)),
    });
    expect(groups.get('b')).toMatchObject({
      ids: ['2'],
      texts: ['two'],
      oldestSourceAt: new Date(Date.UTC(2026, 0, 3)),
    });
  });

  it('normal mode keeps an unreadable episode id without its text and counts it', () => {
    const { groups, omittedCount } = groupEpisodesByPersona(
      [row('1', UNSPLITTABLE, 'a', 1), row('2', 'ok', 'a', 2)],
      false
    );

    expect(omittedCount).toBe(1);
    expect(groups.get('a')).toMatchObject({ ids: ['1', '2'], texts: ['ok'] });
  });

  it('does not let an omitted episode shift oldestSourceAt or newestSourceAt (omitted-first or omitted-last)', () => {
    const omittedFirst = groupEpisodesByPersona(
      [row('1', UNSPLITTABLE, 'a', 10), row('2', 'ok', 'a', 2), row('3', 'older', 'a', 1)],
      false
    );
    expect(omittedFirst.groups.get('a')).toMatchObject({
      ids: ['1', '2', '3'],
      texts: ['ok', 'older'],
      oldestSourceAt: new Date(Date.UTC(2026, 0, 1)),
      newestSourceAt: new Date(Date.UTC(2026, 0, 2)),
    });

    const omittedLast = groupEpisodesByPersona(
      [row('1', 'ok', 'a', 2), row('2', UNSPLITTABLE, 'a', 10)],
      false
    );
    expect(omittedLast.groups.get('a')).toMatchObject({
      ids: ['1', '2'],
      texts: ['ok'],
      oldestSourceAt: new Date(Date.UTC(2026, 0, 2)),
      newestSourceAt: new Date(Date.UTC(2026, 0, 2)),
    });

    const omittedEarliest = groupEpisodesByPersona(
      [row('1', UNSPLITTABLE, 'a', 1), row('2', 'ok', 'a', 5), row('3', 'mid', 'a', 3)],
      false
    );
    expect(omittedEarliest.groups.get('a')).toMatchObject({
      oldestSourceAt: new Date(Date.UTC(2026, 0, 3)),
      newestSourceAt: new Date(Date.UTC(2026, 0, 5)),
    });
  });

  it('forced mode leaves an unreadable episode out entirely, and creates no group for it', () => {
    const { groups, omittedCount } = groupEpisodesByPersona(
      [row('1', UNSPLITTABLE, 'a', 1), row('2', 'ok', 'a', 2), row('3', UNSPLITTABLE, 'b', 3)],
      true
    );

    expect(omittedCount).toBe(2);
    expect(groups.get('a')).toMatchObject({ ids: ['2'], texts: ['ok'] });
    expect(groups.has('b')).toBe(false);
  });

  it('skips episodes without a persona and does not count them as omitted', () => {
    const { groups, omittedCount } = groupEpisodesByPersona(
      [row('1', UNSPLITTABLE, null, 1)],
      false
    );

    expect(groups.size).toBe(0);
    expect(omittedCount).toBe(0);
  });
});
