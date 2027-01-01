/**
 * History Browse Session
 *
 * Dashboard session helpers for the `/history browse` router-pattern view.
 * Sessions store the browse context (character slug + channel + page) so the
 * pagination buttons, the row select and the detail "back" button can
 * recover state across restarts. Keyed by messageId (via entityId) so
 * concurrent browses from the same user don't collide.
 *
 * Mirrors `memory/browseSession.ts`; history needs only the `kind: 'browse'`
 * variant with slug-addressed fields (history routes resolve by slug, not
 * UUID), and no step-back helper — browse rows don't disappear mid-session
 * the way deleted memories do, so the plain current-page refetch suffices.
 */

import { getSessionManager } from '../../utils/dashboard/index.js';
import type { DashboardSession } from '../../utils/dashboard/types.js';

/** Session entity type constant — the browse prefix AND the session key. */
export const HISTORY_BROWSE_ENTITY_TYPE = 'history-browse';

/** Discriminator for the history list session union (one variant today). */
export interface HistoryListSession {
  kind: 'browse';
  /** The character's slug — history routes are slug-addressed. */
  personalitySlug: string;
  /** The character's display name — titles the list and detail embeds. */
  personalityName: string;
  /** The channel whose history is being browsed. */
  channelId: string;
  /** Current page number (0-indexed). */
  currentPage: number;
}

/**
 * Persist a history browse session for a specific message.
 */
export async function saveHistoryBrowseSession(opts: {
  userId: string;
  messageId: string;
  channelId: string;
  data: HistoryListSession;
}): Promise<void> {
  const sessionManager = getSessionManager();
  await sessionManager.set<HistoryListSession>({
    userId: opts.userId,
    entityType: HISTORY_BROWSE_ENTITY_TYPE,
    entityId: opts.messageId,
    data: opts.data,
    messageId: opts.messageId,
    channelId: opts.channelId,
  });
}

/**
 * Look up a history browse session by the Discord message ID.
 * Returns null if the session doesn't exist or has expired.
 */
export async function findHistoryBrowseSessionByMessage(
  messageId: string
): Promise<DashboardSession<HistoryListSession> | null> {
  const sessionManager = getSessionManager();
  return sessionManager.findByMessageId<HistoryListSession>(messageId);
}

/**
 * Update an existing history browse session (advance the page).
 * Returns false if the session doesn't exist (expired or never existed).
 *
 * Note: this is a non-atomic read-modify-write. Discord serializes UI clicks
 * per message, so concurrent pagination updates from the same message are
 * effectively impossible.
 */
export async function updateHistoryBrowseSessionPage(opts: {
  userId: string;
  messageId: string;
  newPage: number;
}): Promise<boolean> {
  const sessionManager = getSessionManager();
  const existing = await sessionManager.get<HistoryListSession>(
    opts.userId,
    HISTORY_BROWSE_ENTITY_TYPE,
    opts.messageId
  );
  if (existing === null) {
    return false;
  }
  await sessionManager.update<HistoryListSession>(
    opts.userId,
    HISTORY_BROWSE_ENTITY_TYPE,
    opts.messageId,
    { ...existing.data, currentPage: opts.newPage }
  );
  return true;
}
