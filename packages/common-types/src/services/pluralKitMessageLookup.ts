/**
 * Ask PluralKit which deleted message a webhook post is the copy of.
 *
 * PluralKit deletes a person's message and posts it again through a webhook.
 * Its public API maps the two ids. Only the message id is sent, only the two ids
 * are read from the answer, and nothing of the answer's body is logged (pinned
 * in pluralKitMessageLookup.test.ts).
 */

import { z } from 'zod';
import { DISCORD_SNOWFLAKE } from '../constants/discord.js';
import { PROXY_REPOST } from '../constants/timing.js';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('pluralKitMessageLookup');

const MESSAGES_URL = 'https://api.pluralkit.me/v2/messages';
const USER_AGENT = 'Tzurot (https://tzurot.org)';

const SnowflakeSchema = z.string().regex(DISCORD_SNOWFLAKE.PATTERN);

/** The two ids; Zod drops the sender, member and system the answer also holds. */
const MessagePairSchema = z.object({ id: SnowflakeSchema, original: SnowflakeSchema });

export type ProxyMessageLookupResult =
  /** PluralKit knows the message: the copy on Discord, and the original it replaced. */
  | { kind: 'found'; copyId: string; originalId: string }
  /** PluralKit does not know the id. For a very new copy this may still change. */
  | { kind: 'not-found' }
  /** No answer either way. `rateLimited`: stop asking for now. */
  | { kind: 'unavailable'; rateLimited: boolean };

export type ProxyMessageLookup = (messageId: string) => Promise<ProxyMessageLookupResult>;

const UNAVAILABLE: ProxyMessageLookupResult = { kind: 'unavailable', rateLimited: false };

/** Why a lookup gave no answer. A fixed word, because error texts can quote the body. */
type FailureKind = 'timeout' | 'network' | 'invalid-json' | 'invalid-shape';

function unavailable(failure: FailureKind): ProxyMessageLookupResult {
  logger.warn({ failure }, 'PluralKit message lookup gave no usable answer');
  return UNAVAILABLE;
}

function failureOf(error: unknown, otherwise: FailureKind): FailureKind {
  return error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : otherwise;
}

/**
 * Look a message up by the COPY's id or by the ORIGINAL's: PluralKit takes
 * either. In one measured case the original's id stopped working within half an
 * hour while the copy's still answered, so prefer the copy's for an older one.
 *
 * Every failure is returned as `unavailable`; the promise does not reject
 * (pinned by the test file's failure cases).
 */
export const lookupPluralKitMessage: ProxyMessageLookup = async messageId => {
  let response: Response;
  try {
    response = await fetch(`${MESSAGES_URL}/${encodeURIComponent(messageId)}`, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(PROXY_REPOST.LOOKUP_TIMEOUT_MS),
    });
  } catch (error) {
    return unavailable(failureOf(error, 'network'));
  }

  if (response.status === 404) {
    return { kind: 'not-found' };
  }
  if (response.status !== 200) {
    logger.warn({ status: response.status }, 'PluralKit message lookup was refused');
    return response.status === 429 ? { kind: 'unavailable', rateLimited: true } : UNAVAILABLE;
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    return unavailable(failureOf(error, 'invalid-json'));
  }
  const parsed = MessagePairSchema.safeParse(body);
  if (!parsed.success) {
    return unavailable('invalid-shape');
  }
  return { kind: 'found', copyId: parsed.data.id, originalId: parsed.data.original };
};
