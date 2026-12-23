/**
 * How a generation turn is incognito, resolved once per turn.
 *
 * Two independent causes skip the long-term-memory write:
 * - an anonymous summon (`summonAnonymity.kind === 'incognito'`): the persona is
 *   stripped as well;
 * - the requester's `/memory incognito` session: a personal turn that keeps
 *   its persona. The job's turn mode (`turnMode.leavesTrace`, the session as it
 *   stood when the message arrived) decides; the Redis session is read only when
 *   the job carries no mode. A reroll of such a turn carries the skip explicitly
 *   (`reroll.skipMemoryWrite`), because the session may have ended since.
 *
 * TASK-1835 owns removing the store fallback at all three reads (here, fresh
 * mode in MemoryRetriever, and each skipped author in skippedDeferredMemories).
 *
 * The kind is reported with the result so the history row can record it and a
 * later reroll reproduces it; anonymity outranks a session when both hold.
 */

import type { IncognitoKind } from '@tzurot/common-types/types/schemas/message';
import { mayLeaveTrace } from '@tzurot/common-types/utils/storedTurnMode';
import type { ConversationContext } from './ConversationalRAGTypes.js';

export interface IncognitoResolution {
  /**
   * Whether the memory write is skipped (either cause). Also gates the skipped
   * authors' deferred memories: a turn that leaves no trace builds none of them.
   */
  active: boolean;
  /** Absent when the turn is not incognito. */
  kind: IncognitoKind | undefined;
}

export async function resolveIncognito(
  context: Pick<ConversationContext, 'summonAnonymity' | 'reroll' | 'userId' | 'turnMode'>,
  isSessionActive: () => Promise<boolean>
): Promise<IncognitoResolution> {
  const summon = context.summonAnonymity?.kind === 'incognito';
  const { turnMode } = context;
  const session =
    !summon &&
    (context.reroll?.skipMemoryWrite === true ||
      (turnMode !== undefined ? !mayLeaveTrace(turnMode) : await isSessionActive()));
  const kindOf = summon ? 'summon' : session ? 'session' : undefined;
  return { active: summon || session, kind: kindOf };
}
