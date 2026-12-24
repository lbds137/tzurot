/**
 * Slash-error response, extracted from MessageHandler. No Message to reply to —
 * the deferred interaction reply was already finalized when the job was
 * submitted, so the only delivery surface is `channel.send` (or the response
 * sender for webhook/DM-aware delivery with the error embed shape).
 *
 * `cause` is the error that sent `handleSlashJobResult` here — when it's a
 * `PartialDeliveryError` (the success send delivered chunks before failing),
 * its delivered text rides into the turn's single persisted row alongside the
 * error notice, via `settleErrorPathTurn`.
 *
 * @returns true when anything for the turn reached the channel: the error
 * notice (responseSender or the `channel.send` fallback), or a partial success
 * send whose chunks are already out. False means nothing reached the user; the
 * fallback failure is logged here.
 */

import { stripErrorSpoiler } from '@tzurot/common-types/constants/error';
import { type LLMGenerationResult } from '@tzurot/common-types/types/schemas/generation';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { rowModeFields } from '../utils/incognitoFields.js';
import { stripFooterCarriedSpoiler } from '../utils/buildErrorContent.js';
import { buildErrorResultMetadataPassthrough } from '../utils/resultMetadataPassthrough.js';
import { type SlashJobContext } from '../services/JobTracker.js';
import { type DiscordResponseSender } from '../services/DiscordResponseSender.js';
import { type ConversationPersistence } from '../services/ConversationPersistence.js';
import { PartialDeliveryError, settleErrorPathTurn } from '../services/partialDelivery.js';

const logger = createLogger('slashErrorResponse');

export interface SlashErrorNoticeDeps {
  responseSender: DiscordResponseSender;
  persistence: ConversationPersistence;
}

export interface SlashErrorNoticeArgs {
  jobId: string;
  errorContent: string;
  result: LLMGenerationResult;
  jobContext: SlashJobContext;
  cause?: unknown;
}

export async function deliverSlashErrorNotice(
  deps: SlashErrorNoticeDeps,
  args: SlashErrorNoticeArgs
): Promise<boolean> {
  const { jobId, errorContent, result, jobContext, cause } = args;
  const {
    channel,
    guildId,
    clientId,
    personality,
    personaId,
    userMessageTime,
    isWeighInMode,
    triggerMessageIds,
    turnMode,
  } = jobContext;

  let errorChunkIds: string[] | null = null;
  let noticeSent = false;
  try {
    ({ chunkMessageIds: errorChunkIds } = await deps.responseSender.sendResponse({
      // The footer's Failed line carries the reference id.
      content: stripFooterCarriedSpoiler(errorContent, result),
      personality,
      channel,
      guildId,
      clientId,
      ...buildErrorResultMetadataPassthrough(result),
    }));
    noticeSent = true;
  } catch (sendError) {
    logger.error(
      { err: sendError, jobId },
      'Failed to send slash error via responseSender, falling back to channel.send'
    );
    // No Message anchor; channel.send is the only fallback path.
    // TypingChannel guarantees `.send` exists, so no duck-type guard needed.
    try {
      await channel.send(errorContent);
      noticeSent = true;
    } catch (fallbackError) {
      logger.error(
        { err: fallbackError, jobId },
        'Slash error fallback failed too; nothing reached the user'
      );
    }
  }

  // Persist the (spoiler-stripped) error to conversation history so the
  // slash-error path matches the @mention error path's behavior. The
  // trade-off: the error becomes visible to the next turn's LLM context.
  // Acceptable because (a) it mirrors what users see on screen, and (b)
  // divergence between the two paths would be more surprising than the
  // parity cost. `persistErrorText: !isWeighInMode` keeps the error TEXT
  // out of history exactly as before in weigh-in mode — but a partial
  // send's delivered text is still persisted even there: it's part of the
  // reply the user actually saw, not a system error notice.
  //
  // `settleErrorPathTurn` never throws, so a persist failure surviving the
  // retry can't fall into an outer catch and post a SECOND error message —
  // pinned by "a persist failure after a delivered ERROR send does not post
  // a second error message" in MessageHandler.test.ts. Diagnostics are
  // preserved too: after a successful error send, the error ids (plus any
  // partial ids) reach `updateDiagnosticResponseIds`, even in weigh-in mode.
  await settleErrorPathTurn({
    partial: cause instanceof PartialDeliveryError ? cause : undefined,
    errorTurn:
      errorChunkIds === null
        ? null
        : { content: stripErrorSpoiler(errorContent), chunkMessageIds: errorChunkIds },
    persistErrorText: !isWeighInMode,
    save: turn =>
      deps.persistence.saveAssistantMessageFromFields({
        channelId: channel.id,
        guildId,
        personality,
        personaId,
        userMessageTime,
        ...rowModeFields(turnMode, result.metadata),
        ...(triggerMessageIds !== undefined &&
          triggerMessageIds.length > 0 && { triggerMessageIds }),
        ...turn,
      }),
    requestId: result.requestId,
    logContext: { jobId },
  });
  return noticeSent || cause instanceof PartialDeliveryError;
}
