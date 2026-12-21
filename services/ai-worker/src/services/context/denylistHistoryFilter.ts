/**
 * Denylist context filter for STORED history.
 *
 * bot-client ships the Discord ids that are BLOCK-denied for the message's scope
 * (`rawBlockDeniedDiscordIds`). Stored rows carry only a `personaId`, so the
 * ids are resolved to the personas those users own, then:
 *  - rows belonging to a denied persona are dropped (user AND assistant rows:
 *    an assistant row carries the persona of the user it replied to and may
 *    quote them),
 *  - references stored on the remaining rows whose `authorDiscordId` is a
 *    denied id are replaced with the hidden placeholder, and
 *  - the live (extended-context) copies of dropped rows, live copies of a denied
 *    persona's stored rows outside the fetched window (found by message id), and
 *    live messages recovered to a denied persona, are dropped before the history
 *    merge.
 *
 * Limit: a forward or an unresolvable author is stored without a usable
 * `authorDiscordId` and cannot be matched, so it is left unchanged.
 * The denied ids use the TRIGGERING message's guild/channel scope for every
 * cross-channel group too; a block scoped to another group's channel is not applied.
 */

import type {
  ConversationMessage,
  CrossChannelHistoryGroup,
} from '@tzurot/common-types/types/conversationMessage';
import { toHiddenStoredReference } from '@tzurot/common-types/utils/hiddenReference';
import type { ContextDataSource } from './types.js';

/** The denied scope of one assembly: Discord ids plus the personas they own. */
export interface DeniedHistoryScope {
  deniedDiscordIds: ReadonlySet<string>;
  deniedPersonaIds: ReadonlySet<string>;
  /**
   * Discord message ids of the stored rows the filter drops. The live copy of a
   * dropped row (extended context) shares these ids; without them, dropping the
   * row would also remove the dedupe anchor that kept its live copy out of the
   * merge. Empty until {@link withDeniedMessageIds} fills it from the rows; then
   * {@link withDeniedLiveMessageIds} widens it with denied personas' stored rows
   * that lie outside the fetched window.
   */
  deniedMessageIds: ReadonlySet<string>;
}

/**
 * Resolve the envelope's denied Discord ids to their owned persona ids with one
 * bounded query. ABSENT or EMPTY ids = nothing denied and no query. Returns
 * `undefined` for "nothing denied" so callers can skip the filter entirely.
 */
export async function resolveDeniedHistoryScope(
  dataSource: Pick<ContextDataSource, 'getPersonaIdsOwnedByDiscordIds'>,
  rawBlockDeniedDiscordIds: readonly string[] | undefined
): Promise<DeniedHistoryScope | undefined> {
  if (rawBlockDeniedDiscordIds === undefined || rawBlockDeniedDiscordIds.length === 0) {
    return undefined;
  }
  const deniedDiscordIds = new Set(rawBlockDeniedDiscordIds);
  const personaIds = await dataSource.getPersonaIdsOwnedByDiscordIds([...deniedDiscordIds]);
  return {
    deniedDiscordIds,
    deniedPersonaIds: new Set(personaIds),
    deniedMessageIds: new Set(),
  };
}

/**
 * Return a scope whose `deniedMessageIds` are the Discord message ids of the
 * rows `applyDenylistToHistory` would drop from `rows`. Call it BEFORE the rows
 * are filtered; the input scope is never mutated.
 */
export function withDeniedMessageIds(
  scope: DeniedHistoryScope | undefined,
  rows: readonly ConversationMessage[]
): DeniedHistoryScope | undefined {
  if (scope === undefined) {
    return undefined;
  }
  const deniedMessageIds = new Set(scope.deniedMessageIds);
  for (const row of rows) {
    if (scope.deniedPersonaIds.has(row.personaId)) {
      for (const id of row.discordMessageId ?? []) {
        deniedMessageIds.add(id);
      }
    }
  }
  return { ...scope, deniedMessageIds };
}

/**
 * Widen the scope's `deniedMessageIds` with the live messages' Discord ids that
 * sit on stored rows owned by a denied persona, wherever those rows are (the
 * fetched window may be personality-scoped or capped). One bounded lookup, and
 * none when there is no scope, no denied persona or no live id. Returns a new
 * scope; the input is never mutated.
 */
export async function withDeniedLiveMessageIds(
  scope: DeniedHistoryScope | undefined,
  dataSource: Pick<ContextDataSource, 'getDeniedMessageIdsForLiveCopies'>,
  liveMessages: readonly ConversationMessage[]
): Promise<DeniedHistoryScope | undefined> {
  if (scope === undefined || scope.deniedPersonaIds.size === 0) {
    return scope;
  }
  const liveIds = [...new Set(liveMessages.flatMap(message => message.discordMessageId ?? []))];
  if (liveIds.length === 0) {
    return scope;
  }
  const found = await dataSource.getDeniedMessageIdsForLiveCopies(liveIds, [
    ...scope.deniedPersonaIds,
  ]);
  return { ...scope, deniedMessageIds: new Set([...scope.deniedMessageIds, ...found]) };
}

/**
 * Drop live (extended-context) messages that belong to a denied persona or that
 * are the live copy of a denied persona's stored row. Run AFTER relay-echo
 * recovery, which can attach a denied persona, and BEFORE the history merge. `undefined` scope
 * returns the input untouched; the input is never mutated.
 */
export function applyDenylistToExtended(
  messages: ConversationMessage[],
  scope: DeniedHistoryScope | undefined
): ConversationMessage[] {
  if (scope === undefined) {
    return messages;
  }
  return messages.filter(
    message =>
      !scope.deniedPersonaIds.has(message.personaId) &&
      !(message.discordMessageId ?? []).some(id => scope.deniedMessageIds.has(id))
  );
}

/** Hide denied authors' stored references on one row; the input is never mutated. */
function redactStoredReferences(
  message: ConversationMessage,
  deniedDiscordIds: ReadonlySet<string>
): ConversationMessage {
  const refs = message.messageMetadata?.referencedMessages;
  if (message.messageMetadata === undefined || refs === undefined) {
    return message;
  }
  const isDenied = (authorDiscordId: string | undefined): boolean =>
    authorDiscordId !== undefined && deniedDiscordIds.has(authorDiscordId);
  if (!refs.some(ref => isDenied(ref.authorDiscordId))) {
    return message;
  }
  return {
    ...message,
    messageMetadata: {
      ...message.messageMetadata,
      referencedMessages: refs.map(ref =>
        isDenied(ref.authorDiscordId) ? toHiddenStoredReference(ref) : ref
      ),
    },
  };
}

/**
 * Drop denied personas' rows and redact denied authors' stored references on
 * the rest. `undefined` scope returns the input untouched.
 */
export function applyDenylistToHistory(
  messages: ConversationMessage[],
  scope: DeniedHistoryScope | undefined
): ConversationMessage[] {
  if (scope === undefined) {
    return messages;
  }
  return messages
    .filter(message => !scope.deniedPersonaIds.has(message.personaId))
    .map(message => redactStoredReferences(message, scope.deniedDiscordIds));
}

/** Same filter applied to each cross-channel group's rows. */
export function applyDenylistToGroups(
  groups: CrossChannelHistoryGroup[],
  scope: DeniedHistoryScope | undefined
): CrossChannelHistoryGroup[] {
  if (scope === undefined) {
    return groups;
  }
  return groups.map(group => ({
    ...group,
    messages: applyDenylistToHistory(group.messages, scope),
  }));
}
