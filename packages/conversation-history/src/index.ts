/**
 * @tzurot/conversation-history
 *
 * Prisma-backed conversation persistence, extracted from `@tzurot/common-types`
 * so the shared type package stays types/schemas/utils:
 *   - `ConversationHistoryService` — channel + cross-channel history retrieval/writes
 *   - `ConversationSyncService` — Discord-edit/delete reconciliation against the DB
 *   - `triggerReferenceWriter` — durable storage of the references a turn was built from
 *   - `ConversationMessageMapper` — Prisma select + row→domain mapping
 *
 * Per the epic's boundary principle, the LOGIC lives here; shared data SHAPES
 * (`ConversationMessage`, `CrossChannelHistoryGroup`) stay in `@tzurot/common-types`,
 * as does the pure `conversationSyncDiff` util (bot-client consumes it). Consumers
 * construct these services with an injected `PrismaClient` (the apps own their
 * client — see `createPrismaClient` in `@tzurot/common-types`).
 *
 * `ConversationRetentionService` lives here (not in a service) so BOTH the
 * gateway's manual /admin cleanup route and ai-worker's scheduled daily sweep
 * share one implementation without a cross-service import.
 */

export {
  ConversationHistoryService,
  getChannelHistoryWindow,
  type ChannelHistoryWindowParams,
  type ChannelHistoryWindowResult,
} from './ConversationHistoryService.js';
// TransactionalConversationHistoryClient is deliberately NOT re-exported: it is
// the capability the windowed read asks for at its own signature, and every
// external consumer reaches it structurally by passing a real PrismaClient.
// Exporting it would invite a consumer to type a field as "transaction-capable"
// — which is how the narrow type got widened in the first place.
export { type ConversationHistoryClient } from './ConversationMessageMapper.js';
// The browse read's row shape: the gateway's history-list route maps these
// into the wire payload (createdAt → ISO string).
export { type HistoryBrowseRow } from './ConversationMessageMapper.js';
export { mergeForwardedOrigin } from './forwardedOriginWriter.js';
// The one sanctioned writer of an existing row's `message_metadata` (the
// `no-message-metadata-rmw` lint rule points here); a caller outside this
// package that updates the column, such as the reroll abort tombstone, merges
// through it. Structural client, like the writers above.
export { mergeMessageMetadata, markHistoryWindowIncognito } from './messageMetadataMerge.js';
// A free function, not a service method: it merges `message_metadata`
// server-side and so needs `$executeRaw`, which the fast-pool client type
// deliberately lacks. Consumers satisfy the capability structurally by passing
// a real PrismaClient — the same way the transactional read is reached.
export { writeTriggerReferences, type TriggerMessageScope } from './triggerReferenceWriter.js';
export {
  updateStoredVoiceTranscripts,
  writeTriggerVoiceTranscriptionMetadata,
} from './voiceTranscriptWriter.js';
// RawCapableConversationHistoryClient stays unexported for the same reason
// TransactionalConversationHistoryClient does: the raw-SQL capability is asked
// for at the one signature that needs it, not offered to every consumer.
export { ConversationRetentionService } from './ConversationRetentionService.js';
export { ConversationSyncService } from './ConversationSyncService.js';
export { propagateDeletionToFacts } from './memoryDeletionPropagation.js';
export { type ConversationSyncEditHooks } from './memoryEditPropagation.js';
export {
  stripAuthorQuotesInTx,
  cutAuthorQuotesAfterCommit,
  type StrippedAuthorQuotes,
} from './clearAuthorQuotes.js';
export { eraseForgottenMemories } from './forgottenMemoryErase.js';
export { findUsableAssistantSummariesByTriggerIds } from './assistantSummaryLookup.js';
export { findImmediateTriggerRow, triggerMemoryExists } from './legacyIncognitoEvidence.js';
export {
  storedReply,
  pendingMessageIds,
  UNTRIGGERED_MEMORY_WINDOW_MS,
} from './replyMemoryMatch.js';
export { findUntriggeredMemoryCandidates } from './untriggeredMemoryCandidates.js';
export { findSiblingCandidates, type SiblingCandidate } from './siblingCandidates.js';
export { markDigestsPending, clearDigestsUsingRows } from './digestPending.js';
// The one way to retire a memory (see retireMemories.ts). `deletePendingsOfMessages`
// has no caller outside this package, so it is not exported.
export {
  deletePendings,
  deletePendingsOfOwner,
  pendingsLeft,
  retireMemories,
  retireMemoriesReturning,
  type PendingsSettled,
} from './retireMemories.js';
export { keepPinnedGroups, pinnedGroupsWithin } from './pinnedChunkGroups.js';
export { lockHistoryRows } from './lockHistoryRows.js';
// Asked before a memory is stored: a turn whose trigger message was deleted
// stores nothing. Structural client, like the lock above.
export { isTurnDeleted } from './deletedTurnGuard.js';
