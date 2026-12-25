/**
 * Checks whether a held coalescing survivor was deleted during the hold.
 *
 * A message whose live fetch fails with Discord Unknown Message (10008) is
 * checked against PluralKit before being dropped: PluralKit deletes the
 * original after reposting it through a webhook, and a reposted message still
 * gets its answer. Any other fetch failure, a young `not-found` within
 * `PROXY_REPOST.LOOKUP_GRACE_MS` (60 s), or an unavailable lookup keeps the
 * survivor so transient outages and indexing lag do not drop replies.
 *
 * Third-party data flow: for every deleted held message (whether or not its
 * author uses PluralKit), the Discord message id alone is sent to PluralKit's
 * public message lookup API (`lookupPluralKitMessage` — ids only, never
 * message content).
 *
 * Latency: every released survivor incurs one forced Discord message fetch
 * (`force: true`), and a 10008 adds up to `PROXY_REPOST.LOOKUP_TIMEOUT_MS`
 * (2 s) waiting for the PluralKit lookup verdict.
 */

import { DiscordAPIError, RESTJSONErrorCodes, type Message } from 'discord.js';
import { PROXY_REPOST } from '@tzurot/common-types/constants/timing';
import { lookupPluralKitMessage } from '@tzurot/common-types/services/pluralKitMessageLookup';
import { createLogger } from '@tzurot/common-types/utils/logger';
import type {
  BeginSurvivorCycleOpts,
  CoalescingHoldEntry,
  CoalescingReleaseReason,
  LostSkippedPayload,
  PendingSurvivorRelease,
  SurvivorSubmitOpts,
} from './coalescingHoldability.js';
import type { StartFanOutInput } from './multiTagCoordinatorHelpers.js';

const logger = createLogger('heldMessageCheck');

const UNKNOWN_MESSAGE_CODE: number = RESTJSONErrorCodes.UnknownMessage;

function isUnknownMessageError(error: unknown): boolean {
  if (error instanceof DiscordAPIError) {
    return Number(error.code) === UNKNOWN_MESSAGE_CODE;
  }
  return (
    error instanceof Error &&
    'code' in error &&
    (error as { code: unknown }).code === UNKNOWN_MESSAGE_CODE
  );
}

/**
 * Snapshot of the hold-registry state captured before the async held-message
 * check so `onAlive` can confirm the cycle is still live before submitting.
 */
export interface ReleasedSurvivorCycleState {
  epochAtRelease: number;
  currentEpoch: number;
  expectedCycleId: number;
  currentEntry: Pick<CoalescingHoldEntry, 'cycleId' | 'drainingRelease'> | undefined;
}

/**
 * Return true only when `clear()` has not run since release, the live entry
 * still matches the released survivor's `cycleId`, and the cycle has not
 * already entered pending-save drain.
 */
export function isReleasedSurvivorCycleCurrent(state: ReleasedSurvivorCycleState): boolean {
  return (
    state.currentEpoch === state.epochAtRelease &&
    state.currentEntry?.cycleId === state.expectedCycleId &&
    !state.currentEntry.drainingRelease
  );
}

/**
 * Return true only when Discord confirms the held message is gone (Unknown
 * Message, 10008) and PluralKit either reports `not-found` once the message is
 * at least `PROXY_REPOST.LOOKUP_GRACE_MS` old, or reports `found` for a
 * different original (the deleted message was itself a PluralKit copy).
 * Channels without a `messages` manager, non-10008 errors, reposted originals
 * (`found` with `originalId === message.id`), young `not-found` lookups, and
 * unavailable lookups all return false so the message is answered.
 */
export async function isHeldMessageGone(message: Message): Promise<boolean> {
  const channel: Message['channel'] | undefined = message.channel;
  if (
    channel === undefined ||
    channel === null ||
    !('messages' in channel) ||
    channel.messages === undefined ||
    channel.messages === null
  ) {
    return false;
  }

  const checkStartedAt = Date.now();
  try {
    await channel.messages.fetch({ message: message.id, force: true });
    return false;
  } catch (err) {
    if (!isUnknownMessageError(err)) {
      logger.debug({ messageId: message.id, err }, 'Held message check failed; keeping survivor');
      return false;
    }
  }

  const lookup = await lookupPluralKitMessage(message.id);
  const elapsedMs = Date.now() - checkStartedAt;
  if (lookup.kind === 'not-found') {
    const ageMs = Date.now() - message.createdTimestamp;
    if (ageMs < PROXY_REPOST.LOOKUP_GRACE_MS) {
      logger.debug(
        { messageId: message.id, ageMs, elapsedMs },
        'PluralKit returned not-found within lookup grace window; keeping survivor'
      );
      return false;
    }
    logger.debug(
      { messageId: message.id, elapsedMs },
      'Held survivor confirmed deleted after PluralKit not-found'
    );
    return true;
  }
  if (lookup.kind === 'found') {
    if (lookup.originalId === message.id) {
      logger.info(
        { messageId: message.id, copyId: lookup.copyId, elapsedMs },
        'Held survivor was reposted by PluralKit; keeping survivor'
      );
      return false;
    }
    logger.debug(
      { messageId: message.id, originalId: lookup.originalId, elapsedMs },
      'Deleted held survivor was a PluralKit copy, not the original; dropping'
    );
    return true;
  }
  logger.debug(
    { messageId: message.id, rateLimited: lookup.rateLimited, elapsedMs },
    'PluralKit lookup unavailable for deleted held message; keeping survivor'
  );
  return false;
}

/**
 * Run step 1 for a released survivor: drop it and release the cycle when the
 * message was deleted during the hold, otherwise submit with the carried opts.
 */
export async function handleReleasedSurvivor<T>(
  input: StartFanOutInput,
  personalityId: string,
  releaseContext: PendingSurvivorRelease,
  callbacks: {
    onGone: (
      channelId: string,
      personalityId: string,
      cycleId: number,
      reason: CoalescingReleaseReason,
      lost?: LostSkippedPayload
    ) => Promise<void>;
    onAlive: (opts: SurvivorSubmitOpts) => Promise<T | { kind: 'held' }>;
  }
): Promise<T | { kind: 'held' }> {
  if (await isHeldMessageGone(input.message)) {
    const channelId = input.channel.id;
    logger.info(
      {
        channelId,
        personalityId,
        messageId: input.message.id,
        skippedCount: releaseContext.skippedMessages.length,
      },
      'Dropping held survivor: message was deleted during hold'
    );
    await callbacks.onGone(channelId, personalityId, releaseContext.cycleId, 'message-gone', {
      skippedCount: releaseContext.skippedMessages.length,
      skippedContexts: releaseContext.skippedContexts,
    });
    return { kind: 'held' };
  }

  return callbacks.onAlive({
    skipUserMessageSave: true,
    skippedMessages: releaseContext.skippedMessages,
    skippedContexts: releaseContext.skippedContexts,
    turnMode: releaseContext.turnMode,
  });
}

/**
 * Write the survivor handoff into `pendingReleases`, log the release, and fire
 * the detached survivor fan-out with error logging and stale-handoff cleanup.
 */
export function handoffReleasedSurvivor(
  opts: BeginSurvivorCycleOpts & {
    key: string;
    cycleId: number;
    pendingReleases: Map<string, PendingSurvivorRelease>;
    onReleaseFanOut: (input: StartFanOutInput) => Promise<void>;
  }
): void {
  const {
    channelId,
    personalityId,
    survivor,
    skipped,
    skippedContexts,
    previousJobId,
    reason,
    holdStartedAt,
    key,
    cycleId,
    pendingReleases,
    onReleaseFanOut,
  } = opts;
  const handoff: PendingSurvivorRelease = {
    cycleId,
    survivorMessageId: survivor.input.message.id,
    skippedMessages: skipped,
    skippedContexts,
    turnMode: survivor.turnMode,
  };
  pendingReleases.set(key, handoff);

  logger.info(
    {
      channelId,
      personalityId,
      previousJobId,
      survivorMessageId: survivor.input.message.id,
      skippedCount: skipped.length,
      skippedMessageIds: skipped.map(s => s.messageId),
      reason,
      holdDurationMs: Date.now() - holdStartedAt,
    },
    'Releasing coalesced survivor trigger'
  );

  // Detached on purpose: the survivor's full submission (gates, config
  // resolve, context build, gateway POST, putEntry) must not hold the
  // channel's ordering loop while it runs. The state transition above is
  // complete before this call, so the release still happens strictly after
  // delivery — only the survivor's submission is asynchronous now.
  void onReleaseFanOut({
    ...survivor.input,
    slots: [survivor.resolved],
    truncated: false,
  })
    .catch((err: unknown) => {
      logger.error(
        { err, channelId, personalityId },
        'Detached survivor fan-out threw unexpectedly'
      );
    })
    .finally(() => {
      // If the survivor never consumed the handoff (a refused fan-out, e.g.
      // shuttingDown, or the release call throwing), clear it — a stale
      // handoff must not leak onto a later, unrelated trigger for this pair.
      if (pendingReleases.get(key) === handoff) {
        pendingReleases.delete(key);
      }
    });
}
