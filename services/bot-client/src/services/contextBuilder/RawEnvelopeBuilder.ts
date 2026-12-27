/**
 * Raw assembly envelope construction.
 *
 * bot-client attaches these raw Discord-origin assembly inputs to every job;
 * ai-worker's ContextAssembler re-derives the whole message context from them.
 * Everything here is Discord-origin or pure mapping — no DB.
 *
 * This module's output IS the thin-envelope payload: the re-derivable assembled
 * fields don't ship, so this is the job's sole context source.
 */

import type { Message } from 'discord.js';
import { type ConversationMessage } from '@tzurot/common-types/types/conversationMessage';
import {
  type AttachmentMetadata,
  type GuildMemberInfo,
} from '@tzurot/common-types/types/schemas/discord';
import {
  type apiConversationMessageSchema,
  type ReferencedMessage,
} from '@tzurot/common-types/types/schemas/message';
import {
  type RawAssemblyInputs,
  type RawDiscordUser,
  type RawMentionedChannel,
  type RawMentionedRole,
} from '@tzurot/common-types/types/schemas/rawEnvelope';
import type { z } from 'zod';
import type { ExtendedContextUser, FetchResult } from '../channelFetcher/types.js';
import { VoiceMessageProcessor } from '../../processors/VoiceMessageProcessor.js';
import {
  getEffectiveContentForPrompt,
  getFirstSnapshot,
  isForwardedMessage,
} from '../../utils/forwardedMessageUtils.js';
import { withStickerAndPollDescriptions } from '../../utils/stickerPollDescriptions.js';
import { buildKnownChannelEnvironments } from '../CrossChannelHistoryFetcher.js';

/** The pre-resolution extended-context snapshot threaded out of the fetch. */
export interface RawExtendedContextSnapshot {
  messages: ConversationMessage[];
  extendedContextUsers: ExtendedContextUser[];
  reactorUsers: ExtendedContextUser[];
  /** Pre-remap guild info, still keyed `discord:<authorId>`. */
  participantGuildInfo?: Record<string, GuildMemberInfo>;
  /** Uncapped extended-context image list (each carries sourceDiscordMessageId). */
  imageAttachments?: AttachmentMetadata[];
  /** Extended-context voice attachments the bot couldn't transcribe at fetch time
   * (each carries sourceDiscordMessageId); the worker re-resolves them. */
  voiceAttachments?: AttachmentMetadata[];
}

/**
 * Capture the raw extended-context snapshot from a fetch result. Must be
 * called BEFORE resolveExtendedContextPersonaIds, which mutates the fetched
 * messages in place (placeholder personaIds → UUIDs) AND remaps the
 * participantGuildInfo keys — the worker-side assembler needs the
 * pre-resolution shape to re-run its own batch upsert + persona resolution.
 */
export function captureRawExtendedContext(
  fetchResult: Pick<
    FetchResult,
    | 'messages'
    | 'extendedContextUsers'
    | 'reactorUsers'
    | 'participantGuildInfo'
    | 'imageAttachments'
    | 'voiceAttachments'
  >
): RawExtendedContextSnapshot {
  return {
    // Messages are deep-cloned because resolveExtendedContextPersonaIds
    // rewrites msg.personaId in place; the guild map is deep-cloned because
    // the same resolution remaps its keys in place. The user and attachment
    // arrays only need shallow copies — resolution reads them but never
    // mutates the objects. If that ever changes, upgrade to structuredClone.
    messages: structuredClone(fetchResult.messages),
    extendedContextUsers: [...(fetchResult.extendedContextUsers ?? [])],
    reactorUsers: [...(fetchResult.reactorUsers ?? [])],
    participantGuildInfo:
      fetchResult.participantGuildInfo !== undefined
        ? structuredClone(fetchResult.participantGuildInfo)
        : undefined,
    imageAttachments:
      fetchResult.imageAttachments !== undefined ? [...fetchResult.imageAttachments] : undefined,
    voiceAttachments:
      fetchResult.voiceAttachments !== undefined ? [...fetchResult.voiceAttachments] : undefined,
  };
}

/** Map a locally-observed Discord user to the raw-envelope wire shape. */
export function toRawDiscordUser(u: ExtendedContextUser): RawDiscordUser {
  return {
    discordId: u.discordId,
    username: u.username,
    displayName: u.displayName ?? u.username,
    ...(u.isBot && { isBot: true }),
  };
}

/**
 * The wire (API) serialization of a ConversationMessage — derived from the
 * schema so the type cannot drift from what the worker validates against.
 */
export type ApiConversationMessage = z.infer<typeof apiConversationMessageSchema>;

/**
 * Serialize a ConversationMessage to the wire (API) shape. Shared by the
 * assembled conversationHistory and the raw-envelope extended-context
 * snapshot so the two serializations cannot drift.
 */
export function toApiConversationMessage(msg: ConversationMessage): ApiConversationMessage {
  return {
    id: msg.id,
    role: msg.role,
    content: msg.content,
    tokenCount: msg.tokenCount, // Pre-computed with tiktoken at message save time
    createdAt: msg.createdAt.toISOString(),
    isForwarded: msg.isForwarded, // For XML attribute (forwarded="true")
    personaId: msg.personaId,
    personaName: msg.personaName,
    discordUsername: msg.discordUsername, // For collision detection in prompt building
    discordMessageId: msg.discordMessageId, // For quote deduplication in prompt building
    // AI personality info for multi-AI channel attribution
    // Allows correct attribution when multiple AI personalities respond in the same channel
    personalityId: msg.personalityId,
    personalityName: msg.personalityName,
    messageMetadata: msg.messageMetadata,
  };
}

/**
 * The envelope's user-mention targets, from BOTH mention sources.
 *
 * A native forward's wrapper message carries an empty mention collection —
 * Discord parses the mentions onto the SNAPSHOT instead (observed on a live
 * forward: one mentioned user on the snapshot, none on the wrapper). Reading
 * only the wrapper therefore ships no targets for a forward, and the worker
 * leaves every `<@id>` in the forwarded text unrewritten.
 *
 * The two sources MERGE rather than one replacing the other — a robustness
 * choice for Discord's field-population asymmetry, not a claim that wrapper
 * mention targets are always reachable: a forward's wrapper COMMENT text never
 * reaches rawMessageContent (the snapshot's content wins), so a wrapper-only
 * target is rewritten only where its id also appears in the shipped text;
 * extra entries are inert in the worker's id-keyed lookup. First-seen wins,
 * so the wrapper takes a tie — the two entries describe the same user id
 * anyway.
 *
 * `mentions` is optional-chained despite being typed non-nullable: that
 * declaration is discord.js's keep-list, not a statement about what the
 * gateway actually populates on the wire.
 */
function collectRawMentionedUsers(message: Message): RawDiscordUser[] | undefined {
  // eslint-disable-next-line no-restricted-syntax -- deliberate wrapper-side read, merged below with the forward snapshot's own mentions rather than standing in for them
  const wrapperUsers = message.mentions.users;
  const snapshotUsers = isForwardedMessage(message)
    ? getFirstSnapshot(message)?.mentions?.users
    : undefined;

  const byId = new Map<string, RawDiscordUser>();
  for (const source of [wrapperUsers, snapshotUsers]) {
    for (const user of source?.values() ?? []) {
      if (!byId.has(user.id)) {
        byId.set(user.id, {
          discordId: user.id,
          username: user.username,
          displayName: user.globalName ?? user.username,
          ...(user.bot && { isBot: true }),
        });
      }
    }
  }

  return byId.size > 0 ? [...byId.values()] : undefined;
}

/**
 * Assemble the raw envelope. `rawMessageContent` is the message's EFFECTIVE
 * text (via getEffectiveContentForPrompt): message.content for normal
 * triggers, and the forward snapshot text — with our own `-#` footers
 * stripped — for forwarded triggers. The worker re-derives the current turn
 * solely from this field, so a forward's snapshot text MUST land here or the
 * turn is empty (the "Hello"-placeholder content-loss bug). Empty for voice
 * triggers, where the worker re-transcribes the shipped attachment itself
 * (the bot-side STT transcript rides rawRoutingTranscript, telemetry-only).
 */
export function buildRawAssemblyInputs(
  message: Message,
  raw: RawExtendedContextSnapshot | undefined,
  refs?: {
    rawReferencedMessages?: ReferencedMessage[];
    rawMentionedChannels?: RawMentionedChannel[];
    rawMentionedRoles?: RawMentionedRole[];
    /** The author's effective display name from buildContext step 1. */
    rawAuthorDisplayName?: string;
    /** The triggering user's guild member info (raw form of activePersonaGuildInfo). */
    rawActiveGuildMemberInfo?: GuildMemberInfo;
    /**
     * The trigger message's embeds as embed-XML strings, from the message as
     * refetched after the embed-processing wait.
     */
    rawMessageEmbedsXml?: string[];
    /** BLOCK-denied Discord ids for this message's scope; omitted when none. */
    rawBlockDeniedDiscordIds?: string[];
  }
): RawAssemblyInputs {
  return {
    // getEffectiveContentForPrompt yields message.content for normal triggers
    // and the forward snapshot text (bot footers stripped) for forwarded
    // ones; a bare message.content is empty for a forward, which drops the
    // whole forwarded message from the prompt. Sticker/poll descriptions
    // append here rather than inside getEffectiveContentForPrompt: this is the
    // prompt-bound variant of getEffectiveContent, which is also the
    // routing/mention-detection text source and must stay byte-faithful to
    // what the user typed — appending descriptions there would corrupt that.
    rawMessageContent: withStickerAndPollDescriptions(
      message,
      getEffectiveContentForPrompt(message)
    ),
    rawMessageEmbedsXml: refs?.rawMessageEmbedsXml,
    rawRoutingTranscript: VoiceMessageProcessor.getVoiceTranscript(message),
    rawAuthorDisplayName: refs?.rawAuthorDisplayName,
    // No clone needed (unlike the participant guild map): this scalar is a
    // freshly-built extractGuildMemberInfo result with no in-place mutation
    // path — nothing downstream remaps or edits the active speaker's roles.
    rawActiveGuildMemberInfo: refs?.rawActiveGuildMemberInfo,
    rawReferencedMessages: refs?.rawReferencedMessages,
    rawMentionedChannels: refs?.rawMentionedChannels,
    rawMentionedRoles: refs?.rawMentionedRoles,
    rawMentionedUsers: collectRawMentionedUsers(message),
    rawExtendedContextMessages: raw?.messages.map(toApiConversationMessage),
    rawExtendedContextUsers: raw?.extendedContextUsers.map(toRawDiscordUser),
    rawReactorUsers: raw?.reactorUsers.map(toRawDiscordUser),
    rawParticipantGuildInfo: raw?.participantGuildInfo,
    rawExtendedContextImageAttachments: raw?.imageAttachments,
    rawExtendedContextVoiceMessages: raw?.voiceAttachments,
    knownChannelEnvironments: buildKnownChannelEnvironments(message.client),
    rawBlockDeniedDiscordIds: refs?.rawBlockDeniedDiscordIds,
    rawIsForwarded: isForwardedMessage(message) || undefined,
  };
}
