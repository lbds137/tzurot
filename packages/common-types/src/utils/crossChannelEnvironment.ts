/**
 * Cross-channel environment + wire-format kernels for ai-worker's context
 * assembler.
 *
 * What stays caller-side: HOW a channel id resolves to a DiscordEnvironment
 * (ai-worker looks it up in the envelope's knownChannelEnvironments map and
 * degrades to the fallback built here when resolution fails), and how the
 * mapped groups are rendered (`crossChannelRender.ts` in ai-worker).
 */

import type { ConversationMessage } from '../types/conversationMessage.js';
import type { DiscordEnvironment } from '../types/schemas/discord.js';
import type { CrossChannelHistoryGroupEntry } from '../types/schemas/message.js';

/** A single cross-channel group with its resolved Discord environment. */
export interface ResolvedCrossChannelGroup {
  channelEnvironment: DiscordEnvironment;
  messages: ConversationMessage[];
}

/** Build a minimal fallback environment when channel resolution fails. */
export function buildFallbackEnvironment(
  channelId: string,
  guildId: string | null
): DiscordEnvironment {
  if (guildId === null) {
    return {
      type: 'dm',
      channel: { id: channelId, name: 'Direct Message', type: 'dm' },
    };
  }
  return {
    type: 'guild',
    guild: { id: guildId, name: 'unknown-server' },
    channel: { id: channelId, name: 'unknown-channel', type: 'text' },
  };
}

/**
 * Map resolved cross-channel groups to the API/job payload format (Date→string serialization).
 * The quote/forward fields (`discordMessageId`, `isForwarded`, `messageMetadata`)
 * are carried through so the per-group renderer can dedup a quote against an
 * earlier row in the same group and render replies/forwards, matching the
 * current-channel path.
 */
export function mapCrossChannelToApiFormat(
  groups: ResolvedCrossChannelGroup[]
): CrossChannelHistoryGroupEntry[] {
  return groups.map(group => ({
    channelEnvironment: group.channelEnvironment,
    messages: group.messages.map(msg => ({
      id: msg.id,
      role: msg.role,
      content: msg.content,
      tokenCount: msg.tokenCount,
      createdAt: msg.createdAt.toISOString(),
      personaId: msg.personaId,
      personaName: msg.personaName,
      discordUsername: msg.discordUsername,
      personalityId: msg.personalityId,
      personalityName: msg.personalityName,
      discordMessageId: msg.discordMessageId,
      isForwarded: msg.isForwarded,
      messageMetadata: msg.messageMetadata,
    })),
  }));
}
