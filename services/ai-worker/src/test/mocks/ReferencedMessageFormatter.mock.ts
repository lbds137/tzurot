/**
 * ReferencedMessageFormatter Mock Factory
 *
 * Provides a reusable mock for the ReferencedMessageFormatter class.
 */

import { vi } from 'vitest';

/**
 * Type definition for the ReferencedMessageFormatter mock instance
 */
interface MockReferencedMessageFormatterInstance {
  formatReferencedMessages: ReturnType<typeof vi.fn>;
}

let mockInstance: MockReferencedMessageFormatterInstance | null = null;

/**
 * Create fresh mock functions with default implementations
 *
 * **Default Behaviors:**
 * - `formatReferencedMessages()` → Resolves to
 *   `{ formatted: 'formatted references', searchText: 'reference text for search',
 *   storageText: 'reference text for storage' }`. The two texts differ on purpose:
 *   a caller that passes the wrong field then fails instead of passing by accident.
 *
 * Override in tests: `getReferencedMessageFormatterMock().formatReferencedMessages.mockResolvedValue({...})`
 */
function createMockFunctions(): MockReferencedMessageFormatterInstance {
  return {
    formatReferencedMessages: vi.fn().mockResolvedValue({
      formatted: 'formatted references',
      searchText: 'reference text for search',
      storageText: 'reference text for storage',
    }),
  };
}

/**
 * The mock module export - use this with vi.mock()
 */
export const mockReferencedMessageFormatter = {
  ReferencedMessageFormatter: class MockReferencedMessageFormatter {
    formatReferencedMessages: ReturnType<typeof vi.fn>;

    constructor() {
      const fns = createMockFunctions();
      this.formatReferencedMessages = fns.formatReferencedMessages;
      mockInstance = this;
    }
  },
};

/**
 * Get the current mock instance
 */
export function getReferencedMessageFormatterMock(): MockReferencedMessageFormatterInstance {
  if (!mockInstance) {
    throw new Error(
      'ReferencedMessageFormatter mock not yet instantiated. Create the service first.'
    );
  }
  return mockInstance;
}

/**
 * Reset the mock instance
 */
export function resetReferencedMessageFormatterMock(): void {
  mockInstance = null;
}
