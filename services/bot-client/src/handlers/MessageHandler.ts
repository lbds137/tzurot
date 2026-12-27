/**
 * Message Handler
 *
 * Coordinates message processing using Chain of Responsibility pattern.
 * Each processor in the chain handles a specific type of message.
 * Implements full dependency injection for testability and flexibility.
 */

import { MessageType, type Client, type Message } from 'discord.js';
import { rowModeFields } from '../utils/incognitoFields.js';
import { type MaintenanceFlag } from '@tzurot/common-types/services/MaintenanceFlag';
import { type LLMGenerationResult } from '@tzurot/common-types/types/schemas/generation';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { buildErrorContent } from '../utils/buildErrorContent.js';
import {
  reportDeliveryFailure,
  reportJobError,
  reportQuotaFallbackRescue,
} from '../observability/ErrorChannelReporter.js';
import { buildResultMetadataPassthrough } from '../utils/resultMetadataPassthrough.js';
import { acknowledgeMessageDuringMaintenance } from '../utils/maintenanceResponses.js';
import type { IMessageProcessor } from '../processors/IMessageProcessor.js';
import { isUserContentMessage } from '../utils/messageTypeUtils.js';
import { recoverLateResult } from './lateResultRecovery.js';
import { handleRerollJobResult, handleUnknownRerollResult } from './rerollResultHandler.js';
import type { JobResultDisposition } from '../services/deliverJobResult.js';
import { type DiscordResponseSender } from '../services/DiscordResponseSender.js';
import { type ConversationPersistence } from '../services/ConversationPersistence.js';
import {
  type JobTracker,
  type MessageJobContext,
  type SlashJobContext,
} from '../services/JobTracker.js';
import { updateDiagnosticResponseIds } from '../utils/gatewayServiceCalls.js';
import type { SlotDeliveryService } from '../services/SlotDeliveryService.js';
import type { MultiTagCoordinator } from '../services/MultiTagCoordinator.js';
import type { IPersonalityLoader } from '../types/IPersonalityLoader.js';
import { messageJobContextToSlotContext } from './messageJobContextToSlotContext.js';
import { PartialDeliveryError } from '../services/partialDelivery.js';
import { deliverSlashErrorNotice } from './slashErrorResponse.js';

const logger = createLogger('MessageHandler');

/**
 * Message Handler - routes Discord messages using Chain of Responsibility
 */
export interface MessageHandlerDeps {
  processors: IMessageProcessor[];
  responseSender: DiscordResponseSender;
  persistence: ConversationPersistence;
  jobTracker: JobTracker;
  slotDelivery: SlotDeliveryService;
  coordinator: MultiTagCoordinator;
  /** Loads personalities by slug for late-result recovery (access-scoped). */
  personalityService: IPersonalityLoader;
  /** Discord client — re-fetches the channel for a late-recovered delivery. */
  client: Client;
  /** Maintenance-window gate — checked before the processor chain runs. */
  maintenanceFlag: MaintenanceFlag;
}

/** Build the response-sender payload for a successful slash-command delivery. */
function buildSlashSendPayload(
  content: string,
  result: LLMGenerationResult,
  jobContext: SlashJobContext
): Parameters<DiscordResponseSender['sendResponse']>[0] {
  return {
    content,
    personality: jobContext.personality,
    channel: jobContext.channel,
    guildId: jobContext.guildId,
    clientId: jobContext.clientId,
    recipientUserId: jobContext.userId,
    ...buildResultMetadataPassthrough(result),
    ...(jobContext.endedMode !== undefined && { endedMode: jobContext.endedMode }),
  };
}

export class MessageHandler {
  private readonly processors: IMessageProcessor[];
  private readonly responseSender: DiscordResponseSender;
  private readonly persistence: ConversationPersistence;
  private readonly jobTracker: JobTracker;
  private readonly slotDelivery: SlotDeliveryService;
  private readonly coordinator: MultiTagCoordinator;
  private readonly personalityService: IPersonalityLoader;
  private readonly client: Client;
  private readonly maintenanceFlag: MaintenanceFlag;

  constructor(deps: MessageHandlerDeps) {
    this.processors = deps.processors;
    this.responseSender = deps.responseSender;
    this.persistence = deps.persistence;
    this.jobTracker = deps.jobTracker;
    this.slotDelivery = deps.slotDelivery;
    this.coordinator = deps.coordinator;
    this.personalityService = deps.personalityService;
    this.client = deps.client;
    this.maintenanceFlag = deps.maintenanceFlag;
    logger.info({ processorCount: deps.processors.length }, 'Initialized with processor chain');
  }

  /**
   * Handle incoming Discord message
   * Passes message through processor chain until one handles it
   */
  async handleMessage(message: Message): Promise<void> {
    try {
      // Skip system messages (thread creation, pinned messages, user joins, etc.)
      // Only process real channel content (Default, Reply, Forward, command responses)
      if (!isUserContentMessage(message)) {
        logger.debug(
          {
            messageId: message.id,
            messageType: message.type,
            messageTypeName: MessageType[message.type],
          },
          'Ignoring system message'
        );
        return;
      }

      // Maintenance gate — BEFORE the processor chain, so nothing reaches the
      // (503ing) gateway during a destructive-migration window. Friendly
      // acknowledgement where it's cheap to know the message was for us
      // (DMs, @mentions); silent drop otherwise.
      if (await this.maintenanceFlag.isActive()) {
        await acknowledgeMessageDuringMaintenance(message);
        return;
      }

      logger.debug({ messageId: message.id, authorTag: message.author.tag }, 'Processing message');

      // Pass message through the chain of processors
      for (const processor of this.processors) {
        const wasHandled = await processor.process(message);

        if (wasHandled) {
          logger.debug(
            { messageId: message.id, processorName: processor.constructor.name },
            'Message handled by processor'
          );
          return; // Stop the chain
        }
      }

      // No processor handled the message
      logger.debug({ messageId: message.id }, 'Message not handled by any processor');
    } catch (error) {
      logger.error({ err: error }, 'Error processing message');

      // Try to send error message to user
      await message
        .reply('Sorry, I encountered an error processing your message.')
        .catch(replyError => {
          logger.warn(
            { err: replyError, messageId: message.id },
            'Failed to send error message to user'
          );
        });
    }
  }

  /**
   * Handle async job result when it arrives from ResultsListener
   * This is called from index.ts result handler
   */

  async handleJobResult(jobId: string, result: LLMGenerationResult): Promise<JobResultDisposition> {
    // Multi-tag interception: in-memory map lookup (O(1)). Checked first so
    // the common single-personality path doesn't pay the Redis round-trip
    // of the stale check below. A currently-owned jobId can't also be
    // stale — it was just registered in this process — so the order is
    // semantically equivalent.
    if (this.coordinator.ownsJob(jobId)) {
      // 'deferred': the coordinator buffers this slot and confirms it itself
      // once its group is sent (or, for a slot it cannot deliver, leaves it
      // unconfirmed on purpose). Confirming here would precede the send.
      await this.coordinator.handleJobResult(jobId, result);
      return 'deferred';
    }

    // Pre-restart stale check: if the jobId was marked stale during a prior
    // shutdown (because its result hadn't arrived yet), discard the result
    // silently. Recovery already resolved this job's group; the 'delivered'
    // verdict below (which the caller turns into a confirm) is a deliberate
    // policy resolution of a job the system consciously gave up on, not an
    // accidental drop — it also lets the ai-worker's cleanup remove the row on
    // the shorter `DELIVERED` window instead of holding it to the age limit.
    //
    // Fast-path short-circuit: in normal operation (no recent shutdown, no
    // recovery pending), the stale-jobs SET is empty and the Redis
    // SISMEMBER would be wasted. The coordinator's `staleCheckNeeded` flag
    // flips true once any jobId has been marked stale during the process's
    // lifetime (either via `beginShutdown` or `MultiTagRecovery`). Skipping
    // the check in the common case saves one Redis roundtrip per single-
    // personality result.
    if (this.coordinator.staleCheckNeeded && (await this.coordinator.isStale(jobId))) {
      logger.info({ jobId }, 'Discarding result for pre-restart (stale) jobId');
      // Only clear the stale entry here, so the jobId doesn't accumulate in the
      // stale SET across the bot's lifetime (each graceful shutdown adds N
      // entries; without cleanup the SET grows monotonically). Confirmation
      // is the caller's job: returning 'delivered' makes deliverJobResult
      // confirm exactly once. That confirm is awaited like every other
      // delivered result (index.ts's results listener awaits deliverJobResult;
      // a stale jobId is untracked after the restart, so it takes the
      // unknown-job branch there, not the ordering service), so the post-restart
      // stale path now costs one gateway round trip instead of a
      // fire-and-forget.
      void this.coordinator
        .clearStale(jobId)
        .catch(err =>
          logger.warn(
            { err, jobId },
            'stale-discard: clearStale failed — stale entry will expire via TTL'
          )
        );
      return 'delivered';
    }

    // Single-personality path: JobTracker has the context.
    const jobContext = this.jobTracker.getContext(jobId);
    if (!jobContext) {
      // Before dropping: a job we already synthetic-timed-out may
      // have a recovery marker. If so, deliver the real result as a late
      // follow-up rather than silently dropping it.
      // A marker hit returns its own disposition ('delivered' or 'dropped');
      // null means no marker, so the job is genuinely unknown and drops below.
      const recovered = await recoverLateResult(
        {
          coordinator: this.coordinator,
          personalityService: this.personalityService,
          client: this.client,
          responseSender: this.responseSender,
        },
        jobId,
        result
      );
      if (recovered !== null) {
        return recovered;
      }
      // A reroll whose slot was lost: undo its memories and release its guard;
      // there is no interaction left to deliver through.
      if (await handleUnknownRerollResult(jobId, result, this.client)) {
        return 'delivered';
      }
      // Genuine loss: the reply was generated and paid for, and nobody will
      // ever see it. Reported as `'dropped'` so the caller leaves the gateway
      // row `PENDING_DELIVERY` — marking it delivered would file a success
      // record over a silent data loss. `SingleJobRecovery` exists to keep
      // restarts out of this branch; reaching it now means the context could
      // not be rebuilt at all.
      logger.error({ jobId }, 'Received result for unknown job - dropping, NOT confirming');
      return 'dropped';
    }

    // Clears the typing indicator and removes from tracker. The durable recovery
    // record is kept until the send settles, so a crash mid-send re-adopts the
    // job; the finally below forgets it on every outcome (a failed send is a
    // recorded loss and is not resent).
    this.jobTracker.completeJob(jobId, { keepRecoveryRecord: true });

    let disposition: JobResultDisposition;
    try {
      if (jobContext.kind === 'reroll') {
        // Edits the old reply in place; never reaches assistant persistence.
        await handleRerollJobResult(jobId, result, jobContext);
        disposition = 'delivered';
      } else if (jobContext.kind === 'slash') {
        disposition = await this.handleSlashJobResult(jobId, result, jobContext);
      } else {
        disposition = await this.handleMessageJobResult(jobId, result, jobContext);
      }
    } finally {
      this.jobTracker.forgetRecoveryRecord(jobId);
    }
    if (disposition === 'dropped') {
      logger.error({ jobId }, 'Job result reached no one — dropped, NOT confirming delivery');
    }
    return disposition;
  }

  /**
   * Result delivery for the @mention/reply/auto-response path. Anchors on
   * the original Discord Message: upgrades attachment placeholders, sends
   * via the message-shaped responseSender path, persists with Message
   * context.
   */
  private async handleMessageJobResult(
    jobId: string,
    result: LLMGenerationResult,
    jobContext: MessageJobContext
  ): Promise<JobResultDisposition> {
    const slotContext = messageJobContextToSlotContext(jobContext);

    try {
      // Handle explicit failure from ai-worker (success: false)
      if (result.success === false) {
        logger.error(
          { jobId, error: result.error, errorInfo: result.errorInfo },
          'Job failed with error from ai-worker'
        );
        reportJobError(result, jobContext.personality.name);
        const noticeSent = await this.slotDelivery.deliverError(
          buildErrorContent(result),
          result,
          slotContext
        );
        return noticeSent ? 'delivered' : 'dropped';
      }

      // BOUNDARY VALIDATION: validate result has usable content before delivery.
      if (
        result.content === undefined ||
        result.content === null ||
        result.content.length === 0 ||
        typeof result.content !== 'string'
      ) {
        logger.error(
          {
            jobId,
            hasContent: result.content !== undefined && result.content !== null,
            contentType: typeof result.content,
          },
          'Job result missing or invalid content field'
        );
        // A "successful" result that cannot be delivered is a bug, not an
        // expected outcome — same owner-visibility class as the success:false
        // branch above (category resolves to 'unknown' here, never deny-listed).
        reportJobError(result, jobContext.personality.name);
        const noticeSent = await this.slotDelivery.deliverError(
          buildErrorContent(result),
          result,
          slotContext
        );
        return noticeSent ? 'delivered' : 'dropped';
      }

      reportQuotaFallbackRescue(result, jobContext.personality.name);

      try {
        const { chunkMessageIds } = await this.slotDelivery.deliverSuccess(
          result as LLMGenerationResult & { success: true },
          slotContext
        );
        logger.info(
          { jobId, chunks: chunkMessageIds.length },
          'Async job result delivered successfully'
        );
        return 'delivered';
      } catch (error) {
        logger.error({ err: error, jobId }, 'Error handling job result');
        reportDeliveryFailure(error, result, jobContext.personality.name);
        const errorContent = buildErrorContent(result);
        // A mid-stream send failure carries a PartialDeliveryError with the
        // chunks already on Discord — route it through the partial-aware
        // error path so the turn's single persisted row includes them, rather
        // than losing the delivered text under the 3-arg `deliverError` path.
        const reached = await (error instanceof PartialDeliveryError
          ? this.slotDelivery.deliverErrorAfterPartial(error, errorContent, result, slotContext)
          : this.slotDelivery.deliverError(errorContent, result, slotContext));
        return reached ? 'delivered' : 'dropped';
      }
    } finally {
      await this.coordinator.releaseHold(jobContext.channel.id, jobContext.personality.id, jobId);
    }
  }

  /**
   * Slash-command result delivery.
   *
   * Mirrors the @mention path but with two differences:
   *  - No Message to upgrade (slash commands don't accept attachments, so
   *    there are no placeholder descriptions to swap for rich text).
   *  - Persistence uses saveAssistantMessageFromFields (no Message anchor).
   *
   * Slash chat now ALSO surfaces TTS audio, thinking blocks, and focus/
   * incognito footers — feature parity with the @mention path that the
   * old polling sender silently dropped.
   */
  private async handleSlashJobResult(
    jobId: string,
    result: LLMGenerationResult,
    jobContext: SlashJobContext
  ): Promise<JobResultDisposition> {
    if (result.success === false) {
      logger.error(
        { jobId, error: result.error, errorInfo: result.errorInfo },
        'Slash job failed; surfacing error to channel'
      );
      reportJobError(result, jobContext.personality.name);
      const reached = await this.sendSlashErrorResponse(
        jobId,
        buildErrorContent(result),
        result,
        jobContext
      );
      return reached ? 'delivered' : 'dropped';
    }

    // Narrow content via real if-check rather than assertion — both
    // `!` and `as` are forbidden by lint rules in this codebase.
    const content = result.content;
    if (typeof content !== 'string' || content.length === 0) {
      logger.error(
        { jobId, contentType: typeof content },
        'Slash job result missing or invalid content field'
      );
      // Same undeliverable-"success" class as the message path above.
      reportJobError(result, jobContext.personality.name);
      const reached = await this.sendSlashErrorResponse(
        jobId,
        buildErrorContent(result),
        result,
        jobContext
      );
      return reached ? 'delivered' : 'dropped';
    }

    reportQuotaFallbackRescue(result, jobContext.personality.name);

    const {
      channel,
      guildId,
      personality,
      personaId,
      userMessageTime,
      isWeighInMode,
      triggerMessageIds,
      turnMode,
    } = jobContext;

    try {
      const { chunkMessageIds } = await this.responseSender.sendResponse(
        buildSlashSendPayload(content, result, jobContext)
      );

      // Persist the assistant response to conversation history — including
      // weigh-in/chime-in responses, so they survive once they age out of the
      // live-fetch window and stay part of cross-turn continuity. This is a
      // history-only write: long-term MEMORY creation is gated in the ai-worker
      // (ConversationalRAGService) on the turn's resolved anonymity and mode, not
      // on isWeighInMode, so persisting here keeps the incognito "no memories"
      // semantics intact.
      //
      // Isolated catch, same posture as SlotDeliveryService.persistDeliveredTurn:
      // the send above already succeeded, so a persist failure surviving the
      // retry must not fall into the outer catch and post an error message on
      // top of the reply the user already has. Pinned by "a persist failure
      // after a delivered send does not post an error message" in
      // MessageHandler.test.ts.
      try {
        await this.persistence.saveAssistantMessageFromFields({
          channelId: channel.id,
          guildId,
          personality,
          personaId,
          content,
          chunkMessageIds,
          userMessageTime,
          thinkingContent: result.metadata?.thinkingContent,
          ...rowModeFields(turnMode, result.metadata),
          ...(triggerMessageIds !== undefined &&
            triggerMessageIds.length > 0 && { triggerMessageIds }),
        });
      } catch (persistError) {
        logger.error(
          { err: persistError, jobId },
          'Failed to persist slash assistant message to conversation history (response already sent)'
        );
      }

      if (chunkMessageIds.length > 0) {
        void updateDiagnosticResponseIds(result.requestId, chunkMessageIds).catch(err => {
          logger.warn({ err }, 'Failed to update diagnostic response IDs (slash)');
        });
      }

      logger.info(
        { jobId, chunks: chunkMessageIds.length, isWeighInMode },
        'Slash job result delivered successfully'
      );
      return 'delivered';
    } catch (error) {
      logger.error({ err: error, jobId }, 'Error handling slash job result');
      reportDeliveryFailure(error, result, jobContext.personality.name);
      const reached = await this.sendSlashErrorResponse(
        jobId,
        buildErrorContent(result),
        result,
        jobContext,
        error
      );
      return reached ? 'delivered' : 'dropped';
    }
  }

  /**
   * Slash-error notice; the body lives in `slashErrorResponse.ts`. See
   * `deliverSlashErrorNotice` for the `cause` and return contract.
   */
  private sendSlashErrorResponse(
    jobId: string,
    errorContent: string,
    result: LLMGenerationResult,
    jobContext: SlashJobContext,
    cause?: unknown
  ): Promise<boolean> {
    return deliverSlashErrorNotice(
      { responseSender: this.responseSender, persistence: this.persistence },
      { jobId, errorContent, result, jobContext, cause }
    );
  }
}
