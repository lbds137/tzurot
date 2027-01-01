/**
 * Tag-Filtered Chime-In
 *
 * `/chime-in tag:<tag>` — every accessible character carrying the tag weighs in
 * on the recent conversation, capped by the admin-configurable multi-character
 * cap (`getMultiTagCap`). Over the cap, a uniform random sample of cap-many
 * responds and the reply says so.
 *
 * Each sampled character gets an INDEPENDENT turn through the shared engine
 * (`runCharacterTurn`) — the same path `/chime-in character:` takes, so gates,
 * persona resolution, config cascade, and push delivery are identical.
 *
 * ## Two accepted tradeoffs (design decisions, not defects)
 *
 * **Replies arrive in completion order, not pool order.** Delivery is
 * push-based: each turn submits its own job and the ResultsListener delivers
 * whichever finishes first. There is deliberately no ordering coordinator here.
 * `MultiTagCoordinator` — which DOES order the message-path fan-out — anchors on
 * a real user message id and keys its Redis state by that id; a slash invocation
 * has no such message, and its jobs push-deliver independently. Retrofitting it
 * would mean inventing a synthetic message-id key space purely to sequence
 * replies, which buys ordering at the cost of a second, subtly-different
 * coordinator state machine.
 *
 * **The tag vocabulary is bounded by the accessible-list page size** — see the
 * module header of `tagPool.ts`, which owns that tradeoff.
 *
 * Turns are submitted SEQUENTIALLY. Every turn resolves the SAME invoking user's
 * routing context (which provisions the user server-side), so firing N of them
 * concurrently would race identical provisioning for no benefit: submission
 * latency is invisible to the user under push delivery.
 *
 * ## Pre-sample gating
 *
 * Gates run before the pool is sampled, not only inside each turn. The
 * per-character denylist gate filters the pool (`eligiblePool`, via the same
 * `denylistVerdictFor` predicate the per-turn gate uses), so a denied character
 * is never counted, drawn, or named. The character-independent NSFW gate runs
 * once (`fanOutBlockedByNsfw`) before the notice, against the original
 * context, so a block reads exactly as a single-character turn's would and
 * no turn runs. The notice's count therefore overclaims only when a turn fails
 * after the pre-sample gates pass (a denylist change landing mid-fan-out, a
 * load or submit failure). Pinned by the "pre-sample gates" describe block in
 * `chimeInTag.test.ts`.
 */

import { escapeMarkdown, MessageFlags } from 'discord.js';
import { DISCORD_LIMITS } from '@tzurot/common-types/constants/discord';
import { isTypingChannel } from '@tzurot/common-types/types/discord-types';
import {
  normalizeTag,
  TAG_LIMITS,
  type PersonalitySummary,
} from '@tzurot/common-types/schemas/api/personality';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { contentPreview } from '@tzurot/common-types/utils/logContentPreview';
import type { DeferredCommandContext } from '../../utils/commandContext/types.js';
import { getCachedPersonalities } from '../../utils/autocomplete/autocompleteCache.js';
import { clientsFor, clientsForUser } from '../../utils/gatewayClients.js';
import { getMultiTagCap } from '../../utils/gatewayServiceCalls.js';
import { CATALOG } from '../../ux/catalog/catalog.js';
import { classifyGatewayFailure } from '../../ux/catalog/classify.js';
import { renderSpec } from '../../ux/render/render.js';
import { runCharacterTurn } from './characterTurn.js';
import { buildStrangerNotice, buildStrangerTagNotice } from './summonAs.js';
import { denylistVerdictFor, runSlashNsfwGate } from './slashChatGates.js';
import {
  filterByTag,
  filterByOwner,
  sampleUpTo,
  emptyTagPoolDetail,
  activeFilterClause,
  tagPoolDisplayName,
} from './tagPool.js';

const logger = createLogger('chime-in-tag');

/** Shown when the invoker supplied both `character` and `tag`, or neither. */
export const CHIME_IN_SELECTOR_USAGE_DETAIL =
  'Pick either a `character` or a `tag` — one or the other, not both and not neither.';

/** Shown when the invoker supplied `owner` without a usable selector. */
export const CHIME_IN_OWNER_USAGE_DETAIL =
  '`owner` narrows the `tag` pool — drop it when picking a specific `character`.';

/**
 * A view of the command context whose replies never touch the deferred message.
 *
 * The fan-out's notice (or its absence) has already claimed the deferred reply
 * before any turn runs, and every turn shares that one interaction. Left alone,
 * the FIRST gate block would `editReply` over the notice and the rest would
 * overwrite each other — so a blocked character would erase the record of who
 * else is answering. Redirecting to an ephemeral `followUp` gives each blocked
 * character its own private line while the notice survives; `deleteReply`
 * becomes a no-op for the same reason (the explicit-pick path deletes the
 * deferred reply, which here would delete the notice).
 *
 * Successful turns are unaffected: they deliver through the push path
 * (JobTracker → MessageHandler), which never touches the interaction.
 */
export function sharedReplyContext(context: DeferredCommandContext): DeferredCommandContext {
  return {
    ...context,
    editReply: async options => {
      // Forwarded field-by-field rather than spread: the edit-reply payload
      // allows `null` (meaning "clear this field") where the follow-up payload
      // does not, and it carries edit-only keys (`message`, `threadId`) that
      // have no meaning on a new message. Every caller on this path sends
      // `content`; embeds/components are carried for future ones.
      const payload = typeof options === 'string' ? { content: options } : options;
      return context.followUp({
        content: payload.content ?? undefined,
        embeds: payload.embeds ?? undefined,
        components: payload.components ?? undefined,
        flags: MessageFlags.Ephemeral,
      });
    },
    deleteReply: async () => {
      /* no-op: the deferred reply belongs to the fan-out notice, not to one turn */
    },
  };
}

/**
 * Build the over-cap sampling notice.
 *
 * Display names are author-controlled, so they are markdown-escaped. The tag
 * is the caller-normalized needle (`runTagChimeIn` normalizes on entry, pinned
 * by the "echoes the normalized form" test): a needle that MATCHED anything is
 * byte-equal to a stored tag, which `PersonalityTagSchema` constrains to
 * `[a-z0-9-]` — so the echo carries no markdown to escape, and no backtick that
 * could close the code span early. `emptyTagPoolDetail` renders the tag the same
 * way but must escape, because its needle matched nothing and so inherits none
 * of that guarantee.
 */
function buildSamplingNotice(
  tag: string,
  poolSize: number,
  sampled: PersonalitySummary[],
  reservedChars: number
): string {
  const head = `🎲 ${poolSize} characters carry \`${tag}\` — picked ${sampled.length} at random: `;
  const names = sampled.map(p => escapeMarkdown(tagPoolDisplayName(p)));
  return (
    head + joinNamesWithinBudget(names, DISCORD_LIMITS.MESSAGE_LENGTH - head.length - reservedChars)
  );
}

/**
 * The private notice for a fan-out the person chose a stranger for. One sampled
 * character gets the single-character text; several get the tag text.
 */
function strangerNoticeFor(sampled: PersonalitySummary[]): string {
  const only = sampled[0];
  if (sampled.length === 1 && only !== undefined) {
    return buildStrangerNotice(tagPoolDisplayName(only), false);
  }
  return buildStrangerTagNotice();
}

/**
 * Claim the deferred reply with the sampling notice, and with the stranger notice
 * appended on its own line when the person chose a stranger. Fail-soft: the notice
 * is context, not the answer, so a rejected edit is logged and the turns still run.
 */
async function postSamplingNotice(
  context: DeferredCommandContext,
  params: { tag: string; poolSize: number; sampled: PersonalitySummary[]; stranger: boolean }
): Promise<void> {
  const { tag, poolSize, sampled, stranger } = params;
  // The stranger notice is appended on its own line, so the names budget leaves
  // room for it and the whole content stays within the message limit.
  const notice = stranger ? strangerNoticeFor(sampled) : null;
  const reserved = notice === null ? 0 : notice.length + 1;
  const samplingNotice = buildSamplingNotice(tag, poolSize, sampled, reserved);
  try {
    await context.editReply({
      content: notice === null ? samplingNotice : `${samplingNotice}\n${notice}`,
    });
  } catch (error) {
    // Losing the notice must not abort N turns that have not run yet — they
    // deliver through the push path, which never touches this interaction.
    logger.warn(
      {
        err: error,
        tagPreview: contentPreview(tag, TAG_LIMITS.MAX_LENGTH),
        tagLength: tag.length,
        userId: context.user.id,
      },
      'Could not post the tag fan-out sampling notice'
    );
  }
}

/**
 * Whole pool responds: no sampling happened, so there is nothing to announce.
 * Drop the "thinking..." indicator the way an explicit-pick chime-in does rather
 * than leaving it stale beside the replies. A chosen stranger's notice takes the
 * reply's place instead. Fail-soft: the update is cosmetic, so a failure is logged
 * and the fan-out still runs.
 */
async function replaceDeferredReply(
  context: DeferredCommandContext,
  sampled: PersonalitySummary[],
  stranger: boolean
): Promise<void> {
  try {
    if (stranger) {
      await context.editReply({ content: strangerNoticeFor(sampled) });
    } else {
      await context.deleteReply();
    }
  } catch (error) {
    // A stale indicator ages out on its own, so its failure must not abort N turns
    // that haven't run yet.
    logger.debug(
      { err: error, userId: context.user.id },
      'Could not update the deferred reply before the tag fan-out'
    );
  }
}

/**
 * Join `names` into at most `budget` characters, replacing whatever doesn't fit
 * with an `…and N more` tail.
 *
 * Display names are author-authored and stored up to 255 characters each, and
 * markdown-escaping can roughly double that — so cap-many of them overrun
 * Discord's 2000-character message ceiling, which rejects the edit and (before
 * the caller's guard) aborted the fan-out before any character had spoken.
 *
 * Shrinks one name at a time and re-measures rather than budgeting up front,
 * because dropping a name lengthens the tail it is replaced by; the pool here
 * is cap-bounded (≤10), so the repeated join costs nothing.
 *
 * The `kept === 0` floor returns the bare tail with no further truncation. That
 * is safe on the strength of the CALLER's budget, not of anything this function
 * enforces: `buildSamplingNotice`'s head is bounded by the tag (≤32 — a needle
 * that matched is byte-equal to a stored tag) plus two counts, leaving far more
 * than the tail's dozen-odd characters. A caller passing a tight budget would
 * need its own floor.
 */
function joinNamesWithinBudget(names: string[], budget: number): string {
  let kept = names.length;
  let joined = names.join(', ');
  while (kept > 0 && joined.length > budget) {
    kept -= 1;
    const tail = `…and ${names.length - kept} more`;
    joined = kept > 0 ? `${names.slice(0, kept).join(', ')}, ${tail}` : tail;
  }
  return joined;
}

/**
 * `pool` with every character the invoking user is denied from removed.
 *
 * Runs BEFORE sampling, so a denied character is never counted, drawn, or
 * named in the fan-out notice — `denylistVerdictFor` already degrades open
 * (cache unregistered) and bypasses for the bot owner, so this filter is a
 * no-op in either case.
 */
function eligiblePool(pool: PersonalitySummary[], actorId: string): PersonalitySummary[] {
  return pool.filter(personality => denylistVerdictFor(actorId, personality.id) === null);
}

/**
 * Run the character-independent NSFW gate once, against the ORIGINAL
 * `context` — the fan-out has not claimed the deferred reply yet, so a block
 * here occupies it exactly the way a single-character turn would, and no
 * notice or turn ever runs. Returns `true` when blocked.
 *
 * Skips the gate (returns `false`) when the invocation has no channel this
 * bot can push-deliver into — the per-turn path inside `runCharacterTurn`
 * already reports an unsupported channel for each sampled character.
 */
async function fanOutBlockedByNsfw(context: DeferredCommandContext): Promise<boolean> {
  const { channel } = context;
  if (channel === null || !isTypingChannel(channel)) {
    return false;
  }
  const { userClient } = clientsForUser(context.user);
  return runSlashNsfwGate(context, channel, userClient);
}

/** Fetch the accessible pool, or a rendered error to surface to the user. */
async function loadAccessiblePool(
  context: DeferredCommandContext
): Promise<{ kind: 'ok'; pool: PersonalitySummary[] } | { kind: 'error'; message: string }> {
  const { userClient } = clientsFor(context.interaction);
  const result = await getCachedPersonalities(userClient);
  if (result.kind === 'error') {
    logger.warn(
      { err: result.error, userId: context.user.id },
      'Personalities lookup failed during tag chime-in'
    );
    return {
      kind: 'error',
      message: renderSpec(
        classifyGatewayFailure(result.error, 'characters', { operation: 'read' })
      ),
    };
  }
  return { kind: 'ok', pool: result.value };
}

/**
 * `/chime-in tag:` — fan the weigh-in out across the characters carrying `tag`.
 *
 * @param ownerDiscordId Discord user id of the `owner` filter (null when the
 *   user gave none); narrows the fan-out pool to that owner's characters.
 * @param incognitoOption The resolved `as` choice (null when unset); each turn
 *   applies the same default a single-character chime-in would.
 */
export async function runTagChimeIn(
  context: DeferredCommandContext,
  params: { tag: string; ownerDiscordId: string | null; incognitoOption: boolean | null }
): Promise<void> {
  // Normalize the free-typed option once, here: the filter and the empty-pool
  // detail each normalize defensively anyway (idempotent), but the sampling
  // notice interpolates the needle verbatim — without this, it would echo the
  // user's raw casing/whitespace instead of the tag that was actually matched.
  const tag = normalizeTag(params.tag);
  const { incognitoOption, ownerDiscordId } = params;
  // Only a stranger the person CHOSE gets the notice; a default stranger is silent.
  const stranger = incognitoOption === true;

  const loaded = await loadAccessiblePool(context);
  if (loaded.kind === 'error') {
    await context.editReply({ content: loaded.message });
    return;
  }

  // Filtering by denylist BEFORE sampling means a denied character is never
  // counted, drawn, or named — the empty-pool branch below can't distinguish
  // "nothing carries this tag" from "everything that did was denied", which
  // is the point: MUTE's contract is that the bot never acknowledges a denial.
  let pool = filterByTag(loaded.pool, tag);
  if (ownerDiscordId !== null) {
    pool = filterByOwner(pool, ownerDiscordId);
  }
  pool = eligiblePool(pool, context.user.id);
  if (pool.length === 0) {
    const ownerFilters = ownerDiscordId === null ? [] : ['`owner`'];
    await context.editReply({
      content: renderSpec(
        CATALOG.error.validation(emptyTagPoolDetail(tag, activeFilterClause(ownerFilters)))
      ),
    });
    return;
  }

  // Character-independent gate, run exactly once before any sampling notice
  // or turn — see the module header's "Pre-sample gating" section.
  if (await fanOutBlockedByNsfw(context)) {
    return;
  }

  const cap = await getMultiTagCap();
  const sampled = sampleUpTo(pool, cap);

  // Claim the deferred reply BEFORE any turn runs — from here on every turn
  // uses the shared-reply view, which can no longer reach this message.
  if (sampled.length < pool.length) {
    await postSamplingNotice(context, { tag, poolSize: pool.length, sampled, stranger });
  } else {
    await replaceDeferredReply(context, sampled, stranger);
  }

  logger.info(
    {
      tagPreview: contentPreview(tag, TAG_LIMITS.MAX_LENGTH),
      tagLength: tag.length,
      poolSize: pool.length,
      cap,
      sampledSize: sampled.length,
      userId: context.user.id,
    },
    'Tag chime-in fan-out starting'
  );

  const turnContext = sharedReplyContext(context);
  for (const personality of sampled) {
    await runCharacterTurn(turnContext, {
      characterArg: personality.slug,
      message: null, // no message → weigh-in mode
      filters: { excludePrivate: false, onlyMine: false },
      incognitoOption,
    });
  }
}
