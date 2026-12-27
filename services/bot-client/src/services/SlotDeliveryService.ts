/**
 * Slot Delivery Service
 *
 * Shared per-slot delivery logic used by both:
 *   - MessageHandler (single-personality path: @mention / reply / activation)
 *   - MultiTagCoordinator (multi-tag fan-out path)
 *
 * "Slot" naming reflects the multi-tag mental model — a single message can
 * produce up to the admin-configured multi-character cap's worth of slots
 * (multiTagMaxCharacters, default MULTI_TAG.MAX_TAGS), each requiring this
 * same send-and-persist sequence. For single-personality messages, N=1.
 *
 * Responsibilities (per slot):
 *  1. Upgrade user-message row with attachment descriptions from the AI result.
 *  2. Send the AI response to Discord via the webhook/DM sender.
 *  3. Persist the assistant message to conversation history.
 *  4. Update the diagnostic log with response message IDs (fire-and-forget).
 *
 * Error path is parallel: send the error content, persist a stripped version,
 * update diagnostics. On webhook failure, fall back to a direct message.reply.
 * A `deliverSuccess` that throws a `PartialDeliveryError` (chunk N>1 failed
 * after N-1 delivered) is NOT handled here — the caller's error path
 * (`deliverErrorAfterPartial`, or `persistPartialDelivery` for a caller that
 * sends no error notice) composes the turn's single row from the delivered
 * chunks plus whatever the error path adds.
 */

import type { Message } from 'discord.js';
import { rowModeFields, type RowModeFields } from '../utils/incognitoFields.js';
import { stripErrorSpoiler } from '@tzurot/common-types/constants/error';
import { type TypingChannel } from '@tzurot/common-types/types/discord-types';
import { type ModeEndedNotice } from '@tzurot/common-types/types/memory-modes';
import { type LLMGenerationResult } from '@tzurot/common-types/types/schemas/generation';
import { type TurnMode } from '@tzurot/common-types/types/schemas/message';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { createLogger } from '@tzurot/common-types/utils/logger';
import type { DiscordResponseSender } from './DiscordResponseSender.js';
import type { ConversationPersistence } from './ConversationPersistence.js';
import { updateDiagnosticResponseIds } from '../utils/gatewayServiceCalls.js';
import { stripFooterCarriedSpoiler } from '../utils/buildErrorContent.js';
import {
  settleErrorPathTurn,
  type PartialDeliveryError,
  type PersistableTurn,
} from './partialDelivery.js';
import {
  buildErrorResultMetadataPassthrough,
  buildResultMetadataPassthrough,
} from '../utils/resultMetadataPassthrough.js';

const logger = createLogger('SlotDeliveryService');

/**
 * Everything `SlotDeliveryService` needs to deliver one slot's response.
 *
 * Tracks the Discord-side anchor (`message`, `channel`, `recipientUserId`)
 * separately from the personality identity (`personality`, `personaId`) so
 * a multi-tag fan-out can reuse the channel-level fields across N slots
 * while swapping the personality per slot.
 */
export interface SlotDeliveryContext {
  /** Original Discord message that triggered this slot. */
  message: Message;
  /** Channel for webhook/DM send. */
  channel: TypingChannel;
  /** Guild ID (null for DM channels) — picks webhook vs DM routing. */
  guildId: string | null;
  /** Bot's Discord application ID (for TTS filename construction). */
  clientId: string | undefined;
  /** Personality whose response is being delivered. */
  personality: LoadedPersonality;
  /** Persona ID of the user (for conversation-history attribution). */
  personaId: string;
  /** Raw user message content (for placeholder-to-rich upgrade). */
  userMessageContent: string;
  /** Timestamp anchoring user-message < assistant-message ordering. */
  userMessageTime: Date;
  /** True for ambient sources (activation, dm-session). Drives footer text. */
  isAutoResponse: boolean;
  /** Discord user ID of the message author — gates bot-owner-only TTS notices. */
  recipientUserId: string;
  /** Same-author coalesced trigger message IDs held behind this turn. */
  skippedTriggerMessageIds?: string[];
  /** The privacy mode this slot's turn ran under; stored on the slot's rows. */
  turnMode?: TurnMode;
  /** One-time timed privacy-mode ended notice; passed only on `deliverSuccess`. */
  endedMode?: ModeEndedNotice;
}

/**
 * The subset of `SlotDeliveryContext` needed to send an in-character error
 * via the webhook + reply-fallback, WITHOUT the fields (`personaId`,
 * `userMessageTime`, etc.) that only the history-persistence step consumes.
 * Used by `deliverErrorNoPersist` for the submit-failure path.
 */
export type EphemeralErrorContext = Pick<
  SlotDeliveryContext,
  'message' | 'channel' | 'guildId' | 'clientId' | 'personality' | 'isAutoResponse'
>;

export interface SlotDeliveryServiceDeps {
  responseSender: DiscordResponseSender;
  persistence: ConversationPersistence;
}

/**
 * Pure delivery service — no internal state. Holds DI deps and routes each
 * call through to the sender/persistence/diagnostic pipelines.
 */
export class SlotDeliveryService {
  private readonly responseSender: DiscordResponseSender;
  private readonly persistence: ConversationPersistence;

  constructor(deps: SlotDeliveryServiceDeps) {
    this.responseSender = deps.responseSender;
    this.persistence = deps.persistence;
  }

  /**
   * Deliver a successful AI result for a single slot.
   * Returns the chunk message IDs (useful for diagnostic tracking by the
   * caller — fire-and-forget update already enqueued internally).
   *
   * **Caller contract**: every caller MUST validate content before invoking
   * this. The runtime guard below exists as a belt-and-suspenders backstop
   * for the type system (which can express `success: true` but not
   * "content is a non-empty string"). Callers must fork to `deliverError`
   * when content is missing/empty. Direct tests exercise the throw (see
   * `SlotDeliveryService.test.ts`).
   *
   * A mid-stream send failure after at least one chunk was already delivered
   * throws `PartialDeliveryError` WITHOUT persisting anything here — the
   * caller's error path (`deliverErrorAfterPartial`, or `persistPartialDelivery`
   * via `multiTagDeliveryFlow`'s catch) writes the turn's single row. Pinned by
   * the sequencing test in `SlotDeliveryService.test.ts`.
   *
   * @throws Error if `result.content` is empty, null, undefined, or non-string.
   */
  async deliverSuccess(
    result: LLMGenerationResult & { success: true },
    slot: SlotDeliveryContext
  ): Promise<{ chunkMessageIds: string[] }> {
    if (
      result.content === undefined ||
      result.content === null ||
      result.content.length === 0 ||
      typeof result.content !== 'string'
    ) {
      throw new Error('deliverSuccess called with empty/invalid content');
    }

    const { chunkMessageIds } = await this.responseSender.sendResponse({
      content: result.content,
      personality: slot.personality,
      channel: slot.channel,
      guildId: slot.guildId,
      clientId: slot.clientId,
      ...buildResultMetadataPassthrough(result),
      isAutoResponse: slot.isAutoResponse,
      recipientUserId: slot.recipientUserId,
      ...(slot.endedMode !== undefined && { endedMode: slot.endedMode }),
    });

    await this.persistDeliveredTurn(result, slot, chunkMessageIds, result.content);

    if (chunkMessageIds.length > 0) {
      void updateDiagnosticResponseIds(result.requestId, chunkMessageIds).catch(err => {
        logger.warn({ err }, 'Failed to update diagnostic response IDs');
      });
    }

    return { chunkMessageIds };
  }

  /**
   * Persist the delivered assistant turn, including its reasoning trace.
   *
   * Extracted from `deliverSuccess` to keep that method under the complexity
   * ceiling; it is a step of that flow and has no other caller.
   *
   * Webhook send has already succeeded when this runs — the user HAS the
   * message. Persistence failures therefore MUST NOT propagate, or the
   * caller's per-slot catch logs a misleading "Slot delivery threw" while the
   * user just got their response. Symmetric with the try/catch in
   * `deliverError`: after a successful webhook send, persist failures are
   * logged but never bubble to the caller.
   */
  private async persistDeliveredTurn(
    result: LLMGenerationResult & { success: true },
    slot: SlotDeliveryContext,
    chunkMessageIds: string[],
    // Passed separately because the caller's guard narrowed it to a non-empty
    // string; that narrowing does not survive the call boundary on `result`.
    content: string
  ): Promise<void> {
    try {
      await this.persistence.saveAssistantMessage({
        message: slot.message,
        personality: slot.personality,
        personaId: slot.personaId,
        content,
        chunkMessageIds,
        userMessageTime: slot.userMessageTime,
        // Persisting the reasoning trace here is what lets it outlive the 7d
        // diagnostic window.
        thinkingContent: result.metadata?.thinkingContent,
        ...rowModeFields(slot.turnMode, result.metadata),
        ...(slot.skippedTriggerMessageIds !== undefined &&
          slot.skippedTriggerMessageIds.length > 0 && {
            extraTriggerMessageIds: slot.skippedTriggerMessageIds,
          }),
      });
    } catch (persistError) {
      logger.error(
        { err: persistError, personalityId: slot.personality.id },
        'Failed to persist assistant message to conversation history (webhook already sent)'
      );
    }
  }

  /**
   * Deliver an error response for a single slot.
   * Falls back to `message.reply` if the webhook path fails.
   *
   * Two phases with distinct error handling — the user must not see the
   * error message twice if the webhook succeeded and only persistence
   * failed:
   *
   *   1. Webhook send (try/catch → reply fallback). Only this phase
   *      triggers `message.reply` on failure.
   *   2. Persistence + diagnostic (failures logged; do NOT trigger reply).
   *
   * Unlike `deliverSuccess`, this path does **not** pass
   * `recipientUserId` to `sendResponse`. That field gates bot-owner-only
   * TTS notices — but error responses don't trigger TTS (there's no
   * successful content to render as audio), so the gate is moot here. The
   * omission is intentional and preserves pre-PR behavior from
   * `sendErrorResponse`.
   *
   * @returns true when anything for this turn reached Discord: the webhook
   * error notice, or the `message.reply` fallback. False when both failed,
   * in which case the failure is logged and nothing reached the user.
   */
  async deliverError(
    errorContent: string,
    result: LLMGenerationResult,
    slot: SlotDeliveryContext
  ): Promise<boolean> {
    return this.deliverErrorTurn(errorContent, result, slot, undefined);
  }

  /**
   * Deliver an error response after `deliverSuccess` threw a
   * `PartialDeliveryError` (a mid-stream send failure delivered at least one
   * chunk before failing). The error notice is sent once, exactly like
   * `deliverError`, but the persisted row carries BOTH the delivered text and
   * the error text — the turn's single conversation-history row — rather than
   * the error text alone. When the error-notice send itself fails too, only
   * the delivered text is persisted.
   *
   * @returns true whenever anything reached Discord. The delivered chunks
   * already did, so this is true even when both notice sends fail.
   */
  async deliverErrorAfterPartial(
    partial: PartialDeliveryError,
    errorContent: string,
    result: LLMGenerationResult,
    slot: SlotDeliveryContext
  ): Promise<boolean> {
    return this.deliverErrorTurn(errorContent, result, slot, partial);
  }

  /**
   * Shared error-turn delivery for `deliverError` and `deliverErrorAfterPartial`:
   * sends the error notice via webhook (reply-fallback on send failure, same
   * as before), then composes and persists the turn's single row —
   * `partial`'s delivered chunks plus the error notice, or the error notice
   * alone when there is no partial. Persistence and diagnostic-update
   * failures are logged but never trigger the reply fallback (would
   * double-send); `settleErrorPathTurn` itself never throws.
   *
   * @returns whether anything for the turn reached Discord (see the two
   * public methods above).
   */
  private async deliverErrorTurn(
    errorContent: string,
    result: LLMGenerationResult,
    slot: SlotDeliveryContext,
    partial: PartialDeliveryError | undefined
  ): Promise<boolean> {
    const { chunkMessageIds, reachedUser } = await this.sendErrorViaWebhook(
      errorContent,
      result,
      slot
    );
    await settleErrorPathTurn({
      partial,
      errorTurn:
        chunkMessageIds === null
          ? null
          : { content: stripErrorSpoiler(errorContent), chunkMessageIds },
      persistErrorText: true,
      save: turn => this.saveTurn(slot, turn, rowModeFields(slot.turnMode, result.metadata)),
      requestId: result.requestId,
      logContext: { personalityId: slot.personality.id },
    });
    return reachedUser || partial !== undefined;
  }

  /**
   * Persist a `PartialDeliveryError`'s delivered chunks alone, for a caller
   * whose catch sends no error notice (the multi-tag delivery flow's
   * per-slot catch — `deliverSuccess` threw and nothing else runs). Never
   * throws, so a persist failure here can't stop a sibling slot's delivery.
   */
  async persistPartialDelivery(
    partial: PartialDeliveryError,
    result: LLMGenerationResult,
    slot: SlotDeliveryContext
  ): Promise<void> {
    await settleErrorPathTurn({
      partial,
      errorTurn: null,
      persistErrorText: true,
      save: turn => this.saveTurn(slot, turn, rowModeFields(slot.turnMode, result.metadata)),
      requestId: result.requestId,
      logContext: { personalityId: slot.personality.id },
    });
  }

  /** Shared `saveAssistantMessage` mapping for both error-turn save sites. */
  private saveTurn(
    slot: SlotDeliveryContext,
    turn: PersistableTurn,
    rowFields: RowModeFields
  ): Promise<void> {
    return this.persistence.saveAssistantMessage({
      message: slot.message,
      personality: slot.personality,
      personaId: slot.personaId,
      userMessageTime: slot.userMessageTime,
      ...rowFields,
      ...(slot.skippedTriggerMessageIds !== undefined &&
        slot.skippedTriggerMessageIds.length > 0 && {
          extraTriggerMessageIds: slot.skippedTriggerMessageIds,
        }),
      ...turn,
    });
  }

  /**
   * Deliver an in-character error line WITHOUT persisting a conversation turn.
   *
   * Used by the multi-tag submit-failure paths (`deliverErroredOutcomes`,
   * reached from both the all-failed notice AND a partial batch's errored
   * slots): the character's `submitChatJob` threw before any user/assistant
   * turn was created, so there is no conversation turn to attribute —
   * fabricating a `saveAssistantMessage` entry (which needs a `personaId`
   * this path never resolved) would record a turn that never happened. The
   * error line still goes out the webhook as the character.
   */
  async deliverErrorNoPersist(
    errorContent: string,
    result: LLMGenerationResult,
    slot: EphemeralErrorContext
  ): Promise<void> {
    // No diagnostic-ID update here: a submit-failure never created an AI
    // response row (its `requestId` is the Discord message ID, not a job ID),
    // so `updateDiagnosticResponseIds` would be a guaranteed server-side miss +
    // a warn on every in-character error delivery. The webhook send is the
    // whole job on this path.
    await this.sendErrorViaWebhook(errorContent, result, slot);
  }

  /**
   * Shared webhook send + reply-fallback for both error-delivery paths.
   *
   * `chunkMessageIds` is the webhook's sent chunk IDs, or `null` when the
   * webhook threw (the plain-reply fallback has then been attempted).
   * `reachedUser` is true when either the webhook notice or the reply fallback
   * was sent. When the reply fallback fails too, that failure is logged and
   * nothing for the error reached the user.
   */
  private async sendErrorViaWebhook(
    errorContent: string,
    result: LLMGenerationResult,
    slot: EphemeralErrorContext
  ): Promise<{ chunkMessageIds: string[] | null; reachedUser: boolean }> {
    try {
      const sendResult = await this.responseSender.sendResponse({
        // The footer's Failed line carries the reference id.
        content: stripFooterCarriedSpoiler(errorContent, result),
        personality: slot.personality,
        channel: slot.channel,
        guildId: slot.guildId,
        clientId: slot.clientId,
        ...buildErrorResultMetadataPassthrough(result),
        isAutoResponse: slot.isAutoResponse,
      });
      return { chunkMessageIds: sendResult.chunkMessageIds, reachedUser: true };
    } catch (sendError) {
      logger.error(
        { err: sendError, personalityId: slot.personality.id },
        'Failed to send error via webhook, falling back to reply'
      );
      try {
        await slot.message.reply(errorContent);
        return { chunkMessageIds: null, reachedUser: true };
      } catch (replyError) {
        logger.error(
          { err: replyError, personalityId: slot.personality.id },
          'Error notice fallback failed too; nothing reached the user'
        );
        return { chunkMessageIds: null, reachedUser: false };
      }
    }
  }
}
