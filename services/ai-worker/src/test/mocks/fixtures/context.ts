/**
 * Mock Context Fixtures
 *
 * Factory functions for creating ConversationContext test data.
 * These are pure data factories - no vi.fn() or mocking involved.
 */

import type { ConversationContext } from '../../../services/ConversationalRAGTypes.js';

/**
 * Create a mock ConversationContext with sensible defaults
 *
 * @example
 * ```typescript
 * const context = createMockContext();
 * const withAttachments = createMockContext({
 *   attachments: [{ url: '...', contentType: 'image/png', name: 'img.png', size: 1024 }]
 * });
 * ```
 */
export function createMockContext(overrides?: Partial<ConversationContext>): ConversationContext {
  return {
    userId: 'user-123',
    channelId: 'channel-456',
    serverId: 'server-789',
    userName: 'TestUser',
    // Default to a personal summon (matches the old default: no incognito/isWeighIn
    // flags → `incognito ?? Boolean(isWeighIn)` resolved false). Tests exercising
    // anonymity override with `summonAnonymity: { kind: 'incognito' }`.
    summonAnonymity: {
      kind: 'personal',
      activePersonaId: 'persona-default',
      activePersonaName: 'TestUser',
    },
    // Default to an all-on mode (past, trace, knows you): the turn runs as a normal
    // one. Tests for a restricted or absent mode override it.
    turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
    ...overrides,
  };
}
