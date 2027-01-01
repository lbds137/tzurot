/**
 * Tests for character/randomPick.ts
 *
 * Covers the resolver and the deferred-reply finalizer separately —
 * the integrated random-pick flow is exercised in chat.test.ts.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { PersonalitySummary } from '@tzurot/common-types/schemas/api/personality';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import type { DeferredCommandContext } from '../../utils/commandContext/types.js';

const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => mockLogger,
  };
});

const mockGetCachedPersonalities = vi.fn();
vi.mock('../../utils/autocomplete/autocompleteCache.js', () => ({
  getCachedPersonalities: (...args: unknown[]) => mockGetCachedPersonalities(...args),
}));

// Mock clientsFor — the cache mock above doesn't care about the userClient
// identity, so a structurally-empty stub suffices.
vi.mock('../../utils/gatewayClients.js', () => ({
  clientsFor: vi.fn(() => ({ userClient: {} })),
}));

// Partial-mock node:crypto so the random pick index is controllable while every
// other crypto function (used transitively) keeps its real implementation.
vi.mock('node:crypto', async importActual => ({
  ...(await importActual<typeof import('node:crypto')>()),
  randomInt: vi.fn(),
}));

import { randomInt } from 'node:crypto';
import { resolveCharacterSlug, finalizeDeferredReply } from './randomPick.js';

// randomInt is overloaded (sync → number, async-callback → void); pin the sync
// form so mockReturnValue takes a number rather than the callback overload's void.
const mockedRandomInt = vi.mocked(randomInt as (max: number) => number);

const makeSummary = (
  slug: string,
  opts: {
    displayName?: string | null;
    isPublic?: boolean;
    isOwned?: boolean;
    tags?: string[];
    ownerDiscordId?: string | null;
  } = {}
) =>
  ({
    id: `id-${slug}`,
    slug,
    name: slug,
    displayName: opts.displayName ?? null,
    isOwned: opts.isOwned ?? true,
    isPublic: opts.isPublic ?? false,
    ownerId: 'user-123',
    ownerDiscordId: opts.ownerDiscordId !== undefined ? opts.ownerDiscordId : 'user-123',
    tags: opts.tags ?? [],
    permissions: { canEdit: true, canDelete: true },
    // Typed so a shape change to PersonalitySummary breaks this fixture at
    // compile time instead of silently producing a payload the code can't use.
  }) satisfies PersonalitySummary;

const makeContext = (): DeferredCommandContext =>
  ({
    user: { id: 'user-123', displayName: 'TestUser' },
    editReply: vi.fn().mockResolvedValue(undefined),
    deleteReply: vi.fn().mockResolvedValue(undefined),
  }) as unknown as DeferredCommandContext;

// File-scope hooks: cover both describe blocks. randomInt is reset to a stable
// default (index 0) each test so an untargeted pick is deterministic; the two
// indexing tests override it. `restoreAllMocks` keeps any spies from leaking.
beforeEach(() => {
  vi.clearAllMocks();
  mockedRandomInt.mockReturnValue(0);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('resolveCharacterSlug', () => {
  it('returns the provided slug unchanged when one is supplied', async () => {
    const result = await resolveCharacterSlug('explicit-slug', makeContext());

    expect(result).toEqual({ kind: 'slug', slug: 'explicit-slug', randomPick: false });
    expect(mockGetCachedPersonalities).not.toHaveBeenCalled();
  });

  it('returns an error and logs the underlying cause when the personalities lookup fails', async () => {
    const cause = new Error('boom');
    mockGetCachedPersonalities.mockResolvedValue({ kind: 'error', error: cause });

    const result = await resolveCharacterSlug(null, makeContext());

    expect(result).toEqual({
      kind: 'error',
      message: expect.stringContaining('Failed to load the characters'),
    });
    // Pin the diagnostic log so a future refactor can't silently drop it
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: cause, userId: 'user-123' }),
      expect.stringContaining('Personalities lookup failed')
    );
  });

  it('returns an error when the user has no accessible personalities', async () => {
    mockGetCachedPersonalities.mockResolvedValue({ kind: 'ok', value: [] });

    const result = await resolveCharacterSlug(null, makeContext());

    expect(result).toEqual({
      kind: 'error',
      message: expect.stringContaining('No characters available'),
    });
  });

  it('picks a slug from the pool with randomPick=true on the result', async () => {
    mockGetCachedPersonalities.mockResolvedValue({
      kind: 'ok',
      value: [makeSummary('only-one')],
    });

    const result = await resolveCharacterSlug(null, makeContext());

    expect(result).toEqual({ kind: 'slug', slug: 'only-one', randomPick: true });
  });

  it('uses randomInt output to index into the pool', async () => {
    const pool = ['a', 'b', 'c', 'd'].map(s => makeSummary(s));
    mockGetCachedPersonalities.mockResolvedValue({ kind: 'ok', value: pool });
    mockedRandomInt.mockReturnValue(3); // index 3 → slug 'd'

    const result = await resolveCharacterSlug(null, makeContext());

    expect(result).toEqual({ kind: 'slug', slug: 'd', randomPick: true });
    expect(mockedRandomInt).toHaveBeenCalledWith(4); // pool length, half-open upper bound
  });

  it('with excludePrivate=true, filters out non-public personalities before picking', async () => {
    mockGetCachedPersonalities.mockResolvedValue({
      kind: 'ok',
      value: [
        makeSummary('mine-private', { isPublic: false }),
        makeSummary('public-one', { isPublic: true }),
        makeSummary('public-two', { isPublic: true }),
      ],
    });
    mockedRandomInt.mockReturnValue(1); // index 1 of 2 candidates → 'public-two'

    const result = await resolveCharacterSlug(null, makeContext(), { excludePrivate: true });

    expect(result).toEqual({ kind: 'slug', slug: 'public-two', randomPick: true });
  });

  it('with excludePrivate=true and only-private pool, the error names the active filter', async () => {
    mockGetCachedPersonalities.mockResolvedValue({
      kind: 'ok',
      value: [
        makeSummary('mine-1', { isPublic: false }),
        makeSummary('mine-2', { isPublic: false }),
      ],
    });

    const result = await resolveCharacterSlug(null, makeContext(), { excludePrivate: true });

    expect(result.kind).toBe('error');
    if (result.kind === 'error') {
      expect(result.message).toContain('No characters available');
      // Names the specific filter so the user knows what to toggle off
      expect(result.message).toContain('exclude-private');
    }
  });

  it('with excludePrivate=false (default), private personalities stay in the pool', async () => {
    mockGetCachedPersonalities.mockResolvedValue({
      kind: 'ok',
      value: [makeSummary('only-private', { isPublic: false })],
    });

    const result = await resolveCharacterSlug(null, makeContext());

    expect(result).toEqual({ kind: 'slug', slug: 'only-private', randomPick: true });
  });

  // --- only-mine filter (independent of excludePrivate, AND-composable) ---

  it('with onlyMine=true, filters the pool to user-owned personalities', async () => {
    mockGetCachedPersonalities.mockResolvedValue({
      kind: 'ok',
      value: [
        makeSummary('not-mine-public', { isPublic: true, isOwned: false }),
        makeSummary('mine-private', { isPublic: false, isOwned: true }),
        makeSummary('not-mine-other', { isPublic: true, isOwned: false }),
      ],
    });
    mockedRandomInt.mockReturnValue(0); // pick index 0 of survivors

    const result = await resolveCharacterSlug(null, makeContext(), { onlyMine: true });

    expect(result).toEqual({ kind: 'slug', slug: 'mine-private', randomPick: true });
  });

  it('with onlyMine=true AND excludePrivate=true, filters to user-owned AND public (intersection)', async () => {
    mockGetCachedPersonalities.mockResolvedValue({
      kind: 'ok',
      value: [
        makeSummary('not-mine-public', { isPublic: true, isOwned: false }),
        makeSummary('mine-private', { isPublic: false, isOwned: true }),
        makeSummary('mine-public-1', { isPublic: true, isOwned: true }),
        makeSummary('mine-public-2', { isPublic: true, isOwned: true }),
      ],
    });
    mockedRandomInt.mockReturnValue(0); // pick index 0 of survivors

    const result = await resolveCharacterSlug(null, makeContext(), {
      onlyMine: true,
      excludePrivate: true,
    });

    expect(result).toEqual({ kind: 'slug', slug: 'mine-public-1', randomPick: true });
  });

  it('with onlyMine=true and no owned personalities in the pool, the error names the active filter', async () => {
    mockGetCachedPersonalities.mockResolvedValue({
      kind: 'ok',
      value: [
        makeSummary('not-mine-1', { isPublic: true, isOwned: false }),
        makeSummary('not-mine-2', { isPublic: true, isOwned: false }),
      ],
    });

    const result = await resolveCharacterSlug(null, makeContext(), { onlyMine: true });

    expect(result.kind).toBe('error');
    if (result.kind === 'error') {
      expect(result.message).toContain('No characters available');
      expect(result.message).toContain('only-mine');
    }
  });

  it('with both filters on and empty intersection, the error lists both filter names', async () => {
    mockGetCachedPersonalities.mockResolvedValue({
      kind: 'ok',
      value: [
        // User owns one private; doesn't own any public — the intersection is empty
        makeSummary('mine-private', { isPublic: false, isOwned: true }),
        makeSummary('not-mine-public', { isPublic: true, isOwned: false }),
      ],
    });

    const result = await resolveCharacterSlug(null, makeContext(), {
      onlyMine: true,
      excludePrivate: true,
    });

    expect(result.kind).toBe('error');
    if (result.kind === 'error') {
      expect(result.message).toContain('only-mine');
      expect(result.message).toContain('exclude-private');
    }
  });

  it('uses plural "filters active" wording when both filters are on and pool is empty', async () => {
    // Pins the plural-branch of the `filterNoun` ternary — the singular
    // "filter on" path is exercised by the two single-filter tests above.
    mockGetCachedPersonalities.mockResolvedValue({ kind: 'ok', value: [] });

    const result = await resolveCharacterSlug(null, makeContext(), {
      onlyMine: true,
      excludePrivate: true,
    });

    expect(result.kind).toBe('error');
    if (result.kind === 'error') {
      expect(result.message).toContain('filters active');
      expect(result.message).not.toContain('filter on');
    }
  });

  it('uses singular "filter on" wording when only one filter is active', async () => {
    // Companion to the plural-branch test above — pins the singular path
    // so a future refactor can't collapse both into one form silently.
    mockGetCachedPersonalities.mockResolvedValue({ kind: 'ok', value: [] });

    const result = await resolveCharacterSlug(null, makeContext(), {
      onlyMine: true,
    });

    expect(result.kind).toBe('error');
    if (result.kind === 'error') {
      expect(result.message).toContain('filter on');
      expect(result.message).not.toContain('filters active');
    }
  });

  // --- tag filter (independent of the two boolean filters, AND-composable) ---

  it('with a tag, restricts the pool to characters carrying it', async () => {
    mockGetCachedPersonalities.mockResolvedValue({
      kind: 'ok',
      value: [
        makeSummary('untagged'),
        makeSummary('fantasy-one', { tags: ['fantasy', 'noir'] }),
        makeSummary('scifi-one', { tags: ['sci-fi'] }),
        makeSummary('fantasy-two', { tags: ['fantasy'] }),
      ],
    });
    mockedRandomInt.mockReturnValue(1); // index 1 of the 2 survivors

    const result = await resolveCharacterSlug(null, makeContext(), { tag: 'fantasy' });

    expect(result).toEqual({ kind: 'slug', slug: 'fantasy-two', randomPick: true });
    expect(mockedRandomInt).toHaveBeenCalledWith(2); // survivors, not the full pool
  });

  it('normalizes the typed tag before matching, so "Sci Fi" finds "sci-fi"', async () => {
    mockGetCachedPersonalities.mockResolvedValue({
      kind: 'ok',
      value: [makeSummary('scifi-one', { tags: ['sci-fi'] })],
    });

    const result = await resolveCharacterSlug(null, makeContext(), { tag: 'Sci Fi' });

    expect(result).toEqual({ kind: 'slug', slug: 'scifi-one', randomPick: true });
  });

  it('composes the tag with only-mine as an AND', async () => {
    mockGetCachedPersonalities.mockResolvedValue({
      kind: 'ok',
      value: [
        makeSummary('theirs-fantasy', { isOwned: false, tags: ['fantasy'] }),
        makeSummary('mine-untagged', { isOwned: true }),
        makeSummary('mine-fantasy', { isOwned: true, tags: ['fantasy'] }),
      ],
    });

    const result = await resolveCharacterSlug(null, makeContext(), {
      onlyMine: true,
      tag: 'fantasy',
    });

    expect(result).toEqual({ kind: 'slug', slug: 'mine-fantasy', randomPick: true });
  });

  it('names the tag when nothing carries it', async () => {
    mockGetCachedPersonalities.mockResolvedValue({
      kind: 'ok',
      value: [makeSummary('untagged'), makeSummary('scifi-one', { tags: ['sci-fi'] })],
    });

    const result = await resolveCharacterSlug(null, makeContext(), { tag: 'Fantasy' });

    expect(result.kind).toBe('error');
    if (result.kind === 'error') {
      // Echoes the NORMALIZED needle — that is what was actually searched for
      expect(result.message).toContain('fantasy');
      expect(result.message).toContain('No characters carry the tag');
      // The tag arm replaces the generic wording rather than stacking on it
      expect(result.message).not.toContain('No characters available');
    }
  });

  it('mentions the other active filters alongside the tag when the pool is empty', async () => {
    mockGetCachedPersonalities.mockResolvedValue({
      kind: 'ok',
      value: [makeSummary('theirs-fantasy', { isOwned: false, tags: ['fantasy'] })],
    });

    const result = await resolveCharacterSlug(null, makeContext(), {
      onlyMine: true,
      tag: 'fantasy',
    });

    expect(result.kind).toBe('error');
    if (result.kind === 'error') {
      expect(result.message).toContain('only-mine');
      expect(result.message).toContain('fantasy');
    }
  });

  it('leaves the pool untouched when no tag is given', async () => {
    mockGetCachedPersonalities.mockResolvedValue({
      kind: 'ok',
      value: [makeSummary('untagged')],
    });

    const result = await resolveCharacterSlug(null, makeContext(), { tag: null });

    expect(result).toEqual({ kind: 'slug', slug: 'untagged', randomPick: true });
  });

  // --- owner filter (independent of the boolean filters, AND-composable) ---

  it('with owner AND tag, restricts the pool to that owner AND carrying the tag (intersection)', async () => {
    // Two owners × two tags: only the intersection cell survives.
    mockGetCachedPersonalities.mockResolvedValue({
      kind: 'ok',
      value: [
        makeSummary('mine-fantasy', { ownerDiscordId: 'user-123', tags: ['fantasy'] }),
        makeSummary('mine-scifi', { ownerDiscordId: 'user-123', tags: ['sci-fi'] }),
        makeSummary('theirs-fantasy', { ownerDiscordId: 'user-999', tags: ['fantasy'] }),
        makeSummary('theirs-scifi', { ownerDiscordId: 'user-999', tags: ['sci-fi'] }),
      ],
    });

    const result = await resolveCharacterSlug(null, makeContext(), {
      owner: 'user-123',
      tag: 'fantasy',
    });

    // randomInt defaults to 0 — the picked slug must be a member of the
    // intersection, and the fixture's only intersection member is this one.
    expect(result).toEqual({ kind: 'slug', slug: 'mine-fantasy', randomPick: true });
    expect(mockedRandomInt).toHaveBeenCalledWith(1); // 1 survivor, not the 4-row pool
  });

  it('with owner alone, restricts the pool to characters owned by that user', async () => {
    mockGetCachedPersonalities.mockResolvedValue({
      kind: 'ok',
      value: [
        makeSummary('mine', { ownerDiscordId: 'user-123' }),
        makeSummary('theirs-1', { ownerDiscordId: 'user-999' }),
        makeSummary('theirs-2', { ownerDiscordId: 'user-999' }),
      ],
    });

    const result = await resolveCharacterSlug(null, makeContext(), { owner: 'user-999' });

    expect(result).toEqual({ kind: 'slug', slug: 'theirs-1', randomPick: true });
    expect(mockedRandomInt).toHaveBeenCalledWith(2); // survivors, not the full pool
  });

  it('composes owner with only-mine as an AND', async () => {
    mockGetCachedPersonalities.mockResolvedValue({
      kind: 'ok',
      value: [
        // Flagged owned for the invoker, but the stored owner id differs —
        // only-mine passes it, the owner filter must still drop it.
        makeSummary('mine-flag-their-id', { isOwned: true, ownerDiscordId: 'user-999' }),
        // The mirror case: NOT flagged owned, but the stored owner id matches
        // the owner filter — the owner filter keeps it, only-mine must still
        // drop it. Without a row like this the AND could pass with either
        // filter silently missing.
        makeSummary('unflagged-my-id', { isOwned: false, ownerDiscordId: 'user-123' }),
        makeSummary('mine-my-id', { isOwned: true, ownerDiscordId: 'user-123' }),
      ],
    });

    const result = await resolveCharacterSlug(null, makeContext(), {
      onlyMine: true,
      owner: 'user-123',
    });

    // randomInt defaults to 0, so a leaked `unflagged-my-id` survivor would be
    // the pick; 1 survivor means only-mine actually filtered.
    expect(result).toEqual({ kind: 'slug', slug: 'mine-my-id', randomPick: true });
    expect(mockedRandomInt).toHaveBeenCalledWith(1);
  });

  it('names the owner filter when the intersection is empty', async () => {
    mockGetCachedPersonalities.mockResolvedValue({
      kind: 'ok',
      value: [makeSummary('theirs-fantasy', { ownerDiscordId: 'user-999', tags: ['fantasy'] })],
    });

    const result = await resolveCharacterSlug(null, makeContext(), {
      owner: 'user-123',
      tag: 'fantasy',
    });

    expect(result.kind).toBe('error');
    if (result.kind === 'error') {
      expect(result.message).toContain('`owner`');
    }
  });

  it('does not name the owner filter when no owner was given', async () => {
    mockGetCachedPersonalities.mockResolvedValue({
      kind: 'ok',
      value: [makeSummary('theirs-fantasy', { ownerDiscordId: 'user-999', tags: ['fantasy'] })],
    });

    const result = await resolveCharacterSlug(null, makeContext(), { tag: 'fantasy' });

    expect(result).toEqual({ kind: 'slug', slug: 'theirs-fantasy', randomPick: true });
  });
});

describe('finalizeDeferredReply', () => {
  const personality = {
    name: 'fallback-name',
    displayName: 'Fancy Name',
  } as unknown as LoadedPersonality;

  it('deletes the deferred reply for explicit picks', async () => {
    const ctx = makeContext();

    await finalizeDeferredReply(ctx, personality, false);

    expect(ctx.deleteReply).toHaveBeenCalled();
    expect(ctx.editReply).not.toHaveBeenCalled();
  });

  it('edits the deferred reply with the dice notice for random picks', async () => {
    const ctx = makeContext();

    await finalizeDeferredReply(ctx, personality, true);

    expect(ctx.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('🎲'),
    });
    expect(ctx.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('Fancy Name'),
    });
    expect(ctx.deleteReply).not.toHaveBeenCalled();
  });

  it('escapes markdown in the author-controlled display name', async () => {
    const ctx = makeContext();
    const loudName = {
      name: 'fallback-name',
      displayName: '**Loud**',
    } as unknown as LoadedPersonality;

    await finalizeDeferredReply(ctx, loudName, true);

    // The notice bold-wraps the name, so an unescaped `**` reformats the
    // sentence around it.
    expect(ctx.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('\\*\\*Loud\\*\\*'),
    });
  });

  it('falls back to personality.name when displayName is null', async () => {
    const ctx = makeContext();
    const noDisplayName = {
      name: 'fallback-name',
      displayName: null,
    } as unknown as LoadedPersonality;

    await finalizeDeferredReply(ctx, noDisplayName, true);

    expect(ctx.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining('fallback-name'),
    });
  });

  it('adds the stranger notice under the random pick line, without a message line', async () => {
    const ctx = makeContext();

    await finalizeDeferredReply(ctx, personality, true, true, false);

    expect(ctx.editReply).toHaveBeenCalledTimes(1);
    expect(ctx.editReply).toHaveBeenCalledWith({
      content:
        "🎲 Picked **Fancy Name** at random!\n🫥 **Fancy Name was summoned as a stranger.** It isn't given your persona or its memories of you, and it won't remember this.",
    });
    expect(ctx.deleteReply).not.toHaveBeenCalled();
  });

  it('adds the stranger notice and the message line under the random pick line when there is a message', async () => {
    const ctx = makeContext();

    await finalizeDeferredReply(ctx, personality, true, true, true);

    expect(ctx.editReply).toHaveBeenCalledTimes(1);
    expect(ctx.editReply).toHaveBeenCalledWith({
      content:
        "🎲 Picked **Fancy Name** at random!\n🫥 **Fancy Name was summoned as a stranger.** It isn't given your persona or its memories of you, and it won't remember this.\nYour message is posted here under your persona's name (or your Discord name if you have none), so people in the channel can see it. The character doesn't know who you are for this reply. Later on, it can still read that message in this channel, with the name on it.",
    });
    expect(ctx.deleteReply).not.toHaveBeenCalled();
  });

  it('edits the explicit pick reply to the stranger notice alone, without a message line', async () => {
    const ctx = makeContext();

    await finalizeDeferredReply(ctx, personality, false, true, false);

    expect(ctx.editReply).toHaveBeenCalledTimes(1);
    expect(ctx.editReply).toHaveBeenCalledWith({
      content:
        "🫥 **Fancy Name was summoned as a stranger.** It isn't given your persona or its memories of you, and it won't remember this.",
    });
    expect(ctx.deleteReply).not.toHaveBeenCalled();
  });

  it('deletes the explicit pick reply when there is a message but no stranger choice', async () => {
    const ctx = makeContext();

    await finalizeDeferredReply(ctx, personality, false, false, true);

    expect(ctx.deleteReply).toHaveBeenCalled();
    expect(ctx.editReply).not.toHaveBeenCalled();
  });
});
