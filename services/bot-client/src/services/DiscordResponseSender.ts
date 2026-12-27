/**
 * Discord Response Sender
 *
 * Handles sending AI responses to Discord via webhooks or DMs.
 * Manages message chunking, model indicators, and webhook storage.
 */

import { type DMChannel, NewsChannel, TextChannel, ThreadChannel } from 'discord.js';
import { type ModeEndedFooterNotice } from '@tzurot/common-types/constants/footerVocabulary';
import { type TypingChannel } from '@tzurot/common-types/types/discord-types';
import {
  type ModeEndedMarkerRef,
  type ModeEndedNotice,
} from '@tzurot/common-types/types/memory-modes';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { splitMessage } from '@tzurot/common-types/utils/discord';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { type WebhookManager } from '../utils/WebhookManager.js';
import { redisService } from '../redis.js';
import { appendFooterToChunks } from '../utils/appendFooterToChunks.js';
import { classifyDmError, dmErrorCode } from '../utils/dmErrorClassifier.js';
import { reportModeEndedShown } from '../utils/modeEndedGatewayCalls.js';
import { reportPresetNoticesShown } from '../utils/presetNoticeGatewayCalls.js';
import { reportPersonaDmUndeliverable } from '../utils/retentionGatewayCalls.js';
import { omitPresetNotices } from '../utils/resultMetadataPassthrough.js';
import { ModeEndedClaims } from './modeEndedClaims.js';
import { stripDmPrefix, toSendFailure } from './partialDelivery.js';
import { PresetNoticeClaims } from './presetNoticeClaims.js';
import { buildResponseFooter, type ResponseFooterOptions } from './responseFooter.js';
import { buildTtsAttachmentFile } from './ttsAttachment.js';

const logger = createLogger('DiscordResponseSender');

/**
 * Result of sending a Discord response
 */
interface DiscordSendResult {
  /** Discord message IDs for all chunks sent */
  chunkMessageIds: string[];
  /** Number of chunks sent */
  chunkCount: number;
}

/**
 * Options for sending a Discord response
 */
interface SendResponseOptions extends ResponseFooterOptions {
  /** The AI response content */
  content: string;
  /** The personality to send as */
  personality: LoadedPersonality;
  /**
   * Channel to deliver the response to. Webhook delivery is used for
   * TextChannel/ThreadChannel when guildId is set; DM delivery is used
   * for DMChannel (guildId === null).
   */
  channel: TypingChannel;
  /** Guild ID, or null for DM channels — picks webhook vs DM routing. */
  guildId: string | null;
  /**
   * Bot's Discord application ID. Used to build TTS audio filenames
   * the receive-side classifier can recognize on forward. Optional
   * because discord.js types `client.user` as nullable; falls back to
   * a legacy filename shape when absent.
   */
  clientId: string | undefined;
  /** Redis key for TTS audio buffer (set by ai-worker TTSStep) */
  ttsAudioKey?: string;
  /** MIME type of TTS audio (e.g., 'audio/wav', 'audio/mpeg') for file extension */
  ttsAudioContentType?: string;
  /** Row ids of preset-change notices rendered in this reply, acked after full delivery. */
  presetNoticeIds?: string[];
  /** One-time timed privacy-mode ended notice rendered and acked after full delivery. */
  endedMode?: ModeEndedNotice;
}

/** Shared options for internal send methods */
interface ChunkedSendOptions {
  chunks: string[];
  personality: LoadedPersonality;
  chunkMessageIds: string[];
  ttsFiles?: { attachment: Buffer; name: string }[];
}

/**
 * Sends AI responses to Discord channels via webhooks or DMs
 */
/** Narrow a `ModeEndedNotice` into a `ModeEndedFooterNotice` without widening the union. */
function toModeEndedFooterNotice(
  ended: ModeEndedNotice,
  characterName: string
): ModeEndedFooterNotice {
  switch (ended.endedMode) {
    case 'incognito':
      return {
        endedMode: 'incognito',
        remainingMode: ended.remainingMode,
        scope: ended.scope,
        characterName,
        endedAt: ended.endedAt,
      };
    case 'offRecord':
      return {
        endedMode: 'offRecord',
        remainingMode: ended.remainingMode,
        scope: ended.scope,
        characterName,
        endedAt: ended.endedAt,
      };
    case 'fresh':
      return {
        endedMode: 'fresh',
        remainingMode: ended.remainingMode,
        scope: ended.scope,
        characterName,
        endedAt: ended.endedAt,
      };
  }
}

export class DiscordResponseSender {
  private webhookManager: WebhookManager;
  private readonly presetNoticeClaims = new PresetNoticeClaims();
  private readonly modeEndedClaims = new ModeEndedClaims();

  constructor(webhookManager: WebhookManager) {
    this.webhookManager = webhookManager;
  }

  /**
   * Send AI response to Discord
   *
   * Handles:
   * - Model indicator addition (appended to last chunk to preserve formatting)
   * - Message chunking (2000 char limit)
   * - Webhook vs DM routing
   * - Discord message ID tracking
   * - Redis webhook storage
   *
   * @throws {@link PartialDeliveryError} (from `./partialDelivery.js`) when a
   * chunk fails after at least one earlier chunk was already delivered; the
   * original error otherwise. See `sendResponse` tests in
   * `DiscordResponseSender.test.ts` ("propagates a webhook send failure
   * instead of returning a short id list" and the partial-delivery cases).
   */
  async sendResponse(options: SendResponseOptions): Promise<DiscordSendResult> {
    const { content, personality, channel, guildId, clientId } = options;

    const ttsFiles = await this.fetchTTSFiles(
      options.ttsAudioKey,
      options.ttsAudioContentType,
      personality.slug,
      clientId
    );

    // Webhook delivery in guild text/announcement/thread channels;
    // DM channel.send otherwise. NewsChannel (announcement channels)
    // supports webhooks the same way TextChannel does.
    const isWebhookChannel =
      guildId !== null &&
      (channel instanceof TextChannel ||
        channel instanceof NewsChannel ||
        channel instanceof ThreadChannel);

    const dmPrefix = `**${personality.displayName}:** `;
    const rawContent = isWebhookChannel ? content : dmPrefix + content;
    const chunks = splitMessage(rawContent);
    // Undecorated parallel of `chunks`, captured BEFORE `appendFooterToChunks`
    // mutates the last entry with the footer, and with the DM speaker prefix
    // stripped off chunk 0. A persisted partial-delivery row must read like a
    // truncated success row — `result.content` is stored undecorated, without
    // the DM prefix — and the footer/TTS decoration rides only the LAST
    // chunk (or a chunk of its own), which a mid-stream failure never
    // delivers, so `plainChunks` excludes it by construction. Any forced-
    // split markers `splitMessage` itself applies (a trailing "..." on a
    // force-split fragment, re-balanced code fences) are NOT removed here —
    // they're internal to the splitter, not this layer's decoration.
    const plainChunks = chunks.map((chunk, i) =>
      i === 0 && !isWebhookChannel ? stripDmPrefix(chunk, dmPrefix) : chunk
    );

    const chunkMessageIds: string[] = [];
    let claimedNoticeIds: string[] | undefined;
    let claimedModeEnded: { discordId: string; markers: ModeEndedMarkerRef[] } | undefined;

    try {
      const claimResult = this.resolvePresetNoticeClaim(options);
      claimedNoticeIds = claimResult.claimedNoticeIds;
      const endedClaim = this.resolveModeEndedClaim(options);
      claimedModeEnded = endedClaim.claimedMarkers;
      const footer = buildResponseFooter({
        ...claimResult.footerOptions,
        modeEnded:
          options.endedMode !== undefined
            ? endedClaim.modeEnded
            : claimResult.footerOptions.modeEnded,
      });
      appendFooterToChunks(chunks, footer);

      const sendOpts: ChunkedSendOptions = { chunks, personality, chunkMessageIds, ttsFiles };
      if (isWebhookChannel) {
        await this.sendViaWebhook(channel, sendOpts);
      } else {
        // Cast invariant: within TypingChannel (TextChannel | DMChannel |
        // NewsChannel | PublicThread | PrivateThread), reaching this branch
        // requires guildId === null AND not-instanceof-Text/News/Thread —
        // which leaves only DMChannel. If TypingChannel ever expands,
        // re-derive the membership rather than trusting this cast.
        await this.sendViaDM(channel as DMChannel, sendOpts);
      }
    } catch (error) {
      if (claimedNoticeIds !== undefined) {
        this.presetNoticeClaims.release(claimedNoticeIds);
      }
      if (claimedModeEnded !== undefined) {
        this.modeEndedClaims.release(claimedModeEnded.discordId, claimedModeEnded.markers);
      }
      throw toSendFailure(error, { chunkMessageIds, plainChunks, totalChunks: chunks.length });
    }

    if (claimedNoticeIds !== undefined) {
      void reportPresetNoticesShown(claimedNoticeIds);
    }
    if (claimedModeEnded !== undefined) {
      void reportModeEndedShown(claimedModeEnded.discordId, claimedModeEnded.markers);
    }

    logger.debug(
      {
        chunks: chunkMessageIds.length,
        isWebhook: isWebhookChannel,
        personalityName: personality.name,
      },
      'Response sent successfully'
    );

    return {
      chunkMessageIds,
      chunkCount: chunkMessageIds.length,
    };
  }

  /**
   * Claim `options.presetNoticeIds` when present, returning the claimed ids
   * and the footer options to render. A lost claim drops `presetNotices` so
   * the reply renders without them and skips the post-send ack; a reply with
   * no ids claims nothing and keeps its footer options unchanged.
   */
  private resolvePresetNoticeClaim(options: SendResponseOptions): {
    claimedNoticeIds: string[] | undefined;
    footerOptions: ResponseFooterOptions;
  } {
    const ids = options.presetNoticeIds;
    if (ids === undefined || ids.length === 0) {
      return { claimedNoticeIds: undefined, footerOptions: options };
    }
    if (this.presetNoticeClaims.claim(ids)) {
      return { claimedNoticeIds: [...ids], footerOptions: options };
    }
    return { claimedNoticeIds: undefined, footerOptions: omitPresetNotices(options) };
  }

  /**
   * Claim `options.endedMode` marker versions for `options.recipientUserId`
   * synchronously before sending so concurrent replies never show or ack the
   * same ended notice twice.
   */
  private resolveModeEndedClaim(options: SendResponseOptions): {
    claimedMarkers: { discordId: string; markers: ModeEndedMarkerRef[] } | undefined;
    modeEnded: ModeEndedFooterNotice | undefined;
  } {
    const ended = options.endedMode;
    const recipientUserId = options.recipientUserId;
    if (ended === undefined || recipientUserId === undefined || recipientUserId.length === 0) {
      return { claimedMarkers: undefined, modeEnded: undefined };
    }
    if (!this.modeEndedClaims.claim(recipientUserId, ended.ackMarkers)) {
      return { claimedMarkers: undefined, modeEnded: undefined };
    }
    const characterName =
      options.personality.displayName.length > 0
        ? options.personality.displayName
        : options.personality.name;
    return {
      claimedMarkers: { discordId: recipientUserId, markers: [...ended.ackMarkers] },
      modeEnded: toModeEndedFooterNotice(ended, characterName),
    };
  }

  /** Send via webhook (guild channels) */
  private async sendViaWebhook(
    channel: TextChannel | NewsChannel | ThreadChannel,
    opts: ChunkedSendOptions
  ): Promise<void> {
    const { chunks, personality, chunkMessageIds, ttsFiles } = opts;

    for (let i = 0; i < chunks.length; i++) {
      // Attach TTS audio to the last chunk (same placement as footer)
      const isLastChunk = i === chunks.length - 1;
      const files = isLastChunk ? ttsFiles : undefined;

      // `sendAsPersonality` returns a non-nullable Message and throws on
      // failure, so the id push is unconditional — identical to `sendViaDM`.
      // A failed chunk aborts the loop; `sendResponse`'s wrapping try/catch
      // converts the abort into a `PartialDeliveryError` carrying the ids
      // pushed so far (zero delivered chunks means the original error
      // propagates unchanged) — see `toSendFailure` and its tests in
      // `partialDelivery.test.ts`, plus the webhook partial-delivery cases in
      // `DiscordResponseSender.test.ts`.
      const sentMessage = await this.webhookManager.sendAsPersonality(
        channel,
        personality,
        chunks[i],
        files
      );

      chunkMessageIds.push(sentMessage.id);
      await redisService.storeWebhookMessage(sentMessage.id, personality.id);
    }
  }

  /** Send via DM (adds personality prefix) */
  private async sendViaDM(dmChannel: DMChannel, opts: ChunkedSendOptions): Promise<void> {
    const { chunks, personality, chunkMessageIds, ttsFiles } = opts;

    for (let i = 0; i < chunks.length; i++) {
      // Attach TTS audio to the last chunk
      const isLastChunk = i === chunks.length - 1;
      const files = isLastChunk ? ttsFiles : undefined;

      let sentMessage;
      try {
        sentMessage = await dmChannel.send({
          content: chunks[i],
          ...(files !== undefined && { files }),
        });
      } catch (error) {
        const classified = classifyDmError(error);
        if (classified.kind === 'permanent') {
          // Fire-and-forget: the failed reply path must not also wait on a
          // gateway round trip. Rethrow below preserves the caller's existing
          // failure handling unchanged.
          reportPersonaDmUndeliverable(dmChannel.recipientId, dmErrorCode(classified));
        }
        throw error;
      }

      chunkMessageIds.push(sentMessage.id);
      await redisService.storeWebhookMessage(sentMessage.id, personality.id);
    }
  }

  /** Fetch TTS audio files from Redis, if a key is provided. Sizing,
   *  over-size substitution and naming live in the shared
   *  `buildTtsAttachmentFile` (ttsAttachment.ts) — the reattach path for
   *  regenerated audio must produce byte-identical filename shapes.
   */
  private async fetchTTSFiles(
    ttsAudioKey: string | undefined,
    contentType: string | undefined,
    personalitySlug: string,
    clientId: string | undefined
  ): Promise<{ attachment: Buffer; name: string }[] | undefined> {
    if (ttsAudioKey === undefined) {
      return undefined;
    }
    const audioBuffer = await redisService.getTTSAudio(ttsAudioKey);
    if (audioBuffer === null) {
      logger.warn({ ttsAudioKey }, 'TTS audio expired or not found');
      return undefined;
    }
    logger.debug({ ttsAudioKey, audioSize: audioBuffer.length, contentType }, 'TTS audio fetched');
    return buildTtsAttachmentFile({
      audioBuffer,
      contentType,
      personalitySlug,
      clientId,
      ttsAudioKey,
    });
  }
}
