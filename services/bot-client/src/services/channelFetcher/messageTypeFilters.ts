/**
 * Message Type Filters
 *
 * Filter functions for Discord message types that should be excluded from extended context.
 * Extracted from DiscordChannelFetcher.ts for better modularity.
 */

import { type Message, MessageType } from 'discord.js';
import { isReleaseNotesDm } from '../releaseDm/releaseDmContext.js';
import { isRetentionNoticeDm } from '../retentionNotice/noticeContent.js';
import { isMemberJoin } from '../../utils/memberJoinDescription.js';

/**
 * Check if a message is a thinking block output
 *
 * Thinking blocks are reasoning/chain-of-thought outputs sent as separate messages
 * before the actual response. They're sent via webhook and identified by:
 * 1. Starting with the thinking block header "💭 **Thinking:**"
 *
 * We filter these out because:
 * - They're meant for user visibility only (displayed in Discord spoilers)
 * - Including them would pollute context and waste tokens
 * - The actual response (without thinking) is what should be in context
 */
export function isThinkingBlockMessage(msg: Message): boolean {
  return msg.content.startsWith('💭 **Thinking:**');
}

/**
 * Check if a message is a bot transcript reply to a voice message
 *
 * Bot transcript replies are messages the bot sends after transcribing a voice message.
 * They're identified by:
 * 1. Being from the bot
 * 2. Being a reply to another message (the voice message)
 * 3. Having text content (the transcript)
 *
 * We filter these out because:
 * - Transcripts are stored in DB and retrieved via TranscriptRetriever
 * - Including them would duplicate content in extended context
 */
export function isBotTranscriptReply(msg: Message, botUserId: string): boolean {
  // Must be from the bot
  if (msg.author.id !== botUserId) {
    return false;
  }

  // Must be a reply to another message
  if (msg.reference?.messageId === undefined) {
    return false;
  }

  // Must have text content (the transcript text)
  if (msg.content.length === 0) {
    return false;
  }

  return true;
}

/**
 * Check if a message is OUR OWN bot's reply to a slash/context-menu command.
 *
 * `isUserContentMessage` admits command-reply message types so OTHER app-bots'
 * command output reaches extended context — but our own command replies are
 * utility surfaces (dashboards, lookups), not conversation, and would classify
 * as relay-echoes reading as user speech. No production command sets
 * `deferralMode: 'public'` (grep the commands tree to re-verify), so today
 * this fires only in tests; it exists so a future public-deferral command
 * cannot silently leak its replies into context. Pinned by the own-bot
 * command-reply case in DiscordChannelFetcher.test.ts.
 */
export function isOwnCommandReply(msg: Message, botUserId: string): boolean {
  return (
    msg.author.id === botUserId &&
    (msg.type === MessageType.ChatInputCommand || msg.type === MessageType.ContextMenuCommand)
  );
}

/**
 * Combined exclusion for bot-authored messages that are surfaced to users but
 * must never enter model context: transcript replies (content duplicated via
 * TranscriptRetriever), thinking blocks (display-only reasoning),
 * release-notes and retention-notice DMs (notifications that would otherwise
 * classify as relay-echoes and read as user speech), our own command
 * replies (same relay-echo hazard; other bots' command replies stay admitted),
 * and our own member join.
 */
export function isContextExcludedBotMessage(msg: Message, botUserId: string): boolean {
  return (
    isBotTranscriptReply(msg, botUserId) ||
    isThinkingBlockMessage(msg) ||
    isReleaseNotesDm(msg, botUserId) ||
    isRetentionNoticeDm(msg, botUserId) ||
    isOwnCommandReply(msg, botUserId) ||
    // Our own join would otherwise classify as a relay-echo and read as user speech.
    (msg.author.id === botUserId && isMemberJoin(msg))
  );
}
