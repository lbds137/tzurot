/**
 * UserReferenceResolver Mock Factory
 *
 * Provides a reusable mock for the UserReferenceResolver class.
 *
 * **Usage Pattern:**
 * ```typescript
 * import { vi } from 'vitest';
 * import { mockUserReferenceResolver, getUserReferenceResolverMock } from '../test/mocks/UserReferenceResolver.mock.js';
 *
 * vi.mock('./UserReferenceResolver.js', () => mockUserReferenceResolver);
 *
 * const mock = getUserReferenceResolverMock();
 * mock.resolvePersonalityReferences.mockResolvedValue({ ...personality, systemPrompt: 'resolved' });
 * ```
 */

import { vi } from 'vitest';

/**
 * Type definition for the UserReferenceResolver mock instance
 */
interface MockUserReferenceResolverInstance {
  resolvePersonalityReferences: ReturnType<typeof vi.fn>;
}

let mockInstance: MockUserReferenceResolverInstance | null = null;

/**
 * Create fresh mock functions with default implementations
 *
 * **Default Behaviors:**
 * - `resolvePersonalityReferences()` → Returns the personality unchanged
 *
 * Override in tests: `getUserReferenceResolverMock().resolvePersonalityReferences.mockResolvedValue({...})`
 */
function createMockFunctions(): MockUserReferenceResolverInstance {
  return {
    resolvePersonalityReferences: vi
      .fn()
      .mockImplementation((personality: unknown) => Promise.resolve(personality)),
  };
}

/**
 * The mock module export - use this with vi.mock()
 */
export const mockUserReferenceResolver = {
  UserReferenceResolver: class MockUserReferenceResolver {
    resolvePersonalityReferences: ReturnType<typeof vi.fn>;

    constructor() {
      const fns = createMockFunctions();
      this.resolvePersonalityReferences = fns.resolvePersonalityReferences;
      mockInstance = this;
    }
  },
};

/**
 * Get the current mock instance
 */
export function getUserReferenceResolverMock(): MockUserReferenceResolverInstance {
  if (!mockInstance) {
    throw new Error('UserReferenceResolver mock not yet instantiated. Create the service first.');
  }
  return mockInstance;
}

/**
 * Reset the mock instance
 */
export function resetUserReferenceResolverMock(): void {
  mockInstance = null;
}
