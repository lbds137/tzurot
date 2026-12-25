import { describe, it, expect } from 'vitest';
import {
  buildClosedPublicUserAccessWhere,
  buildUserVisiblePersonalityWhere,
} from './accessFilter.js';

describe('personality visibility access filters', () => {
  const userId = '00000000-0000-0000-0000-000000000123';

  describe('buildClosedPublicUserAccessWhere', () => {
    it('restricts to closed public rows accessible via ownership or existing data', () => {
      expect(buildClosedPublicUserAccessWhere(userId)).toEqual({
        isPublic: true,
        closedToNewUsers: true,
        OR: [
          { ownerId: userId },
          { owners: { some: { userId } } },
          { memories: { some: { persona: { ownerId: userId } } } },
          { conversationHistory: { some: { persona: { ownerId: userId } } } },
          { memoryFacts: { some: { persona: { ownerId: userId } } } },
        ],
      });
    });
  });

  describe('buildUserVisiblePersonalityWhere', () => {
    it('unions open public, owned/co-owned, and closed-public accessible rows', () => {
      expect(buildUserVisiblePersonalityWhere(userId)).toEqual({
        OR: [
          { isPublic: true, closedToNewUsers: false },
          { ownerId: userId },
          { owners: { some: { userId } } },
          buildClosedPublicUserAccessWhere(userId),
        ],
      });
    });
  });
});
