/**
 * Swept-reply incognito inference and retention age helpers.
 *
 * When a character reply's `conversation_history` row has been deleted by the
 * retention sweep, message actions infer incognito from the live Discord
 * message's trailing footer (scanning forward through contiguous continuation
 * chunks of a multi-part reply when the clicked chunk carries no footer):
 *   1. No-trace tag in footer → incognito (`true`).
 *   2. Post-cutoff model or mode footer line without a no-trace tag → not
 *      incognito (`false`).
 *   3. No footer, notice-only footer, or message strictly older than the
 *      anonymous-tag cutoff → incognito (`true`, fails toward privacy).
 */

import { BOT_FOOTER_PATTERNS, MAX_REPLY_CHUNKS } from '@tzurot/common-types/constants/discord';
import { CLEANUP_DEFAULTS } from '@tzurot/common-types/constants/timing';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { snowflakeToMs } from '@tzurot/common-types/utils/snowflakeTime';
import { parseCharacterDisplayName, type BotCharacterMessageLike } from './botCharacterMessage.js';
import { extractTrailingFooter } from './editResponse/footer.js';

const logger = createLogger('sweptReplyIncognito');

/**
 * Unix-ms boundary before which anonymous weigh-in replies omitted the
 * incognito footer tag; a tag-free footer strictly older than this cutoff
 * cannot be treated as evidence of a non-incognito turn.
 */
export const ANONYMOUS_FOOTER_TAG_CUTOFF_MS = Date.UTC(2026, 4, 9);

/** Maximum allowed gap between consecutive chunks of one multi-part reply. */
export const MAX_CONTINUATION_GAP_MS = 15_000;

const MS_PER_DAY = 86_400_000;
const DIGITS_ONLY = /^\d+$/;

const MODEL_OR_MODE_LINE_MATCHERS: readonly RegExp[] = [
  BOT_FOOTER_PATTERNS.MODEL,
  BOT_FOOTER_PATTERNS.MODE,
  BOT_FOOTER_PATTERNS.FRESH_MODE,
  BOT_FOOTER_PATTERNS.LEGACY_FOCUS_MODE,
  BOT_FOOTER_PATTERNS.GUEST_MODE,
  BOT_FOOTER_PATTERNS.AUTO_RESPONSE,
].map(pattern => new RegExp(`^(?:${pattern.source})$`, pattern.flags.replace('g', '')));

/** Minimal message shape required for timestamp, sender, and footer inspection. */
export interface TimestampedCharacterMessage extends BotCharacterMessageLike {
  id: string;
  createdTimestamp?: number;
}

type FetchedMessageBatch =
  { values(): Iterable<TimestampedCharacterMessage> } | TimestampedCharacterMessage[];

interface MessageFetchableStore {
  fetch: (options: { after: string; limit: number }) => Promise<FetchedMessageBatch>;
}

/** Structural subset of a Discord channel that can fetch messages after an id. */
export interface MessageFetchableChannel {
  messages?: {
    fetch?: (options: { after: string; limit: number }) => Promise<FetchedMessageBatch>;
  };
}

/**
 * Extract the creation timestamp (Unix ms) from `createdTimestamp` or a
 * numeric Discord snowflake id, or `null` if neither is available.
 */
export function getMessageTimestampMs(
  message: Pick<TimestampedCharacterMessage, 'id' | 'createdTimestamp'>
): number | null {
  if (typeof message.createdTimestamp === 'number' && Number.isFinite(message.createdTimestamp)) {
    return message.createdTimestamp;
  }
  if (DIGITS_ONLY.test(message.id)) {
    return snowflakeToMs(BigInt(message.id));
  }
  return null;
}

/**
 * Whether `message` is at least `CLEANUP_DEFAULTS.DAYS_TO_KEEP_HISTORY` days
 * old (the retention sweep threshold). Returns `false` if its timestamp cannot
 * be determined.
 */
export function isOlderThanHistoryRetention(
  message: Pick<TimestampedCharacterMessage, 'id' | 'createdTimestamp'>,
  nowMs = Date.now()
): boolean {
  const ts = getMessageTimestampMs(message);
  return ts !== null && nowMs - ts >= CLEANUP_DEFAULTS.DAYS_TO_KEEP_HISTORY * MS_PER_DAY;
}

/** Whether a trailing footer block contains a model or mode line (not notice-only). */
export function hasModelOrModeFooter(trailingFooter: string): boolean {
  return trailingFooter.split('\n').some(rawLine => {
    const line = rawLine.trimEnd();
    return line.length > 0 && MODEL_OR_MODE_LINE_MATCHERS.some(matcher => matcher.test(line));
  });
}

/**
 * Apply the 3-case swept-reply incognito rule to a single message's content
 * and timestamp.
 */
export function inferSweptReplyIncognitoFromContent(
  content: string,
  messageTimestampMs: number | null,
  isNoTraceFooter: (content: string) => boolean
): boolean {
  if (isNoTraceFooter(content)) {
    return true;
  }
  if (messageTimestampMs === null || messageTimestampMs < ANONYMOUS_FOOTER_TAG_CUTOFF_MS) {
    return true;
  }
  const trailingFooter = extractTrailingFooter(content);
  if (trailingFooter.length > 0 && hasModelOrModeFooter(trailingFooter)) {
    return false;
  }
  return true;
}

function getMessageStore(channel: unknown): MessageFetchableStore | null {
  if (typeof channel !== 'object' || channel === null || !('messages' in channel)) {
    return null;
  }
  const messages = (channel as MessageFetchableChannel).messages;
  if (typeof messages !== 'object' || messages === null || typeof messages.fetch !== 'function') {
    return null;
  }
  return messages as MessageFetchableStore;
}

function compareMessageOrder(
  a: TimestampedCharacterMessage,
  b: TimestampedCharacterMessage
): number {
  if (DIGITS_ONLY.test(a.id) && DIGITS_ONLY.test(b.id)) {
    const diff = BigInt(a.id) - BigInt(b.id);
    if (diff < 0n) {
      return -1;
    }
    return diff > 0n ? 1 : 0;
  }
  return (getMessageTimestampMs(a) ?? 0) - (getMessageTimestampMs(b) ?? 0);
}

/**
 * Match a candidate message as a continuation chunk of `target`.
 *
 * Privacy invariant: post-cutoff incognito turns always render a no-trace mode
 * tag even when `footerStyle` is `'off'` (pinned in `sweptReplyIncognito.test.ts`),
 * so a footerless clicked chunk cannot itself be a single-chunk incognito turn.
 * That guarantees scanning forward within the 15 s window cannot weaken privacy
 * by reading a subsequent non-incognito turn's footer. In DMs, continuation also
 * stops at the next `**Name:**` prefix so the scan never crosses into a new turn.
 */
function isContinuationCandidate(
  candidate: TimestampedCharacterMessage,
  target: TimestampedCharacterMessage,
  isDM: boolean
): boolean {
  if (isDM) {
    return (
      (candidate.webhookId ?? null) === null &&
      candidate.author?.id === target.author?.id &&
      parseCharacterDisplayName(candidate, true, null) === null
    );
  }
  return (
    candidate.webhookId === target.webhookId &&
    candidate.author?.username === target.author?.username &&
    (candidate.applicationId ?? null) === (target.applicationId ?? null)
  );
}

/**
 * Resolve incognito state for a swept reply, scanning forward through
 * contiguous continuation chunks in the channel when the clicked chunk has no
 * trailing footer. Fails toward privacy (`true`) on missing channel access or
 * fetch errors.
 */
export async function resolveSweptReplyIncognito(
  targetMessage: TimestampedCharacterMessage,
  channel: unknown,
  isDM: boolean,
  isNoTraceFooter: (content: string) => boolean
): Promise<boolean> {
  if (isNoTraceFooter(targetMessage.content)) {
    return true;
  }

  const targetTs = getMessageTimestampMs(targetMessage);
  if (targetTs === null || targetTs < ANONYMOUS_FOOTER_TAG_CUTOFF_MS) {
    return true;
  }

  if (extractTrailingFooter(targetMessage.content).length > 0) {
    return inferSweptReplyIncognitoFromContent(targetMessage.content, targetTs, isNoTraceFooter);
  }

  const messageStore = getMessageStore(channel);
  if (messageStore === null) {
    return true;
  }

  try {
    const fetched = await messageStore.fetch({
      after: targetMessage.id,
      limit: MAX_REPLY_CHUNKS - 1,
    });
    const candidates = Array.isArray(fetched) ? [...fetched] : Array.from(fetched.values());
    candidates.sort(compareMessageOrder);

    let prevTs = targetTs;
    for (const candidate of candidates) {
      const candTs = getMessageTimestampMs(candidate);
      if (
        !isContinuationCandidate(candidate, targetMessage, isDM) ||
        candTs === null ||
        candTs < prevTs ||
        candTs - prevTs > MAX_CONTINUATION_GAP_MS
      ) {
        break;
      }

      if (isNoTraceFooter(candidate.content)) {
        return true;
      }
      if (extractTrailingFooter(candidate.content).length > 0) {
        return inferSweptReplyIncognitoFromContent(candidate.content, targetTs, isNoTraceFooter);
      }

      prevTs = candTs;
    }

    return true;
  } catch (err) {
    logger.debug(
      { err, messageId: targetMessage.id },
      'Failed to fetch continuation chunks for swept reply; treating as incognito'
    );
    return true;
  }
}
