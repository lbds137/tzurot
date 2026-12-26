/**
 * Link-poster access — the shared rule for WHO may carry a resolvable link.
 *
 * A Discord message link may be expanded into the prompt only when BOTH the
 * talking user and an eligible poster of a message carrying the link can
 * access the target channel. The rule lives here (beside `channelAccess.ts`,
 * whose verifier both callers use) so the history-link resolver and the
 * reference crawler cannot drift apart on eligibility.
 *
 * Eligibility: a message's poster is its author, unless the message is
 * webhook-authored (characters, proxies — the "author" is not the person whose
 * words these are) or bot-authored. Webhook and bot carriers have NO eligible
 * poster, so a link found only in such messages is never resolved on the
 * strength of their "access" — fail closed.
 */

/** The part of a Discord message the poster rule reads. */
export interface LinkPosterCarrier {
  webhookId: string | null;
  author: {
    id: string;
    bot: boolean;
  };
}

/**
 * The eligible poster of a message carrying a link, or null when the message
 * has none (webhook- or bot-authored carrier).
 */
export function eligibleLinkPosterId(carrier: LinkPosterCarrier): string | null {
  if (carrier.webhookId !== null && carrier.webhookId !== undefined) {
    return null;
  }
  if (carrier.author.bot === true) {
    return null;
  }
  return carrier.author.id;
}

/**
 * The first poster id that can access the channel, or null when none can (an
 * empty poster list included — fail closed). `verify` is the caller's channel
 * access check, so each caller keeps its own memoization and cost profile;
 * asking stops at the first success.
 */
export async function firstPosterWithAccess(
  posterIds: readonly string[],
  verify: (userId: string) => Promise<boolean>
): Promise<string | null> {
  for (const posterId of posterIds) {
    if (await verify(posterId)) {
      return posterId;
    }
  }
  return null;
}
