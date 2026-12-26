/**
 * Helper to group observed Discord messages by their live DB record for the
 * edit-detection pass in `ConversationSyncService`.
 */

import { type ObservedSyncMessage } from '@tzurot/common-types/services/conversationSyncDiff';

/** DB record shape used by the edit-detection pass. */
export interface SyncDbMessage {
  id: string;
  role: string;
  personaId: string;
  content: string;
  discordMessageId: string[];
  deletedAt: Date | null;
  createdAt: Date;
}

/**
 * Group observed Discord messages by their DB record — a chunked assistant
 * reply spans several Discord messages that all map to one row. Soft-deleted
 * rows are excluded (the delete pass owns those).
 */
export function groupObservedByDbRecord(
  observedMessages: ObservedSyncMessage[],
  dbMessages: Map<string, SyncDbMessage>
): Map<string, { dbMsg: SyncDbMessage; chunks: ObservedSyncMessage[] }> {
  const dbRecordToChunks = new Map<
    string,
    { dbMsg: SyncDbMessage; chunks: ObservedSyncMessage[] }
  >();
  for (const observed of observedMessages) {
    const dbMsg = dbMessages.get(observed.id);
    if (dbMsg?.deletedAt === null) {
      const existing = dbRecordToChunks.get(dbMsg.id);
      if (existing) {
        existing.chunks.push(observed);
      } else {
        dbRecordToChunks.set(dbMsg.id, { dbMsg, chunks: [observed] });
      }
    }
  }
  return dbRecordToChunks;
}
