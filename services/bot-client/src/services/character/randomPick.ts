/**
 * Character Turn — Random-Pick Helpers
 *
 * `/random` passes a null character slug, which makes `resolveCharacterSlug`
 * pick a random personality from the user's accessible pool (matching the
 * autocomplete scope: owned + public). `finalizeDeferredReply` then either
 * surfaces the pick to the channel or cleans up the deferred "thinking..."
 * reply for the explicit-pick path (`/chat`, `/chime-in`).
 */

import { randomInt } from 'node:crypto';
import { escapeMarkdown } from 'discord.js';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { createLogger } from '@tzurot/common-types/utils/logger';
import type { DeferredCommandContext } from '../../utils/commandContext/types.js';
import { getCachedPersonalities } from '../../utils/autocomplete/autocompleteCache.js';
import { clientsFor } from '../../utils/gatewayClients.js';
import { CATALOG } from '../../ux/catalog/catalog.js';
import { classifyGatewayFailure } from '../../ux/catalog/classify.js';
import { renderSpec } from '../../ux/render/render.js';
import { filterByTag, filterByOwner, emptyTagPoolDetail } from './tagPool.js';
import { buildStrangerNotice } from './summonAs.js';

const logger = createLogger('character-random-pick');

/**
 * Result of resolving the character slug for a chat request.
 * Either a slug to load, or an error message to surface to the user.
 */
export type ResolvedSlug =
  { kind: 'slug'; slug: string; randomPick: boolean } | { kind: 'error'; message: string };

export interface ResolveCharacterSlugOptions {
  /** When true and no slug was provided, exclude private personalities from the random pool. */
  excludePrivate?: boolean;
  /** When true and no slug was provided, restrict the random pool to user-owned personalities. */
  onlyMine?: boolean;
  /**
   * When set and no slug was provided, restrict the random pool to characters
   * carrying this discovery tag. Normalized at query time, so the user may type
   * `Sci Fi` for the stored `sci-fi`. null/undefined = no tag filter.
   */
  tag?: string | null;
  /**
   * Discord user id of the `owner` filter — restrict the random pool to
   * characters owned by this user. null/undefined = no owner filter.
   */
  owner?: string | null;
}

/**
 * Explain an empty random pool in terms of the filters that emptied it.
 *
 * Extracted from {@link resolveCharacterSlug} so the per-filter branching lives
 * in one place rather than pushing the resolver past the complexity cap.
 * The tag gets its own sentence because it's the filter a user is most likely
 * to have simply mistyped — naming it back is the whole diagnostic.
 */
function buildEmptyPoolDetail(filters: {
  excludePrivate: boolean;
  onlyMine: boolean;
  tag: string | null;
  owner: string | null;
}): string {
  const { excludePrivate, onlyMine, tag, owner } = filters;
  const activeFilters: string[] = [];
  if (onlyMine) {
    activeFilters.push('`only-mine`');
  }
  if (excludePrivate) {
    activeFilters.push('`exclude-private`');
  }
  if (owner !== null) {
    activeFilters.push('`owner`');
  }

  if (tag !== null) {
    const extraClause =
      activeFilters.length > 0 ? ` with ${activeFilters.join(' and ')} also active` : '';
    return emptyTagPoolDetail(tag, extraClause);
  }

  const filterNoun = activeFilters.length > 1 ? 'filters active' : 'filter on';
  const filtersClause =
    activeFilters.length > 0 ? ` (${activeFilters.join(', ')} ${filterNoun})` : '';
  const suggestion =
    activeFilters.length > 0
      ? 'Adjust the filters or use `/character create` to make one.'
      : 'Use `/character create` to make one, or check that public characters exist.';
  return `No characters available to chat with${filtersClause}. ${suggestion}`;
}

/**
 * Resolve the character slug. If the user provided one, return it as-is.
 * If they didn't, pick a random personality from their accessible pool.
 *
 * The pool is `getCachedPersonalities` — owned + public per the autocomplete
 * scope. Four independent filters compose as AND conjunctions:
 *  - `excludePrivate: true` drops private personalities (`isPublic === false`)
 *  - `onlyMine: true` drops personalities the user doesn't own (`isOwned === false`)
 *  - `owner: '123...'` drops personalities owned by someone else
 *  - `tag: 'sci-fi'` drops personalities not carrying that discovery tag
 * Combined, the pool becomes the user's owned-AND-public tagged characters.
 */
export async function resolveCharacterSlug(
  providedSlug: string | null,
  context: DeferredCommandContext,
  options: ResolveCharacterSlugOptions = {}
): Promise<ResolvedSlug> {
  if (providedSlug !== null) {
    return { kind: 'slug', slug: providedSlug, randomPick: false };
  }

  const { userClient } = clientsFor(context.interaction);
  const result = await getCachedPersonalities(userClient);
  if (result.kind === 'error') {
    // Log so a systematic gateway failure leaves a server-side trace; the
    // user-facing message alone gives no signal in Railway logs.
    logger.warn(
      { err: result.error, userId: context.user.id },
      'Personalities lookup failed during random-pick resolve'
    );
    return {
      kind: 'error',
      message: renderSpec(
        classifyGatewayFailure(result.error, 'characters', { operation: 'read' })
      ),
    };
  }

  const excludePrivate = options.excludePrivate === true;
  const onlyMine = options.onlyMine === true;
  const tag = options.tag ?? null;
  const owner = options.owner ?? null;

  let candidates = result.value;
  if (onlyMine) {
    candidates = candidates.filter(p => p.isOwned);
  }
  if (excludePrivate) {
    candidates = candidates.filter(p => p.isPublic);
  }
  if (owner !== null) {
    candidates = filterByOwner(candidates, owner);
  }
  if (tag !== null) {
    candidates = filterByTag(candidates, tag);
  }

  if (candidates.length === 0) {
    return {
      kind: 'error',
      message: renderSpec(
        CATALOG.error.validation(buildEmptyPoolDetail({ excludePrivate, onlyMine, tag, owner }))
      ),
    };
  }
  // The pick is pure UX (which accessible persona responds), not a security
  // decision. randomInt(max) returns a secure integer in [0, max) — used over
  // Math.random so the insecure-randomness analyzer flag stays quiet without a
  // per-relocation suppression; the length>0 guard above keeps max valid.
  const picked = candidates[randomInt(candidates.length)];
  return { kind: 'slug', slug: picked.slug, randomPick: true };
}

/**
 * Replace the deferred "thinking..." indicator with the appropriate signal
 * for the current pick mode.
 *
 * - Random pick: edit the deferred reply to surface who got chosen. The
 *   notice stays in the channel so participants can see the pick was random
 *   rather than directed.
 * - Explicit pick: delete the deferred reply. The brief invisible moment is
 *   preferable to a stale "thinking..." beside the user's message.
 */
export async function finalizeDeferredReply(
  context: DeferredCommandContext,
  personality: LoadedPersonality,
  isRandomPick: boolean,
  strangerNotice = false,
  hasMessage = false
): Promise<void> {
  const notice = strangerNotice
    ? buildStrangerNotice(personality.displayName ?? personality.name, hasMessage)
    : null;
  if (isRandomPick) {
    // Escaped for the same reason the tag fan-out's notice escapes its names:
    // display names are author-authored, and this notice is bold-wrapped, so an
    // unescaped `**` in a name reformats the whole sentence.
    const pickedDisplayName = escapeMarkdown(personality.displayName ?? personality.name);
    const picked = `🎲 Picked **${pickedDisplayName}** at random!`;
    await context.editReply({ content: notice === null ? picked : `${picked}\n${notice}` });
    return;
  }
  if (notice !== null) {
    await context.editReply({ content: notice });
    return;
  }
  await context.deleteReply();
}
