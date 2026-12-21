/**
 * Reference and mention extraction for MessageContextBuilder.
 *
 * Extracts referenced messages (from replies and message links) and resolves
 * @mentions to persona names for the AI context.
 */

import type { Message } from 'discord.js';
import { MessageRole } from '@tzurot/common-types/constants/message';
import { INTERVALS } from '@tzurot/common-types/constants/timing';
import { type ConversationMessage } from '@tzurot/common-types/types/conversationMessage';
import { type ReferencedMessage } from '@tzurot/common-types/types/schemas/message';
import {
  type RawMentionedChannel,
  type RawMentionedRole,
} from '@tzurot/common-types/types/schemas/rawEnvelope';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { MessageReferenceExtractor } from '../../handlers/MessageReferenceExtractor.js';
import { hasVoiceAttachments } from '../../utils/forwardedMessageUtils.js';
import type { MentionResolver } from '../MentionResolver.js';

const logger = createLogger('MessageContextBuilder');

/** Result of extracting references and resolving mentions */
export interface ReferencesAndMentionsResult {
  messageContent: string;
  /**
   * The trigger message as refetched after the embed-processing wait. Absent
   * when reference extraction was skipped (weigh-in mode).
   */
  refreshedMessage?: Message;
  /**
   * Raw-envelope fields: pre-enrichment reference snapshots plus the
   * guild-cache-resolved channel and role mention data the worker needs to
   * re-run content rewriting.
   */
  rawReferencedMessages?: ReferencedMessage[];
  rawMentionedChannels?: RawMentionedChannel[];
  rawMentionedRoles?: RawMentionedRole[];
}

/** Options for reference extraction */
interface ExtractReferencesOptions {
  mentionResolver: MentionResolver;
  message: Message;
  content: string;
  history: ConversationMessage[];
  isWeighInMode?: boolean;
  /** Maximum number of references to extract. Shares budget with maxMessages. */
  maxReferences: number;
  /** BLOCK-mode denylist predicate (same one the live channel fetch uses). */
  isBlockDenied?: (discordUserId: string) => boolean;
}

/**
 * Extract referenced messages and resolve mentions.
 */

export async function extractReferencesAndMentions(
  opts: ExtractReferencesOptions
): Promise<ReferencesAndMentionsResult> {
  const {
    mentionResolver,
    message,
    content,
    history,
    isWeighInMode = false,
    maxReferences,
    isBlockDenied,
  } = opts;
  // In weigh-in mode, the anchor message is the latest channel message (not from the invoking user).
  // Its reply references are irrelevant to the weigh-in prompt — skip extraction entirely.
  if (isWeighInMode) {
    return {
      messageContent: content,
    };
  }

  const conversationHistoryMessageIds = history
    .flatMap(msg => msg.discordMessageId ?? [])
    .filter((id): id is string => id !== undefined && id !== null);
  const conversationHistoryTimestamps = history.map(msg => msg.createdAt);

  logVoiceReplyDiagnostics(message, content, history);

  // Extract referenced messages
  logger.debug('Extracting referenced messages with deduplication');
  const referenceExtractor = new MessageReferenceExtractor({
    maxReferences,
    embedProcessingDelayMs: INTERVALS.EMBED_PROCESSING_DELAY,
    conversationHistoryMessageIds,
    conversationHistoryTimestamps,
    isBlockDenied,
  });

  const { updatedContent, rawReferences, refreshedMessage } =
    await referenceExtractor.extractReferencesWithReplacement(message, content);

  if (rawReferences.length > 0) {
    logger.info(
      {
        count: rawReferences.length,
        referenceNumbers: rawReferences.map(r => r.referenceNumber),
      },
      'Extracted referenced messages (after deduplication)'
    );
  }

  // Adopt the link-replaced content. updatedContent is `content` (the snapshot
  // text for forwards) with Discord links rewritten to [Reference N], so this no
  // longer clobbers authoritative content with empty top-level message text.
  let messageContent = updatedContent;

  // Resolve channel/role mentions (guild-cache). User mentions are left raw —
  // the worker re-derives user→persona rewriting from the envelope.
  const mentionResult = mentionResolver.resolveAllMentions(messageContent, message.guild);

  messageContent = mentionResult.processedContent;

  const rawEnvelopeFields = captureRawEnvelopeFields(rawReferences, mentionResult);

  return {
    messageContent,
    refreshedMessage,
    ...rawEnvelopeFields,
  };
}

/** Voice-message-reply dedup diagnostics (debug-only). */
function logVoiceReplyDiagnostics(
  message: Message,
  content: string,
  history: ConversationMessage[]
): void {
  // Forward-aware: a forwarded voice message keeps its audio in the snapshot,
  // not message.attachments — hasVoiceAttachments walks both.
  const hasVoiceAttachment = hasVoiceAttachments(message);
  if (!hasVoiceAttachment) {
    return;
  }
  const mostRecentAssistant = history.filter(m => m.role === MessageRole.Assistant).slice(-1)[0];
  const mostRecentAssistantIds = mostRecentAssistant?.discordMessageId ?? [];

  logger.debug(
    {
      isReply: message.reference !== null,
      replyToMessageId: message.reference?.messageId,
      messageContent: content ?? '(empty - voice only)',
      historyCount: history.length,
      replyMatchesRecentAssistant: mostRecentAssistantIds.includes(
        message.reference?.messageId ?? ''
      ),
    },
    '[MessageContextBuilder] Processing voice message reply - deduplication data'
  );
}

/**
 * Raw-envelope capture: the mention resolver already produced the
 * guild-cache-pure channel/role data — reuse it rather than re-scanning.
 */
type RawEnvelopeFields = Pick<
  ReferencesAndMentionsResult,
  'rawReferencedMessages' | 'rawMentionedChannels' | 'rawMentionedRoles'
>;

function captureRawEnvelopeFields(
  rawReferences: ReferencedMessage[],
  mentionResult: Awaited<ReturnType<MentionResolver['resolveAllMentions']>>
): RawEnvelopeFields {
  return {
    // Always an array here — extraction ran. ABSENT on the wire means
    // extraction was skipped entirely (the weigh-in early return above never
    // reaches this function), so `[]` and absent stay distinct signals.
    rawReferencedMessages: rawReferences,
    rawMentionedChannels: mentionResult.mentionedChannels.map(ch => ({
      channelId: ch.channelId,
      channelName: ch.channelName,
      topic: ch.topic,
      guildId: ch.guildId,
    })),
    rawMentionedRoles: mentionResult.mentionedRoles.map(r => ({
      roleId: r.roleId,
      roleName: r.roleName,
      mentionable: r.mentionable,
    })),
  };
}
