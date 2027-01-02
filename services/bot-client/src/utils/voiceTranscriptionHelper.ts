/**
 * Shared channel-agnostic voice transcription helpers.
 *
 * Used by both `VoiceTranscriptionService` (channel/DM auto-transcription on
 * `messageCreate`) and the user-installable `"Transcribe Voice Message"`
 * context-menu command (`commands/transcribeVoiceMessage.ts`).
 */

import type { Message, MessageFlagsBitField } from 'discord.js';
import {
  FOOTER_TRANSCRIPT_PREFIX,
  type FooterStyle,
} from '@tzurot/common-types/constants/footerVocabulary';
import { CONTENT_TYPES } from '@tzurot/common-types/constants/media';
import {
  sttProviderDisplayName,
  sttProviderInfoUrl,
  type SttProvider,
} from '@tzurot/common-types/types/sttProvider';
import {
  isSttRateLimitError,
  isSttUnavailableError,
  isTimeoutError,
  isTooLargeError,
  isTooLongError,
  isUnsupportedFormatError,
} from '@tzurot/common-types/utils/errors';
import { attachmentUrlShape } from '@tzurot/common-types/utils/logContentPreview';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { voiceTranscriptCache } from '../redis.js';
import { classifyBotAudio } from './botAudioClassifier.js';
import { getSnapshots, hasForwardedSnapshots } from './forwardedMessageUtils.js';
import { transcribe } from './gatewayServiceCalls.js';
import { hasVoiceMessageFlag, isVoiceAttachment } from './voiceAttachment.js';

const logger = createLogger('voiceTranscriptionHelper');

/** Attachment info for transcription. */
export interface TranscriptionAttachment {
  url: string;
  // Canonical cache-key field — matches `AttachmentMetadata.originalUrl` used by ai-worker's `lookupCachedTranscript`. Equals `url` at construction time (no bot-client pipeline transforms).
  originalUrl: string;
  contentType: string;
  name: string;
  size: number;
  isVoiceMessage: boolean;
  duration: number | undefined;
  waveform: string | undefined;
}

export interface VoiceSnapshotAttachmentLike {
  url: string;
  contentType?: string | null;
  name?: string | null;
  size: number;
  duration?: number | null;
  waveform?: string | null;
}

export interface VoiceSnapshotLike {
  attachments?: ReadonlyMap<string, VoiceSnapshotAttachmentLike> | null;
  readonly flags?: Readonly<MessageFlagsBitField> | null;
}

/**
 * Structural message shape accepted by {@link resolveVoiceTranscriptionAttachments},
 * compatible with both `Message` and `MessageContextMenuCommandInteraction['targetMessage']`.
 */
export interface VoiceMessageTargetLike extends VoiceSnapshotLike {
  reference?: Message['reference'];
  messageSnapshots?: Message['messageSnapshots'];
}

/**
 * Extract audio attachments from a message or forwarded message snapshot.
 */
export function extractAudioFromSnapshot(snapshot: VoiceSnapshotLike): TranscriptionAttachment[] {
  if (!snapshot.attachments || snapshot.attachments.size === 0) {
    return [];
  }

  const context = { messageIsVoice: hasVoiceMessageFlag(snapshot) };

  return Array.from(snapshot.attachments.values())
    .filter(attachment => isVoiceAttachment(attachment, context))
    .map(attachment => ({
      url: attachment.url,
      originalUrl: attachment.url,
      contentType:
        attachment.contentType !== null &&
        attachment.contentType !== undefined &&
        attachment.contentType.length > 0
          ? attachment.contentType
          : CONTENT_TYPES.BINARY,
      name: attachment.name ?? 'voice-message.ogg',
      size: attachment.size,
      // Routed through the shared predicate so no duration-only copy drifts.
      isVoiceMessage: isVoiceAttachment(attachment, context),
      duration: attachment.duration ?? undefined,
      waveform: attachment.waveform ?? undefined,
    }));
}

/**
 * Resolve voice attachments from a message, checking direct attachments first
 * and falling back to forwarded-message snapshots. Returns an empty array when
 * neither path has voice audio.
 */
export function resolveVoiceTranscriptionAttachments(
  message: VoiceMessageTargetLike
): TranscriptionAttachment[] {
  const direct = extractAudioFromSnapshot({
    attachments: message.attachments,
    flags: message.flags,
  });
  if (direct.length > 0) {
    return direct;
  }

  if (!hasForwardedSnapshots(message)) {
    return [];
  }

  const snapshots = getSnapshots(message);
  if (snapshots === undefined) {
    return [];
  }

  for (const snapshot of snapshots.values()) {
    const snapshotAttachments = extractAudioFromSnapshot(snapshot);
    if (snapshotAttachments.length > 0) {
      logger.debug('Found audio in forwarded message snapshot');
      return snapshotAttachments;
    }
  }

  return [];
}

/**
 * Synchronous classifier: returns personality slugs when ALL attachments came
 * from this bot's own TTS output, or `null` otherwise.
 *
 * Mixed-authorship handling: returns `null` when any attachment is not
 * bot-authored so human-authored audio is still transcribed.
 */
export function classifyOwnBotVoiceAudio(
  attachments: TranscriptionAttachment[],
  clientUserId: string | undefined
): string[] | null {
  if (clientUserId === undefined || attachments.length === 0) {
    return null;
  }
  const slugs: string[] = [];
  for (const attachment of attachments) {
    const classification = classifyBotAudio(attachment.name, clientUserId);
    if (!classification.isOwnBotAudio) {
      return null;
    }
    if (classification.personalitySlug !== undefined) {
      slugs.push(classification.personalitySlug);
    }
  }
  return slugs;
}

/**
 * Map a transcription failure to its user-facing reply.
 */
export function classifyTranscriptionErrorMessage(error: unknown): string {
  if (isTimeoutError(error)) {
    return 'Sorry, transcription is taking too long — the voice service may be starting up. Please try again in a moment.';
  }
  if (isTooLongError(error)) {
    return 'Sorry, that voice message is too long to transcribe. Please try sending a shorter one.';
  }
  if (isTooLargeError(error)) {
    return 'Sorry, that voice message file is too large to transcribe.';
  }
  if (isUnsupportedFormatError(error)) {
    return "Sorry, I couldn't read that audio format. Please try again with a WAV, MP3, OGG, or FLAC file.";
  }
  if (isSttUnavailableError(error)) {
    return 'Sorry, the voice service is temporarily unavailable — it was retried several times without luck. Please try again shortly.';
  }
  if (isSttRateLimitError(error)) {
    return "Sorry, you've hit the hourly limit for free voice transcription. Try again in a little while, or connect your own Mistral or ElevenLabs key with /settings apikey set.";
  }
  return "Sorry, I couldn't transcribe that voice message.";
}

/**
 * Format the `-# via [Provider](<url>)` attribution subtext line for a
 * transcript. Returns `null` when no provider is known or `footerStyle === 'off'`.
 */
export function formatProviderAttribution(
  provider: SttProvider | undefined,
  footerStyle: FooterStyle | undefined
): string | null {
  if (provider === undefined) {
    return null;
  }
  if (footerStyle === 'off') {
    return null;
  }
  const name = sttProviderDisplayName(provider);
  const url = sttProviderInfoUrl(provider);
  return `-# ${FOOTER_TRANSCRIPT_PREFIX} [${name}](<${url}>)`;
}

export interface FormattedTranscriptReply {
  content: string;
  overflow: boolean;
}

/**
 * Format a context-menu transcript reply (inline when within `maxLength`,
 * otherwise an attachment summary preserving the provider attribution).
 */
export function formatTranscriptReplyContent(
  transcript: string,
  attribution: string | null,
  maxLength: number
): FormattedTranscriptReply {
  const inlineContent = attribution !== null ? `${transcript}\n${attribution}` : transcript;
  if (inlineContent.length <= maxLength) {
    return { content: inlineContent, overflow: false };
  }
  const summary = `Transcript attached (${transcript.length} characters — too long to post inline).`;
  return {
    content: attribution !== null ? `${summary}\n${attribution}` : summary,
    overflow: true,
  };
}

export interface TranscribeVoiceAttachmentsOptions {
  userId: string;
  channelId?: string;
  checkCacheFirst?: boolean;
  enforceQuota?: boolean;
  bypassCache?: boolean;
  targetMessageId?: string;
}

export interface TranscribeVoiceAttachmentsResult {
  content: string;
  provider: SttProvider | undefined;
  sttEngine: string | undefined;
  sttVersion: string | undefined;
  footerStyle: FooterStyle | undefined;
  fromCache: boolean;
}

/**
 * Transcribe resolved voice attachments through the gateway, with optional
 * Redis cache short-circuit and post-transcription cache write.
 */
export async function transcribeVoiceAttachments(
  attachments: TranscriptionAttachment[],
  options: TranscribeVoiceAttachmentsOptions
): Promise<TranscribeVoiceAttachmentsResult> {
  const firstAttachment = attachments[0];

  if (options.checkCacheFirst === true && firstAttachment !== undefined) {
    const cached = await voiceTranscriptCache.get(firstAttachment.originalUrl);
    if (cached !== null && cached.length > 0) {
      return {
        content: cached,
        provider: undefined,
        sttEngine: undefined,
        sttVersion: undefined,
        footerStyle: undefined,
        fromCache: true,
      };
    }
  }

  const callOptions = {
    ...(options.enforceQuota === true && { enforceQuota: true }),
    ...(options.bypassCache === true && { bypassCache: true }),
    ...(options.targetMessageId !== undefined && { targetMessageId: options.targetMessageId }),
  };
  const response =
    Object.keys(callOptions).length > 0
      ? await transcribe(attachments, options.userId, options.channelId, callOptions)
      : await transcribe(attachments, options.userId, options.channelId);

  if (!response?.content || response.content.trim().length === 0) {
    throw new Error('No transcript returned from transcription service');
  }

  if (firstAttachment !== undefined) {
    await voiceTranscriptCache.store(firstAttachment.originalUrl, response.content);
    logger.debug(
      { urlShape: attachmentUrlShape(firstAttachment.url) },
      'Cached transcript for attachment'
    );
  }

  return {
    content: response.content,
    provider: response.provider,
    sttEngine: response.sttEngine,
    sttVersion: response.sttVersion,
    footerStyle: response.footerStyle,
    fromCache: false,
  };
}
