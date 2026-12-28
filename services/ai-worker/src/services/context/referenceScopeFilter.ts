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
 * The storage scope for a turn's references, or `undefined` without a channel.
 *
 * Shared by the reference write (`persistBuiltReferences`) and the memory
 * storage text (`ConversationInputProcessor`), so the two stores decide "which
 * quotes persist" from one definition and cannot drift apart. `undefined` means
 * nothing is stored: a reference with no channel to scope it against is dropped.
 */
export function channelReferenceScopeFor(turn: {
  channelId?: string;
  serverId?: string;
}): ChannelReferenceScope | undefined {
  if (turn.channelId === undefined || turn.channelId.length === 0) {
    return undefined;
  }
  return { channelId: turn.channelId, isDm: isDmChannelScope(turn.serverId) };
}

/**
 * Whether one stored reference survives the channel scope.
 *
 * The single definition of the rule: DM scopes keep every reference; guild
 * scopes keep only a reference whose `sourceChannelId` equals the scope's
 * channel, dropping cross-channel references and legacy rows lacking
 * `sourceChannelId`.
 */
export function isReferenceInScope(
  ref: StoredReferencedMessage,
  scope: ChannelReferenceScope
): boolean {
  if (scope.isDm) {
    return true;
  }
  return ref.sourceChannelId !== undefined && ref.sourceChannelId === scope.channelId;
}

/**
 * Scope stored references to same-channel messages in guild channels.
 *
 * DM channels return `references` unchanged. Guild channels retain only the
 * references `isReferenceInScope` keeps.
 */
export function filterChannelScopedReferences(
  references: StoredReferencedMessage[],
  scope: ChannelReferenceScope
): StoredReferencedMessage[] {
  if (scope.isDm) {
    return references;
  }
  return references.filter(ref => isReferenceInScope(ref, scope));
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
