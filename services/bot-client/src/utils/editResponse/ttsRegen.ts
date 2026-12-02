/**
 * TTS regeneration for Edit Response and reroll (TASK-1585's flow tail).
 *
 * After a successful edit or reroll of a reply that carried voice audio, this re-asks
 * the gateway to synthesize the NEW stored text and reattaches the fresh
 * clip to the last chunk. Fire-and-forget by contract: the text edit has
 * already landed and been confirmed to the user, so a regeneration failure
 * only demotes to an ephemeral warning followUp — it never rewrites the
 * edit's outcome.
 *
 * The gateway route is a USER-audience long-poll (its handler waits on the
 * BullMQ TTS job), which the typed client cannot carry; the call lives in
 * `requestTtsRegeneration` (gatewayServiceCalls.ts) with its own budget.
 * No retry: a transient network failure here is surfaced as the warning
 * followUp. Retrying would re-enqueue (and potentially re-bill) a TTS
 * synthesis whose first attempt may already be running — the spend-idempotent
 * posture forbids that for a best-effort flourish.
 *
 * Known, unguarded race: two quick edits each fire their own regeneration; if
 * the older one finishes last, its audio replaces the newer one's (cosmetic).
 *
 * `lastChunkHasVoiceAudio` relies on the invariant documented in
 * `discordEdit.ts` that a reply's only attachment is the TTS audio, and the
 * reattach's `attachments: []` replaces ALL of a message's attachments.
 */

import { randomUUID } from 'crypto';
import {
  type Client,
  type ModalSubmitInteraction,
  type Message,
  type Webhook,
  ChannelType,
} from 'discord.js';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { redisService } from '../../redis.js';
import { buildTtsAttachmentFile } from '../../services/ttsAttachment.js';
import { CATALOG } from '../../ux/catalog/catalog.js';
import { replySpec } from '../../ux/render/reply.js';
import { requestTtsRegeneration } from '../gatewayServiceCalls.js';
import { NO_MENTIONS, type EditTarget } from './discordEdit.js';

const logger = createLogger('edit-response-tts-regen');

/** Ephemeral warning when the voice reattach fails after a successful edit. */
export const REGEN_FAILED_MESSAGE =
  "The reply was updated, but the voice clip couldn't be regenerated. The new text stands.";

/** True when a reply's last chunk carries the TTS audio attachment. */
export function lastChunkHasVoiceAudio(chunks: readonly Message[]): boolean {
  const last = chunks[chunks.length - 1];
  return last !== undefined && (last.attachments?.size ?? 0) > 0;
}

/** Where the fresh clip reattaches — the edit's resolved destination. */
export type RegenTarget =
  | { kind: 'webhook'; webhook: Webhook; threadId: string | undefined }
  | { kind: 'dm'; channelId: string };

/** Map a resolved edit target to the regen reattach target. */
export function toRegenTarget(resolved: EditTarget, channelId: string): RegenTarget {
  return resolved.kind === 'webhook'
    ? { kind: 'webhook', webhook: resolved.webhook, threadId: resolved.threadId }
    : { kind: 'dm', channelId };
}

export interface RegenContext {
  /** The primary stored message id (the gateway's owner-scoped route key). */
  messageId: string;
  /** Discord id of the LAST chunk after the edit — where audio reattaches. */
  lastChunkId: string;
  target: RegenTarget;
}

/**
 * The interaction surface the regen actually uses. Both flows that trigger a
 * regeneration (Edit Response's modal submit and the reroll result handler)
 * satisfy it structurally, so the shared helper takes neither concrete type.
 */
export interface RegenInteraction {
  user: { id: string; username: string; displayName: string; bot: boolean | null | undefined };
  client: Client;
}

/** Reattach the fresh clip to the last chunk, mirroring discordEdit's seams. */
async function reattachAudio(
  interaction: RegenInteraction,
  target: RegenTarget,
  lastChunkId: string,
  files: { attachment: Buffer; name: string }[]
): Promise<void> {
  if (target.kind === 'webhook') {
    await target.webhook.editMessage(lastChunkId, {
      files,
      // Replace, not append: if the edit's clear step failed the old clip is still
      // attached, and a bare `files` would leave two clips on the message.
      attachments: [],
      threadId: target.threadId,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }
  // DM path: the reply is bot-authored in the user's DM channel; fetch the
  // channel fresh (resolveTarget's guard already proved it DM-based).
  const channel = await interaction.client.channels.fetch(target.channelId);
  if (channel?.type !== ChannelType.DM) {
    throw new Error(`DM channel ${target.channelId} no longer resolves as a DM`);
  }
  const message = await channel.messages.fetch(lastChunkId);
  await message.edit({ files, attachments: [], allowedMentions: NO_MENTIONS });
}

/**
 * Regenerate the reply's voice audio and reattach it. Resolves silently on
 * `skipped` (voice off — the reply is now an ordinary unvoiced reply);
 * reports `'failed'` on any error (route call, Redis miss, reattach). NEVER
 * throws — the edit/reroll that triggered it is already delivered — and does
 * NOT reply itself: each flow surfaces the failure through its own reply
 * helper (the edit path's `replySpec`, the reroll handler's `replySpecSafe`).
 */
export async function regenerateTtsAudio(
  interaction: RegenInteraction,
  context: RegenContext
): Promise<'regenerated' | 'skipped' | 'failed'> {
  // Minted here so this side's log lines and the gateway's job share one id
  // (sent as X-Request-ID, adopted as the job's requestId).
  const requestId = randomUUID();
  try {
    const result = await requestTtsRegeneration(
      interaction.user,
      { messageId: context.messageId },
      requestId
    );
    if (result.status === 'skipped') {
      // Voice was turned off between the reply and this edit: silent skip —
      // no bill was run and no audio is expected.
      logger.info(
        { requestId, messageId: context.messageId },
        'TTS regeneration skipped (voice off)'
      );
      return 'skipped';
    }

    const audioBuffer = await redisService.getTTSAudio(result.key);
    if (audioBuffer === null) {
      // TTL is 30 minutes and this runs seconds after synthesis — a miss here
      // means a Redis incident. Same honest warning as any other regen failure.
      logger.warn({ requestId, key: result.key }, 'Regenerated TTS audio expired before reattach');
      return 'failed';
    }

    const files = buildTtsAttachmentFile({
      audioBuffer,
      contentType: result.contentType,
      personalitySlug: result.personalitySlug,
      clientId: interaction.client.user?.id,
      ttsAudioKey: result.key,
    });
    await reattachAudio(interaction, context.target, context.lastChunkId, files);
    logger.info(
      {
        requestId,
        messageId: context.messageId,
        providerUsed: result.providerUsed,
        usedFallback: result.usedFallback,
      },
      'Regenerated TTS audio reattached'
    );
    return 'regenerated';
  } catch (error) {
    logger.warn({ err: error, requestId, messageId: context.messageId }, 'TTS regeneration failed');
    return 'failed';
  }
}

/**
 * Edit-flow wrapper: regenerate, then warn through `replySpec` on failure.
 * Fire-and-forget by contract — never throws, never rewrites the edit's
 * delivered outcome.
 */
export async function regenerateTtsForEditedReply(
  interaction: ModalSubmitInteraction,
  context: RegenContext
): Promise<void> {
  const outcome = await regenerateTtsAudio(interaction, context);
  if (outcome === 'failed') {
    try {
      await replySpec(interaction, CATALOG.info.warning(REGEN_FAILED_MESSAGE));
    } catch (replyError) {
      logger.warn({ err: replyError }, 'TTS regeneration warning followUp also failed');
    }
  }
}
