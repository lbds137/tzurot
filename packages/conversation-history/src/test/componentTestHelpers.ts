/**
 * Test-only scaffolding shared by this package's colocated suites.
 *
 * This lives here rather than in `@tzurot/test-utils` because `test-utils`
 * has no dependency on `@tzurot/conversation-history`, while this package
 * dev-depends on `test-utils` — a helper wrapping `getChannelHistoryWindow`
 * placed in `test-utils` would invert turbo's `^build` dependency graph.
 */
import {
  getChannelHistoryWindow,
  type ChannelHistoryWindowParams,
} from '../ConversationHistoryService.js';
import type { TransactionalConversationHistoryClient } from '../ConversationMessageMapper.js';
import type { ProxyMessageLookup } from '@tzurot/common-types/services/pluralKitMessageLookup';
import type { ConversationMessage } from '@tzurot/common-types/types/conversationMessage';

/**
 * A proxy-message lookup for suites that expect none: it throws and records the
 * id. Call `assertUnused` after each test, because the sync turns a throw into a
 * deferral.
 */
export function unexpectedLookup(): { lookup: ProxyMessageLookup; assertUnused: () => void } {
  const calls: string[] = [];
  return {
    assertUnused: () => {
      if (calls.length > 0) {
        throw new Error(`Unexpected proxy-message lookups: ${calls.splice(0).join(', ')}`);
      }
    },
    lookup: async messageId => {
      calls.push(messageId);
      throw new Error('This test expects no proxy-message lookup');
    },
  };
}

/**
 * Fetches a channel history window and returns only its `messages`, dropping
 * the window `meta`. Callers that need `meta` keep calling
 * {@link getChannelHistoryWindow} directly.
 */
export async function fetchHistory(
  prisma: TransactionalConversationHistoryClient,
  params: ChannelHistoryWindowParams
): Promise<ConversationMessage[]> {
  return (await getChannelHistoryWindow(prisma, params)).messages;
}
