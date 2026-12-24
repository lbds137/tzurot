/**
 * Context write path.
 *
 * The gateway-write helpers for bot-client's Discord-event conversation writes
 * (user/assistant persist, edit/delete sync). The gateway endpoints ARE the
 * write path — bot-client performs no local Prisma conversation writes for the
 * Discord-event surface.
 */

import { SYNC_LIMITS } from '@tzurot/common-types/constants/timing';
import {
  type ForwardedOrigin,
  type IncognitoKind,
  type MessageMetadata,
  type TurnMode,
} from '@tzurot/common-types/types/schemas/message';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { getServiceClient } from './gatewayClients.js';
import { withGatewayRetry } from './gatewayRetry.js';

const logger = createLogger('gatewayWriteHelpers');

/**
 * Retry budget for the assistant persist. Matches the shared after-spend
 * report policy in `gatewayRetry.ts` (`REPORT_MAX_ATTEMPTS` /
 * `REPORT_RETRY_BASE_DELAY_MS`): the message is already on Discord when this
 * runs, so the write is worth a short bounded retry, not a long one.
 */
const ASSISTANT_PERSIST_MAX_ATTEMPTS = 3;
const ASSISTANT_PERSIST_RETRY_BASE_DELAY_MS = 500;

interface AssistantMessageWriteParams {
  channelId: string;
  guildId: string | null;
  personalityId: string;
  personaId: string;
  content: string;
  chunkMessageIds: string[];
  userMessageTime: Date;
  /** Reasoning trace from the job result; absent when the model produced none. */
  thinkingContent?: string;
  /** Whether the turn ran in incognito mode; persisted into messageMetadata.incognito. */
  incognito?: boolean;
  /** How the incognito turn was anonymous; persisted into messageMetadata.incognitoKind. */
  incognitoKind?: IncognitoKind;
  /** Discord message ID(s) of the triggering user row(s) to tag on incognito turns. */
  triggerMessageIds?: string[];
  /** The turn's privacy mode, stored on the assistant row's metadata. */
  turnMode?: TurnMode;
}

interface ObservedSyncSnapshotMessage {
  id: string;
  content: string;
  createdAt: Date;
  /** A webhook post not known to be ours (see `ObservedSyncMessage.foreignWebhook`). */
  foreignWebhook?: { applicationId?: string };
}

interface UserMessageWriteParams {
  channelId: string;
  guildId: string | null;
  personalityId: string;
  personaId: string;
  /** Final content: user text + attachment placeholders, assembled bot-side. */
  content: string;
  discordMessageId: string;
  messageMetadata?: MessageMetadata;
  /** Discord message timestamp — becomes the row's createdAt. */
  messageTime: Date;
}

function buildUserMessagePayload(params: UserMessageWriteParams): {
  channelId: string;
  guildId: string | null;
  personalityId: string;
  personaId: string;
  content: string;
  discordMessageId: string;
  messageMetadata?: MessageMetadata;
  messageTime: string;
} {
  return {
    channelId: params.channelId,
    guildId: params.guildId,
    personalityId: params.personalityId,
    personaId: params.personaId,
    content: params.content,
    discordMessageId: params.discordMessageId,
    ...(params.messageMetadata !== undefined && { messageMetadata: params.messageMetadata }),
    messageTime: params.messageTime.toISOString(),
  };
}

/**
 * Persist the trigger user message via the gateway endpoint — the authoritative
 * write, called synchronously BEFORE job submission so the next message's
 * history query always sees this row. Throws on failure.
 */
/** Inputs for the post-persist forwarded-origin back-fill. */
export interface ForwardedOriginWriteParams {
  channelId: string;
  personalityId: string;
  personaId: string;
  /** The SAME timestamp the persist used — the row id derives from it. */
  messageTime: Date;
  forwardedFrom: ForwardedOrigin;
}

export async function persistUserMessageViaGateway(params: UserMessageWriteParams): Promise<void> {
  const result = await getServiceClient().persistUserMessage(buildUserMessagePayload(params));
  if (!result.ok) {
    throw new Error(`User-message persist failed via gateway: ${result.status} ${result.error}`);
  }
  if (result.data.created === false && result.data.matched === false) {
    // Idempotent replay with divergent content — durable row wins; warn only.
    logger.warn(
      { ...result.data, channelId: params.channelId },
      'User-message gateway persist hit an existing row with different content'
    );
    return;
  }
  logger.debug(
    { id: result.data.id, created: result.data.created, channelId: params.channelId },
    'User message persisted via gateway'
  );
}

/**
 * Back-fill a forwarded message's recovered origin onto its persisted row.
 *
 * Deliberately does NOT throw, unlike its persist sibling above. This runs
 * fire-and-forget after the row is already written, so there is no caller left
 * to handle a rejection — an unhandled one would just be noise on a path whose
 * worst outcome is a quote rendering the way it did before attribution
 * existed. That loss is PERMANENT, not just raced: there is no retry here and
 * no heal-on-read for forwardedFrom, so a transient gateway failure (or a
 * restart between the persist and this call) leaves that row unattributed
 * forever — an accepted cost of keeping the send path unblocked.
 */
export async function patchForwardedOriginViaGateway(
  params: ForwardedOriginWriteParams
): Promise<void> {
  try {
    const result = await getServiceClient().patchForwardedOrigin({
      channelId: params.channelId,
      personalityId: params.personalityId,
      personaId: params.personaId,
      messageTime: params.messageTime.toISOString(),
      forwardedFrom: params.forwardedFrom,
    });

    if (!result.ok) {
      logger.warn(
        { status: result.status, error: result.error, channelId: params.channelId },
        'Forwarded-origin back-fill failed via gateway'
      );
      return;
    }
    logger.debug(
      { updated: result.data.updated, channelId: params.channelId },
      'Forwarded-origin back-fill applied'
    );
  } catch (error) {
    logger.warn({ err: error, channelId: params.channelId }, 'Forwarded-origin back-fill threw');
  }
}

function buildAssistantMessagePayload(params: AssistantMessageWriteParams): {
  channelId: string;
  guildId: string | null;
  personalityId: string;
  personaId: string;
  content: string;
  chunkMessageIds: string[];
  userMessageTime: string;
  thinkingContent?: string;
  incognito?: boolean;
  incognitoKind?: IncognitoKind;
  triggerMessageIds?: string[];
  turnMode?: TurnMode;
} {
  return {
    channelId: params.channelId,
    guildId: params.guildId,
    personalityId: params.personalityId,
    personaId: params.personaId,
    content: params.content,
    chunkMessageIds: params.chunkMessageIds,
    userMessageTime: params.userMessageTime.toISOString(),
    // Conditional spread to match `buildUserMessagePayload` above: omit the key
    // rather than sending an explicit undefined. Equivalent over the wire since
    // JSON.stringify drops undefined, but one convention per file.
    ...(params.thinkingContent !== undefined && { thinkingContent: params.thinkingContent }),
    ...(params.incognito !== undefined && { incognito: params.incognito }),
    ...(params.incognitoKind !== undefined && { incognitoKind: params.incognitoKind }),
    ...(params.triggerMessageIds !== undefined &&
      params.triggerMessageIds.length > 0 && { triggerMessageIds: params.triggerMessageIds }),
    ...(params.turnMode !== undefined && { turnMode: params.turnMode }),
  };
}

/**
 * Map an observed snapshot to the wire shape, capped at the schema's
 * MAX_DISCORD_ID_LOOKUP bound. A truncated snapshot makes the gateway's
 * delete pass see fewer messages than were actually observed — false-positive
 * deletions/divergence — so the cap warns loudly if it ever fires. A truncated
 * snapshot also drops `observedBefore`: with an explicit anchor the gateway
 * would judge the cut messages (they sit inside the anchor's window) as deleted,
 * whereas without it the gateway bounds the window by the sent set's own
 * newest/oldest snowflakes, which stays inside what was actually sent whichever
 * end the slice cut, provided the collection is in snowflake order so the
 * slice keeps a contiguous snowflake run. That ordering is not enforced here;
 * the truncation path is unreachable today because MAX_EXTENDED_CONTEXT (100)
 * is below MAX_DISCORD_ID_LOOKUP (500).
 */
function buildSyncSnapshotPayload(
  channelId: string,
  personalityId: string,
  observedMessages: ObservedSyncSnapshotMessage[],
  observedBefore?: string
): {
  channelId: string;
  personalityId: string;
  observedMessages: {
    discordMessageId: string;
    content: string;
    createdAt: string;
    foreignWebhook?: { applicationId?: string };
  }[];
  observedBefore?: string;
} {
  const dropped = observedMessages.length - SYNC_LIMITS.MAX_DISCORD_ID_LOOKUP;
  if (dropped > 0) {
    logger.warn(
      {
        channelId,
        dropped,
        sent: SYNC_LIMITS.MAX_DISCORD_ID_LOOKUP,
        anchorDropped: observedBefore !== undefined,
      },
      'Conversation-sync snapshot truncated to wire cap; delete detection unreliable for this pass'
    );
  }
  return {
    channelId,
    personalityId,
    observedMessages: observedMessages.slice(0, SYNC_LIMITS.MAX_DISCORD_ID_LOOKUP).map(m => ({
      discordMessageId: m.id,
      content: m.content,
      createdAt: m.createdAt.toISOString(),
      ...(m.foreignWebhook !== undefined && { foreignWebhook: m.foreignWebhook }),
    })),
    ...(observedBefore !== undefined && dropped <= 0 ? { observedBefore } : {}),
  };
}

/**
 * Persist an assistant message via the gateway endpoint — the authoritative
 * write. Throws on failure; callers own the catch.
 *
 * Retries transient gateway failures with the DEFAULT predicate
 * (`isRetryableGatewayFailure`: network, timeout, 5xx) rather than the
 * narrower connection-only one used for job submission. The gateway route is
 * replay-safe by construction — the row id is a deterministic UUID over
 * (channel, personality, persona, timestamp) and the handler compares instead
 * of writing when the row exists (see api-gateway's
 * `conversationPersistShared.ts` header) — so a delivered-but-unacknowledged
 * attempt re-lands on the same row instead of duplicating the turn. Retry
 * behaviour is pinned by "retries a 5xx …" / "does not retry a 4xx …" in
 * `gatewayWriteHelpers.test.ts`.
 */
export async function persistAssistantMessageViaGateway(
  params: AssistantMessageWriteParams
): Promise<void> {
  const { result, attempts } = await withGatewayRetry(
    () => getServiceClient().persistAssistantMessage(buildAssistantMessagePayload(params)),
    {
      maxAttempts: ASSISTANT_PERSIST_MAX_ATTEMPTS,
      baseDelayMs: ASSISTANT_PERSIST_RETRY_BASE_DELAY_MS,
      operation: 'persisting assistant message',
      context: { channelId: params.channelId },
    }
  );
  if (!result.ok) {
    throw new Error(
      `Assistant-message persist failed via gateway after ${attempts} attempt(s): ${result.status} ${result.error}`
    );
  }
  if (result.data.created === false && result.data.matched === false) {
    // Nothing else writes this row — created=false means an
    // idempotent replay (re-delivery), and matched=false on a replay means
    // the replayed content differs from what was first persisted. Rare and
    // worth eyes, but the row is already durable, so don't fail the caller.
    logger.warn(
      { ...result.data, channelId: params.channelId },
      'Assistant-message gateway persist hit an existing row with different content'
    );
    return;
  }
  logger.debug(
    { id: result.data.id, created: result.data.created, channelId: params.channelId },
    'Assistant message persisted via gateway'
  );
}

/**
 * Run edit/delete sync via the gateway endpoint — the authoritative sync. Never
 * throws (sync is opportunistic); returns zero counts on failure.
 */
export async function syncConversationViaGateway(
  channelId: string,
  personalityId: string,
  observedMessages: ObservedSyncSnapshotMessage[],
  observedBefore?: string
): Promise<{ updated: number; deleted: number }> {
  if (observedMessages.length === 0) {
    return { updated: 0, deleted: 0 };
  }
  try {
    const result = await getServiceClient().syncConversation(
      buildSyncSnapshotPayload(channelId, personalityId, observedMessages, observedBefore)
    );
    if (!result.ok) {
      logger.warn({ status: result.status, channelId }, 'Conversation sync via gateway failed');
      return { updated: 0, deleted: 0 };
    }
    return result.data;
  } catch (error) {
    logger.warn({ err: error, channelId }, 'Conversation sync via gateway error');
    return { updated: 0, deleted: 0 };
  }
}
