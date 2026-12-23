/* eslint-disable complexity, max-depth -- Inherent complexity from handling multiple content types (attachments, embeds, voice, forwarded) */
/**
 * Message Content Builder
 *
 * Builds comprehensive text content from Discord messages, including
 * attachments, embeds, and voice transcripts.
 *
 * IMPORTANT: This is the SINGLE SOURCE OF TRUTH for extracting content from Discord messages.
 * Both main message handling and extended context MUST use this utility to ensure consistency.
 *
 * Used by:
 * - DiscordChannelFetcher (extended context messages) — content + carriers
 * - HistoryLinkResolver (inline link resolution) — content + attachments
 * - ConversationPersistence — `embedsXml` only, never `content`
 * - MessageContextBuilder — `attachments` only, never `content`
 *
 * This utility handles:
 * - Regular message content
 * - Forwarded message snapshots (content, attachments, embeds)
 * - Voice message transcripts
 * - Embed parsing
 * - Attachment extraction (from message AND from forwarded snapshots)
 *
 * @see SnapshotFormatter - Uses similar logic for referenced message formatting
 *      If adding features here, consider if SnapshotFormatter needs the same updates.
 */

import type { Message } from 'discord.js';
import { type AttachmentMetadata } from '@tzurot/common-types/types/schemas/discord';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { extractAttachments } from './attachmentExtractor.js';
import { extractEmbedImages } from './embedImageExtractor.js';
import { extractStickerImages } from './stickerAttachments.js';
import { EmbedParser } from './EmbedParser.js';
import { describeStickersAndPoll, hasStickerOrPoll } from './stickerPollDescriptions.js';
import { hasVoiceMessageFlag } from './voiceAttachment.js';
import { describeMemberJoin } from './memberJoinDescription.js';
import {
  isForwardedMessage,
  hasForwardedSnapshots,
  getSnapshots,
  extractForwardedAttachments,
  extractForwardedContentForPrompt,
} from './forwardedMessageUtils.js';

const logger = createLogger('MessageContentBuilder');

/**
 * Result of processing voice attachments
 */
interface VoiceProcessingResult {
  /** Whether any voice message was found */
  hasVoiceMessage: boolean;
  /** Retrieved voice transcripts */
  voiceTranscripts: string[];
  /** Attachments that are not voice messages (or voice without transcript) */
  nonVoiceAttachments: AttachmentMetadata[];
}

/**
 * Options for processing voice attachments
 */
interface VoiceProcessingOptions {
  /** The message ID (used for regular voice messages) */
  messageId: string;
  /** The original message ID for forwarded messages */
  originalMessageId: string | undefined;
  /** Attachments from forwarded message snapshots */
  snapshotAttachments: AttachmentMetadata[];
  /** Regular message attachments (may be undefined if none) */
  regularAttachments: AttachmentMetadata[] | undefined;
  /** Images extracted from embeds (may be undefined if none) */
  embedImages: AttachmentMetadata[] | undefined;
  /** Whether this is a forwarded message */
  isForwarded: boolean;
  /** Optional transcript retriever function */
  getTranscript?: (discordMessageId: string, attachmentUrl: string) => Promise<string | null>;
}

/**
 * Process attachments to extract voice transcripts and categorize attachments
 *
 * Handles both forwarded voice messages (using original message ID for DB lookup)
 * and regular voice messages (using message ID).
 *
 * @param options - Voice processing options
 * @returns Voice processing result with transcripts and categorized attachments
 */
// eslint-disable-next-line sonarjs/cognitive-complexity -- Classifies attachments into voice/non-voice, resolves transcripts via cache or API, handles snapshot vs regular voice messages
async function processVoiceAttachments(
  options: VoiceProcessingOptions
): Promise<VoiceProcessingResult> {
  const {
    messageId,
    originalMessageId,
    snapshotAttachments,
    regularAttachments,
    embedImages,
    isForwarded,
    getTranscript,
  } = options;
  let hasVoiceMessage = false;
  const voiceTranscripts: string[] = [];
  const nonVoiceAttachments: AttachmentMetadata[] = [];

  // Process forwarded voice messages first
  // Use the FORWARDING message's ID for DB lookup (not the original message ID)
  // because that's what VoiceTranscriptionService stored the transcript under
  if (isForwarded && snapshotAttachments.length > 0 && getTranscript !== undefined) {
    for (const attachment of snapshotAttachments) {
      if (attachment.isVoiceMessage === true) {
        hasVoiceMessage = true;

        // Use forwarding message ID - transcript was stored under this ID when originally processed
        // The original message may be from a different server and never in our DB
        const transcript = await getTranscript(messageId, attachment.url);
        if (transcript !== null && transcript.length > 0) {
          voiceTranscripts.push(transcript);
          continue;
        }

        // No transcript available
        nonVoiceAttachments.push(attachment);
        logger.debug(
          { messageId, originalMessageId, duration: attachment.duration },
          'Forwarded voice message without transcript'
        );
      } else {
        nonVoiceAttachments.push(attachment);
      }
    }
  } else {
    // Non-forwarded: add snapshot attachments directly to non-voice list
    nonVoiceAttachments.push(...snapshotAttachments);
  }

  // Process regular attachments (direct message voice messages)
  if (regularAttachments && regularAttachments.length > 0) {
    for (const attachment of regularAttachments) {
      if (attachment.isVoiceMessage === true) {
        hasVoiceMessage = true;

        // Try to get transcript if retriever is provided
        if (getTranscript !== undefined) {
          const transcript = await getTranscript(messageId, attachment.url);
          if (transcript !== null && transcript.length > 0) {
            voiceTranscripts.push(transcript);
            continue;
          }
        }

        // No transcript available - include in non-voice attachments
        nonVoiceAttachments.push(attachment);
        logger.debug(
          { messageId, duration: attachment.duration },
          'Voice message without transcript'
        );
      } else {
        nonVoiceAttachments.push(attachment);
      }
    }
  }

  // Add embed images to non-voice attachments
  if (embedImages && embedImages.length > 0) {
    nonVoiceAttachments.push(...embedImages);
  }

  return { hasVoiceMessage, voiceTranscripts, nonVoiceAttachments };
}

/**
 * Options for building message content
 */
interface BuildContentOptions {
  /** Whether to include embed text in content */
  includeEmbeds?: boolean;
  /** Whether to include attachment descriptions in content */
  includeAttachments?: boolean;
  /** Optional async transcript retriever for voice messages */
  getTranscript?: (discordMessageId: string, attachmentUrl: string) => Promise<string | null>;
}

/**
 * Result of building message content
 */
interface BuildContentResult {
  /** The plain text content (message text, NO markdown prefixes like [Forwarded message]:) */
  content: string;
  /** Extracted attachment metadata (for vision processing) */
  attachments: AttachmentMetadata[];
  /** Whether the message contains a voice message */
  hasVoiceMessage: boolean;
  /** Whether the message is a forwarded message */
  isForwarded: boolean;
  /** Voice transcripts (separate for structured XML formatting) */
  voiceTranscripts?: string[];
  /** Embed XML strings (already formatted by EmbedParser, for <embeds> section) */
  embedsXml?: string[];
}

/**
 * Build comprehensive text content from a Discord message
 *
 * This function consolidates all message content sources:
 * - Message text content
 * - Attachment descriptions
 * - Embed content
 * - Voice message transcripts (if retriever provided)
 * - Forwarded message content
 *
 * @param message - Discord message
 * @param options - Build options
 * @returns Comprehensive content and metadata
 */
// eslint-disable-next-line sonarjs/cognitive-complexity -- Assembles content from text, embeds, attachments, forwarded messages, and voice transcripts with conditional metadata fields
export async function buildMessageContent(
  message: Message,
  options: BuildContentOptions = {}
): Promise<BuildContentResult> {
  const { includeEmbeds = true, includeAttachments = true, getTranscript } = options;

  const contentParts: string[] = [];
  let isForwarded = false;

  // Collect attachments from forwarded message snapshots
  const snapshotAttachments: AttachmentMetadata[] = [];

  // Collect embeds separately (for structured XML formatting, not markdown mess)
  const embedsXml: string[] = [];

  // Check if this is a forwarded message (using centralized utility)
  if (isForwardedMessage(message)) {
    isForwarded = true;

    // Extract content from forwarded message (handles missing snapshots gracefully)
    const forwardedTextContent = extractForwardedContentForPrompt(message);
    if (forwardedTextContent.length > 0) {
      contentParts.push(forwardedTextContent);
    }

    // Extract attachments from forwarded message snapshots
    // Uses centralized utility that handles all snapshot attachment extraction
    if (hasForwardedSnapshots(message)) {
      try {
        const forwardedAttachments = extractForwardedAttachments(message);
        snapshotAttachments.push(...forwardedAttachments);
      } catch (error) {
        logger.warn({ messageId: message.id, error }, 'Failed to extract forwarded attachments');
      }

      // Process snapshot embeds - collect as XML for structured formatting
      const snapshots = getSnapshots(message);
      if (includeEmbeds && snapshots !== undefined) {
        for (const [snapshotIndex, snapshot] of Array.from(snapshots.values()).entries()) {
          if (snapshot.embeds !== undefined && snapshot.embeds.length > 0) {
            for (let index = 0; index < snapshot.embeds.length; index++) {
              const embed = snapshot.embeds[index];
              // A message snapshot is constructed as a full Message (discord.js Message.js,
              // message_snapshots → channel.messages._add), so its embeds are Embed instances
              // and toJSON() is always present — the same assumption extractEmbedImages makes.
              const apiEmbed = embed.toJSON();
              embedsXml.push(
                EmbedParser.formatEmbedElement(apiEmbed, index, snapshot.embeds.length, {
                  scope: { snapshotIndex },
                })
              );
            }
          }
        }
      }
    }
  }

  // Add main message content
  if (message.content) {
    contentParts.push(message.content);
  }

  // Stickers and polls carry no text of their own, so without these lines a
  // sticker-only or poll-only message is indistinguishable from an empty one —
  // and convertMessage's hasProcessableContent gate drops it from context
  // entirely. Rendering them into content also persists them with the history
  // row (no metadata plumbing needed).
  contentParts.push(...describeStickersAndPoll(message));

  // A member join has no text either; this line is its whole content.
  const joinLine = describeMemberJoin(message);
  if (joinLine.length > 0) {
    contentParts.push(joinLine);
  }

  // Extract and combine attachments from all sources:
  // 1. Forwarded message snapshot attachments (extracted above)
  // 2. Regular attachments on the main message
  // 3. Embed images from main message embeds
  // 4. Rasterizable stickers as synthetic attachments — so the vision path can
  //    describe what the sticker actually depicts. The `[Stickers: …]` line
  //    pushed above still names every sticker regardless; these two are
  //    complementary, not alternatives (see stickerPollDescriptions.ts).
  const regularAttachments = extractAttachments(message.attachments, {
    messageIsVoice: hasVoiceMessageFlag(message),
  });
  const embedImages = extractEmbedImages(message.embeds);
  const stickerImages = extractStickerImages(message);
  const allAttachments: AttachmentMetadata[] = [
    ...snapshotAttachments,
    ...(regularAttachments ?? []),
    ...(embedImages ?? []),
    ...(stickerImages ?? []),
  ];

  // Process voice messages and categorize attachments
  // Voice transcripts are collected separately for structured XML formatting
  //
  // `stickerImages` is deliberately NOT passed: this pass exists to split voice
  // from non-voice and to build the `[Attachments: …]` text line, and a sticker
  // is neither. Listing it there would print `[Attachments: image/png: Yipee!]`
  // directly beneath the `[Stickers: Yipee!]` line that already named it. The
  // stickers still reach ai-worker via `allAttachments` above — which is the
  // field that carries them to the vision path.
  const { hasVoiceMessage, voiceTranscripts, nonVoiceAttachments } = await processVoiceAttachments({
    messageId: message.id,
    originalMessageId: message.reference?.messageId,
    snapshotAttachments,
    regularAttachments,
    embedImages,
    isForwarded,
    getTranscript,
  });

  // Voice transcripts are returned separately - no [Voice transcript]: prefix
  // The XML formatter will add proper <voice_transcripts> section

  // Add attachment descriptions for non-voice attachments
  if (includeAttachments && nonVoiceAttachments.length > 0) {
    const attachmentDescriptions = nonVoiceAttachments.map(a => {
      const type = a.contentType ?? 'file';
      const name = a.name ?? 'attachment';
      return `[${type}: ${name}]`;
    });
    contentParts.push(`[Attachments: ${attachmentDescriptions.join(', ')}]`);
  }

  // Process main message embeds - collect as XML for structured formatting
  if (includeEmbeds && message.embeds !== undefined && message.embeds.length > 0) {
    for (let index = 0; index < message.embeds.length; index++) {
      const embed = message.embeds[index];
      embedsXml.push(
        EmbedParser.formatEmbedElement(embed.toJSON(), index, message.embeds.length, {
          messageId: message.id,
        })
      );
    }
  }

  const content = contentParts.join('\n\n');

  return {
    content,
    attachments: allAttachments,
    hasVoiceMessage,
    isForwarded,
    // Return voice transcripts and embeds separately for structured XML formatting
    voiceTranscripts: voiceTranscripts.length > 0 ? voiceTranscripts : undefined,
    embedsXml: embedsXml.length > 0 ? embedsXml : undefined,
  };
}

/**
 * Format attachment metadata as a text description
 *
 * @param attachments - Attachment metadata array
 * @returns Formatted attachment description string
 */
export function formatAttachmentDescription(attachments: AttachmentMetadata[] | undefined): string {
  if (!attachments || attachments.length === 0) {
    return '';
  }

  const descriptions = attachments.map(a => {
    const type = a.contentType ?? 'file';
    const name = a.name ?? 'attachment';
    if (a.isVoiceMessage === true) {
      const duration =
        a.duration !== undefined && a.duration !== null && a.duration > 0
          ? ` (${Math.round(a.duration)}s)`
          : '';
      return `[voice message: ${name}${duration}]`;
    }
    return `[${type}: ${name}]`;
  });

  return `[Attachments: ${descriptions.join(', ')}]`;
}

/**
 * Check if a message has meaningful content (text, attachments, embeds, or is forwarded)
 *
 * Forwarded messages are always considered to have content, even if messageSnapshots
 * is empty (which can happen due to Discord API limitations or permissions).
 * The actual content extraction happens later in buildMessageContent.
 *
 * Uses centralized isForwardedMessage from forwardedMessageUtils.ts
 *
 * @param message - Discord message
 * @returns True if message has content
 */
export function hasMessageContent(message: Message): boolean {
  // Forwarded messages always have content (even if snapshots are empty)
  // This prevents filtering out forwarded images/voice where Discord may not populate snapshots
  // Uses centralized utility for consistency across codebase

  return (
    (message.content !== undefined && message.content.length > 0) ||
    message.attachments.size > 0 ||
    (message.embeds !== undefined && message.embeds.length > 0) ||
    (message.messageSnapshots !== undefined && message.messageSnapshots.size > 0) ||
    isForwardedMessage(message) ||
    // Stickers and polls ARE the content of a message that carries nothing
    // else. This predicate runs as the extended-context pre-filter, BEFORE
    // buildMessageContent, so omitting them here drops the message before it
    // can ever be described — the earlier of the two gates wins.
    hasStickerOrPoll(message) ||
    // Same for a member join, which carries no text at all.
    describeMemberJoin(message).length > 0
  );
}
