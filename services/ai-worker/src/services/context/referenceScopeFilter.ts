/**
 * Channel-scoped reference filtering for persisted and hydrated history rows.
 *
 * Shared between the reference write path (`referencePersistence`) and the
 * DB-history read paths (`channelHistoryHydration`, `ContextAssembler`).
 * In shared guild channels, stored references are scoped to messages posted in
 * the same channel; in DM channels, stored references pass through unchanged.
 */

import type {
  ConversationMessage,
  CrossChannelHistoryGroup,
} from '@tzurot/common-types/types/conversationMessage';
import type { StoredReferencedMessage } from '@tzurot/common-types/types/schemas/message';

/** Channel scope used when filtering stored references. */
export interface ChannelReferenceScope {
  channelId: string;
  isDm: boolean;
}

/**
 * Determine whether a channel scope represents a DM channel (no guild ID).
 */
export function isDmChannelScope(serverId: string | null | undefined): boolean {
  return serverId === undefined || serverId === null || serverId.length === 0;
}

/**
 * Scope stored references to same-channel messages in guild channels.
 *
 * DM channels return `references` unchanged. Guild channels retain only
 * references whose `sourceChannelId` matches `scope.channelId`, excluding
 * cross-channel references and legacy rows lacking `sourceChannelId`.
 */
export function filterChannelScopedReferences(
  references: StoredReferencedMessage[],
  scope: ChannelReferenceScope
): StoredReferencedMessage[] {
  if (scope.isDm) {
    return references;
  }
  return references.filter(
    ref => ref.sourceChannelId !== undefined && ref.sourceChannelId === scope.channelId
  );
}

/**
 * Scope stored `messageMetadata.referencedMessages` on hydrated DB history rows
 * to same-channel messages in guild channels.
 *
 * Only shallow-copies messages whose `referencedMessages` list changes. When
 * all references on a message are filtered out, omits `referencedMessages`
 * while preserving sibling metadata keys. Never mutates inputs in place.
 */
export function filterHistoryMessageReferences(
  messages: ConversationMessage[],
  scope: ChannelReferenceScope
): ConversationMessage[] {
  if (scope.isDm) {
    return messages;
  }
  return messages.map(message => {
    const metadata = message.messageMetadata;
    const refs = metadata?.referencedMessages;
    if (metadata === undefined || refs === undefined) {
      return message;
    }
    const filtered = filterChannelScopedReferences(refs, scope);
    if (filtered.length === refs.length) {
      return message;
    }
    if (filtered.length > 0) {
      return {
        ...message,
        messageMetadata: {
          ...metadata,
          referencedMessages: filtered,
        },
      };
    }
    const { referencedMessages: _dropped, ...restMetadata } = metadata;
    return {
      ...message,
      messageMetadata: Object.keys(restMetadata).length > 0 ? restMetadata : undefined,
    };
  });
}

/**
 * Scope stored references within each cross-channel history group against that
 * group's own channel and DM/guild scope.
 */
export function filterCrossChannelGroupReferences(
  groups: CrossChannelHistoryGroup[]
): CrossChannelHistoryGroup[] {
  return groups.map(group => ({
    ...group,
    messages: filterHistoryMessageReferences(group.messages, {
      channelId: group.channelId,
      isDm: isDmChannelScope(group.guildId),
    }),
  }));
}
