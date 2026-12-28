/**
 * Marks the live user messages whose authors have no stored turn in the window.
 *
 * The stored window can be shorter than the live fetch (it evicts in chunks and
 * may cover one character), so a live message with no row in `dbHistory` is not
 * proof that nothing is stored. The lookup below asks the store directly.
 */

import { MessageRole } from '@tzurot/common-types/constants/message';
import type { ConversationMessage } from '@tzurot/common-types/types/conversationMessage';
import { createLogger } from '@tzurot/common-types/utils/logger';
import type { ContextDataSource } from './types.js';

const logger = createLogger('liveOnlyMarking');

/**
 * How far before the oldest live candidate the stored-turn lookup reaches. A
 * stored row is stamped with its message's post time, or with the time the bot
 * handled it; only a row stamped earlier than this slack allows is missed.
 */
const STORED_TURN_LOOKBACK_MS = 24 * 60 * 60 * 1000;

function isUsableDate(date: Date): boolean {
  return !Number.isNaN(date.getTime());
}

/**
 * Returns `messages` with `liveOnly: true` on each live user candidate that has
 * no stored, non-anonymous turn. A candidate is a user message with a persona
 * whose Discord ids are on no `dbHistory` row. Candidates are copied; other
 * messages pass through unchanged. No candidates means no lookup.
 */
export async function markLiveOnlyMessages(
  messages: ConversationMessage[],
  dbHistory: ConversationMessage[],
  channelId: string,
  dataSource: Pick<ContextDataSource, 'getStoredTurnMessageIds'>
): Promise<ConversationMessage[]> {
  const storedDiscordIds = new Set(dbHistory.flatMap(m => m.discordMessageId));
  const candidates = messages.filter(
    m =>
      m.role === MessageRole.User &&
      m.personaId.length > 0 &&
      !m.discordMessageId.some(id => storedDiscordIds.has(id))
  );
  if (candidates.length === 0) {
    return messages;
  }

  const candidateIds = [...new Set(candidates.flatMap(m => m.discordMessageId))];
  // One unusable date leaves the bound out for the whole lookup: the oldest
  // usable date would otherwise cut the search short for that candidate.
  const dates = candidates.map(m => m.createdAt);
  const notBefore = dates.every(isUsableDate)
    ? new Date(Math.min(...dates.map(d => d.getTime())) - STORED_TURN_LOOKBACK_MS)
    : undefined;

  let storedIds: Set<string>;
  try {
    storedIds = new Set(
      await dataSource.getStoredTurnMessageIds({
        channelId,
        messageIds: candidateIds,
        notBefore,
      })
    );
  } catch (err: unknown) {
    // Fail toward less detail: every candidate is treated as nearby and the turn goes on.
    logger.warn(
      { err, candidateCount: candidates.length },
      'Stored-turn lookup failed; treating live-only authors as nearby'
    );
    storedIds = new Set();
  }

  return messages.map(m => {
    const isCandidate = candidates.includes(m);
    if (!isCandidate || m.discordMessageId.some(id => storedIds.has(id))) {
      return m;
    }
    return { ...m, liveOnly: true };
  });
}
