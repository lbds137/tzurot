/**
 * Tests for Memory Retriever
 *
 * Note: MemoryRetriever now delegates persona resolution to PersonaResolver.
 * These tests mock PersonaResolver to test MemoryRetriever's own logic.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MemoryRetriever } from './MemoryRetriever.js';
import type { PgvectorMemoryAdapter } from './PgvectorMemoryAdapter.js';
import type { ResolvedConfigOverrides } from '@tzurot/common-types/schemas/api/configOverrides';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import type { ConversationContext } from './ConversationalRAGTypes.js';
import type { PersonaPromptData, PersonaResolver } from '@tzurot/identity';
import { formatParticipantsContext } from './prompt/ParticipantFormatter.js';

// Typed fixture so the compiler breaks when PersonaPromptData moves. Every
// inline literal in this file uses null preferredName/pronouns except where
// a test overrides them explicitly.
function personaFixture(
  content: string,
  ownerId: string,
  preferredName: string | null = null,
  pronouns: string | null = null
): PersonaPromptData {
  return { preferredName, pronouns, content, ownerId };
}

// Mock PersonaResolver
const mockPersonaResolver = {
  resolveForMemory: vi.fn(),
  getPersonaForPrompt: vi.fn(),
  getPersonaContentForPrompt: vi.fn(),
  resolveToUuid: vi.fn(),
};

// Injected via the constructor. PersonaResolver is mocked separately (below).
// The batched participant-timezone read (attachOwnerTimezones) runs for every
// roster whose owner map is non-empty, so the user delegate answers `[]` —
// no timezones found, the attachment is a no-op — instead of crashing on a
// bare object.
const mockPrismaClient = {
  user: { findMany: vi.fn().mockResolvedValue([]) },
} as unknown as PrismaClient;

// Hoisted singleton so log-field assertions can inspect what was emitted.
const mockLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return { ...actual, createLogger: vi.fn(() => mockLogger) };
});

const { mockConfig } = vi.hoisted(() => ({
  mockConfig: { NODE_ENV: 'test' as string, LOG_CONTENT_PREVIEWS: false },
}));
vi.mock('@tzurot/common-types/config/config', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/config/config')>(
    '@tzurot/common-types/config/config'
  );
  return { ...actual, getConfig: () => mockConfig };
});

// Mock PersonaResolver constructor AND the shared-instance accessor (both
// imported directly from @tzurot/identity). `getOrCreatePersonaResolver` is
// mocked separately from `PersonaResolver` so a test can assert the fallback
// path goes through the accessor specifically, not just any construction path
// that happens to yield the same mock object.
const mockGetOrCreatePersonaResolver = vi.hoisted(() => vi.fn());
vi.mock('@tzurot/identity', async importOriginal => {
  const actual = await importOriginal<typeof import('@tzurot/identity')>();
  return {
    ...actual,
    PersonaResolver: vi.fn().mockImplementation(() => mockPersonaResolver),
    getOrCreatePersonaResolver: mockGetOrCreatePersonaResolver,
  };
});

describe('MemoryRetriever', () => {
  let retriever: MemoryRetriever;
  let mockMemoryManager: PgvectorMemoryAdapter;

  const mockPersonality: LoadedPersonality = {
    id: 'personality-123',
    name: 'TestBot',
    displayName: 'Test Bot',
    slug: 'testbot',
    ownerId: 'owner-uuid-test',
    systemPrompt: 'You are a test bot',
    model: 'test-model',
    provider: 'openrouter',
    temperature: 0.7,
    maxTokens: 4096,
    contextWindowTokens: 131072,
    characterInfo: '',
    personalityTraits: '',
    personalityTone: undefined,
    personalityAge: undefined,
    personalityAppearance: undefined,
    personalityLikes: undefined,
    personalityDislikes: undefined,
    conversationalGoals: undefined,
    conversationalExamples: undefined,
    voiceEnabled: false,
  };

  beforeEach(() => {
    mockConfig.NODE_ENV = 'test';
    mockConfig.LOG_CONTENT_PREVIEWS = false;
    mockGetOrCreatePersonaResolver.mockReturnValue(mockPersonaResolver);
    mockMemoryManager = {
      queryMemories: vi.fn().mockResolvedValue([]),
      queryMemoriesWithChannelScoping: vi.fn().mockResolvedValue([]),
      addMemory: vi.fn().mockResolvedValue(undefined),
      stampRetrievedMemories: vi.fn(),
    } as any;

    // Inject mock PersonaResolver via constructor
    retriever = new MemoryRetriever(
      mockPrismaClient,
      mockMemoryManager,
      mockPersonaResolver as unknown as PersonaResolver
    );
    vi.clearAllMocks();
  });

  describe('fallback resolver construction', () => {
    it('uses the process-shared instance from getOrCreatePersonaResolver when none is injected', () => {
      // Constructing without the third (personaResolver) constructor arg
      // exercises the `personaResolver ?? getOrCreatePersonaResolver(prisma)`
      // fallback — a locally-constructed private resolver would never hear
      // persona-cache invalidation events.
      new MemoryRetriever(mockPrismaClient, mockMemoryManager);

      expect(mockGetOrCreatePersonaResolver).toHaveBeenCalledWith(mockPrismaClient);
    });
  });

  describe('resolvePersonaForMemory', () => {
    // Tests that delegation to PersonaResolver works correctly

    it('should delegate to PersonaResolver.resolveForMemory', async () => {
      mockPersonaResolver.resolveForMemory.mockResolvedValue({
        personaId: 'persona-123',
      });

      const result = await retriever.resolvePersonaForMemory('discord-123', 'personality-123');

      expect(mockPersonaResolver.resolveForMemory).toHaveBeenCalledWith(
        'discord-123',
        'personality-123'
      );
      expect(result).toEqual({
        personaId: 'persona-123',
      });
    });

    it('should return null when PersonaResolver returns null', async () => {
      mockPersonaResolver.resolveForMemory.mockResolvedValue(null);

      const result = await retriever.resolvePersonaForMemory('discord-123', 'personality-123');

      expect(result).toBeNull();
    });
  });

  describe('getAllParticipantPersonas', () => {
    const testPersonalityId = 'personality-123';

    beforeEach(() => {
      // Default: resolveToUuid returns the input for UUIDs, null for unknown formats
      mockPersonaResolver.resolveToUuid.mockImplementation((personaId: string) => {
        // UUID pattern
        if (/^[0-9a-f-]{36}$/i.test(personaId) || personaId.startsWith('persona-')) {
          return Promise.resolve(personaId);
        }
        return Promise.resolve(null);
      });
    });

    describe('nearby participants', () => {
      const turnMode = { usesPast: true, leavesTrace: true, knowsYou: true };

      it('gives a nearby person identity fields only, with no guild info from this turn', async () => {
        mockPersonaResolver.getPersonaForPrompt.mockResolvedValueOnce(
          personaFixture('Bio text here', 'owner-near', 'Preferred', 'they/them')
        );
        const context: ConversationContext = {
          turnMode,
          userId: 'user-123',
          serverId: 'guild-1',
          participants: [
            { personaId: 'persona-1', personaName: 'Near', isActive: false, nearbyOnly: true },
          ],
          participantGuildInfo: {
            'persona-1': { roles: ['Mod'], joinedAt: '2024-01-01T00:00:00Z' },
          },
        };

        const result = await retriever.getAllParticipantPersonas(context, testPersonalityId);

        expect(result.get('persona-1')).toEqual({
          personaName: 'Near',
          preferredName: 'Preferred',
          pronouns: 'they/them',
          content: '',
          isActive: false,
          personaId: 'persona-1',
          nearbyOnly: true,
        });
        expect(result.get('persona-1')?.guildInfo).toBeUndefined();
      });

      it('queries owner timezones for full participants only', async () => {
        vi.mocked(mockPrismaClient.user.findMany).mockClear();
        mockPersonaResolver.getPersonaForPrompt
          .mockResolvedValueOnce(personaFixture('Full bio', 'owner-full'))
          .mockResolvedValueOnce(personaFixture('Near bio', 'owner-near'));
        const context: ConversationContext = {
          turnMode,
          userId: 'user-123',
          participants: [
            { personaId: 'persona-1', personaName: 'Full', isActive: false },
            { personaId: 'persona-2', personaName: 'Near', isActive: false, nearbyOnly: true },
          ],
        };

        await retriever.getAllParticipantPersonas(context, testPersonalityId);

        expect(mockPrismaClient.user.findMany).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: { in: ['owner-full'] } } })
        );
        expect(JSON.stringify(vi.mocked(mockPrismaClient.user.findMany).mock.calls)).not.toContain(
          'owner-near'
        );
      });

      it('runs no owner query when only nearby people are left', async () => {
        vi.mocked(mockPrismaClient.user.findMany).mockClear();
        mockPersonaResolver.getPersonaForPrompt.mockResolvedValueOnce(
          personaFixture('Near bio', 'owner-near')
        );
        const context: ConversationContext = {
          turnMode,
          userId: 'user-123',
          participants: [
            { personaId: 'persona-1', personaName: 'Near', isActive: false, nearbyOnly: true },
          ],
        };

        await retriever.getAllParticipantPersonas(context, testPersonalityId);

        expect(mockPrismaClient.user.findMany).not.toHaveBeenCalled();
      });

      it('lets the full entry win when the nearby sighting comes first', async () => {
        mockPersonaResolver.getPersonaForPrompt
          .mockResolvedValueOnce(personaFixture('Nearby', 'owner-1'))
          .mockResolvedValueOnce(personaFixture('Full bio', 'owner-1'));
        const context: ConversationContext = {
          turnMode,
          userId: 'user-123',
          participants: [
            { personaId: 'persona-1', personaName: 'Near', isActive: false, nearbyOnly: true },
            { personaId: 'persona-1', personaName: 'Full', isActive: false },
          ],
        };

        const result = await retriever.getAllParticipantPersonas(context, testPersonalityId);

        expect(result.get('persona-1')?.nearbyOnly).toBeUndefined();
        expect(result.get('persona-1')?.content).toBe('Full bio');
      });

      it('keeps the full entry when the full sighting comes first', async () => {
        mockPersonaResolver.getPersonaForPrompt.mockResolvedValueOnce(
          personaFixture('Full bio', 'owner-1')
        );
        const context: ConversationContext = {
          turnMode,
          userId: 'user-123',
          participants: [
            { personaId: 'persona-1', personaName: 'Full', isActive: false },
            { personaId: 'persona-1', personaName: 'Near', isActive: false, nearbyOnly: true },
          ],
        };

        const result = await retriever.getAllParticipantPersonas(context, testPersonalityId);

        expect(result.get('persona-1')?.nearbyOnly).toBeUndefined();
        expect(result.get('persona-1')?.content).toBe('Full bio');
        expect(mockPersonaResolver.getPersonaForPrompt).toHaveBeenCalledTimes(1);
      });
    });

    it('logs the loaded persona by id and content length, never its bio text', async () => {
      mockPersonaResolver.resolveToUuid.mockResolvedValueOnce('persona-1');
      mockPersonaResolver.getPersonaForPrompt.mockResolvedValueOnce(
        personaFixture('I am a sysadmin from Lisbon who keeps bees on the weekend.', 'owner-1')
      );

      const context: ConversationContext = {
        turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
        userId: 'user-123',
        participants: [{ personaId: 'persona-1', personaName: 'User One', isActive: true }],
      };

      await retriever.getAllParticipantPersonas(context, testPersonalityId);

      const loaded = mockLogger.debug.mock.calls.find(call => call[1] === 'Loaded persona');
      expect(loaded).toBeDefined();
      expect(loaded?.[0]).toEqual({ resolvedPersonaId: 'persona-1', contentLength: 58 });
      expect(loaded?.[0]).not.toHaveProperty('contentPreview');
      expect(JSON.stringify(mockLogger.debug.mock.calls)).not.toContain('sysadmin');
    });

    it('should return empty map if no participants provided', async () => {
      const context: ConversationContext = {
        turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
        userId: 'user-123',
        participants: [],
      };

      const result = await retriever.getAllParticipantPersonas(context, testPersonalityId);

      expect(result.size).toBe(0);
    });

    it('should return empty map if participants is undefined', async () => {
      const context: ConversationContext = {
        turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
        userId: 'user-123',
      };

      const result = await retriever.getAllParticipantPersonas(context, testPersonalityId);

      expect(result.size).toBe(0);
    });

    it('should fetch content for each participant with UUID personaIds', async () => {
      mockPersonaResolver.resolveToUuid
        .mockResolvedValueOnce('persona-1')
        .mockResolvedValueOnce('persona-2');
      mockPersonaResolver.getPersonaForPrompt
        .mockResolvedValueOnce(personaFixture('Persona 1 content', 'owner-1'))
        .mockResolvedValueOnce(personaFixture('Persona 2 content', 'owner-2'));

      const context: ConversationContext = {
        turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
        userId: 'user-123',
        participants: [
          { personaId: 'persona-1', personaName: 'User One', isActive: true },
          { personaId: 'persona-2', personaName: 'User Two', isActive: false },
        ],
      };

      const result = await retriever.getAllParticipantPersonas(context, testPersonalityId);

      expect(result.size).toBe(2);
      expect(result.get('persona-1')).toEqual({
        personaName: 'User One',
        content: 'Persona 1 content',
        isActive: true,
        personaId: 'persona-1',
      });
      expect(result.get('persona-2')).toEqual({
        personaName: 'User Two',
        content: 'Persona 2 content',
        isActive: false,
        personaId: 'persona-2',
      });
    });

    it('should resolve discord: format personaIds to UUIDs', async () => {
      // Simulate resolving discord:123456789 to actual persona UUID
      mockPersonaResolver.resolveToUuid
        .mockResolvedValueOnce('resolved-uuid-1')
        .mockResolvedValueOnce('resolved-uuid-2');
      mockPersonaResolver.getPersonaForPrompt
        .mockResolvedValueOnce(personaFixture('Grace content', 'owner-1'))
        .mockResolvedValueOnce(personaFixture('Other user content', 'owner-2'));

      const context: ConversationContext = {
        turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
        userId: 'user-123',
        participants: [
          { personaId: 'discord:123456789', personaName: 'Grace', isActive: true },
          { personaId: 'discord:987654321', personaName: 'Other User', isActive: false },
        ],
        participantGuildInfo: {
          'resolved-uuid-2': { roles: ['Member'] },
        },
      };

      const result = await retriever.getAllParticipantPersonas(context, testPersonalityId);

      expect(mockPersonaResolver.resolveToUuid).toHaveBeenCalledWith(
        'discord:123456789',
        testPersonalityId
      );
      expect(mockPersonaResolver.resolveToUuid).toHaveBeenCalledWith(
        'discord:987654321',
        testPersonalityId
      );
      expect(result.size).toBe(2);
      // PersonaId should be the resolved UUID, not the discord: format
      expect(result.get('resolved-uuid-1')?.personaId).toBe('resolved-uuid-1');
      expect(result.get('resolved-uuid-2')?.personaId).toBe('resolved-uuid-2');
      // participantGuildInfo is keyed by the RESOLVED UUID, not the discord: id
      expect(result.get('resolved-uuid-2')?.guildInfo).toEqual({ roles: ['Member'] });
    });

    it('should skip participants with unresolvable discord: IDs (not registered)', async () => {
      mockPersonaResolver.resolveToUuid
        .mockResolvedValueOnce('resolved-uuid') // First user is registered
        .mockResolvedValueOnce(null); // Second user is NOT registered
      mockPersonaResolver.getPersonaForPrompt.mockResolvedValueOnce(
        personaFixture('Registered user content', 'owner-1')
      );

      const context: ConversationContext = {
        turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
        userId: 'user-123',
        participants: [
          { personaId: 'discord:111111111', personaName: 'Registered User', isActive: true },
          { personaId: 'discord:222222222', personaName: 'Unregistered User', isActive: false },
        ],
      };

      const result = await retriever.getAllParticipantPersonas(context, testPersonalityId);

      expect(result.size).toBe(1);
      expect(result.has('resolved-uuid')).toBe(true);
    });

    it('should skip participants with no content', async () => {
      mockPersonaResolver.resolveToUuid
        .mockResolvedValueOnce('persona-1')
        .mockResolvedValueOnce('persona-2');
      mockPersonaResolver.getPersonaForPrompt
        .mockResolvedValueOnce(personaFixture('Has content', 'owner-1'))
        .mockResolvedValueOnce(null);

      const context: ConversationContext = {
        turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
        userId: 'user-123',
        participants: [
          { personaId: 'persona-1', personaName: 'Has Content', isActive: true },
          { personaId: 'persona-2', personaName: 'No Content', isActive: false },
        ],
      };

      const result = await retriever.getAllParticipantPersonas(context, testPersonalityId);

      expect(result.size).toBe(1);
      expect(result.get('persona-1')).toEqual({
        personaName: 'Has Content',
        content: 'Has content',
        isActive: true,
        personaId: 'persona-1',
      });
      expect(result.has('persona-2')).toBe(false);
    });

    it('should apply activePersonaGuildInfo to active participant', async () => {
      mockPersonaResolver.resolveToUuid.mockResolvedValueOnce('persona-1');
      mockPersonaResolver.getPersonaForPrompt.mockResolvedValueOnce(
        personaFixture('Persona content', 'owner-1', 'User', 'they/them')
      );

      const context: ConversationContext = {
        turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
        userId: 'user-123',
        participants: [{ personaId: 'persona-1', personaName: 'User One', isActive: true }],
        activePersonaGuildInfo: {
          roles: ['Admin', 'Moderator'],
          displayColor: '#FF0000',
          joinedAt: '2023-06-15T10:00:00.000Z',
        },
      };

      const result = await retriever.getAllParticipantPersonas(context, testPersonalityId);

      expect(result.size).toBe(1);
      expect(result.get('persona-1')).toEqual({
        personaName: 'User One',
        preferredName: 'User',
        pronouns: 'they/them',
        content: 'Persona content',
        isActive: true,
        personaId: 'persona-1',
        guildInfo: {
          roles: ['Admin', 'Moderator'],
          displayColor: '#FF0000',
          joinedAt: '2023-06-15T10:00:00.000Z',
        },
      });
    });

    it('should apply participantGuildInfo to non-active participants', async () => {
      mockPersonaResolver.resolveToUuid
        .mockResolvedValueOnce('resolved-uuid-1')
        .mockResolvedValueOnce('resolved-uuid-2');
      mockPersonaResolver.getPersonaForPrompt
        .mockResolvedValueOnce(personaFixture('Active user content', 'owner-1'))
        .mockResolvedValueOnce(personaFixture('Inactive user content', 'owner-2'));

      const context: ConversationContext = {
        turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
        userId: 'user-123',
        participants: [
          { personaId: 'discord:user1', personaName: 'Active User', isActive: true },
          { personaId: 'discord:user2', personaName: 'Inactive User', isActive: false },
        ],
        activePersonaGuildInfo: {
          roles: ['Admin'],
          displayColor: '#FF0000',
        },
        participantGuildInfo: {
          'resolved-uuid-2': {
            roles: ['Member'],
            displayColor: '#00FF00',
          },
        },
      };

      const result = await retriever.getAllParticipantPersonas(context, testPersonalityId);

      expect(result.size).toBe(2);
      // Active user gets activePersonaGuildInfo
      expect(result.get('resolved-uuid-1')?.guildInfo).toEqual({
        roles: ['Admin'],
        displayColor: '#FF0000',
      });
      // Inactive user gets info from participantGuildInfo (keyed by the resolved UUID)
      expect(result.get('resolved-uuid-2')?.guildInfo).toEqual({
        roles: ['Member'],
        displayColor: '#00FF00',
      });
    });

    it('should return undefined guildInfo for inactive participants not in participantGuildInfo', async () => {
      mockPersonaResolver.resolveToUuid
        .mockResolvedValueOnce('resolved-uuid-1')
        .mockResolvedValueOnce('db-persona-uuid');
      mockPersonaResolver.getPersonaForPrompt
        .mockResolvedValueOnce(personaFixture('Active user content', 'owner-1'))
        .mockResolvedValueOnce(personaFixture('Inactive user content', 'owner-2'));

      const context: ConversationContext = {
        turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
        userId: 'user-123',
        participants: [
          { personaId: 'discord:user1', personaName: 'Active User', isActive: true },
          { personaId: 'db-persona-uuid', personaName: 'DB History User', isActive: false },
        ],
        activePersonaGuildInfo: {
          roles: ['Admin'],
        },
        participantGuildInfo: {
          // Only an unrelated participant's resolved id has info, not db-persona-uuid
          'resolved-uuid-3': { roles: ['VIP'] },
        },
      };

      const result = await retriever.getAllParticipantPersonas(context, testPersonalityId);

      expect(result.size).toBe(2);
      expect(result.get('resolved-uuid-1')?.guildInfo).toBeDefined();
      // DB history user has no guild info (not from extended context)
      expect(result.get('db-persona-uuid')?.guildInfo).toBeUndefined();
    });

    it('looks up participantGuildInfo by the resolved id, not the pre-resolution id', async () => {
      // The two id spaces carry DIFFERENT payloads here, so the assertion
      // names which key space the lookup reads. Keying by the pre-resolution
      // id would return the 'Wrong' entry.
      mockPersonaResolver.resolveToUuid.mockResolvedValueOnce('resolved-uuid-x');
      mockPersonaResolver.getPersonaForPrompt.mockResolvedValueOnce(
        personaFixture('Inactive user content', 'owner-1')
      );

      const context: ConversationContext = {
        turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
        userId: 'user-123',
        participants: [
          { personaId: 'pre-resolution-id', personaName: 'Inactive User', isActive: false },
        ],
        participantGuildInfo: {
          'pre-resolution-id': { roles: ['Wrong'] },
          'resolved-uuid-x': { roles: ['Right'] },
        },
      };

      const result = await retriever.getAllParticipantPersonas(context, testPersonalityId);

      expect(result.get('resolved-uuid-x')?.guildInfo).toEqual({ roles: ['Right'] });
    });

    it('should handle missing participantGuildInfo gracefully', async () => {
      mockPersonaResolver.resolveToUuid
        .mockResolvedValueOnce('resolved-uuid-1')
        .mockResolvedValueOnce('resolved-uuid-2');
      mockPersonaResolver.getPersonaForPrompt
        .mockResolvedValueOnce(personaFixture('Active user content', 'owner-1'))
        .mockResolvedValueOnce(personaFixture('Inactive user content', 'owner-2'));

      const context: ConversationContext = {
        turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
        userId: 'user-123',
        participants: [
          { personaId: 'discord:user1', personaName: 'Active User', isActive: true },
          { personaId: 'discord:user2', personaName: 'Inactive User', isActive: false },
        ],
        activePersonaGuildInfo: { roles: ['Admin'] },
        // No participantGuildInfo provided
      };

      const result = await retriever.getAllParticipantPersonas(context, testPersonalityId);

      expect(result.size).toBe(2);
      expect(result.get('resolved-uuid-1')?.guildInfo).toEqual({ roles: ['Admin'] });
      expect(result.get('resolved-uuid-2')?.guildInfo).toBeUndefined();
    });

    it('should include participant with empty persona content (identity-only)', async () => {
      // Regression guard: a user whose persona has no bio text (e.g., created
      // via api-gateway shell path before their first Discord interaction)
      // must still appear in the participants map — identity (name, pronouns,
      // guild info) is valuable to the LLM even without a bio. Silently
      // dropping them caused a production incident where a new user was
      // absent from <participants> and the AI confused them with another user.
      mockPersonaResolver.resolveToUuid.mockResolvedValueOnce('persona-empty');
      mockPersonaResolver.getPersonaForPrompt.mockResolvedValueOnce(
        personaFixture('', 'owner-1') // empty content — the bug shape
      );

      const context: ConversationContext = {
        turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
        userId: 'user-123',
        participants: [{ personaId: 'persona-empty', personaName: 'New User', isActive: true }],
      };

      const result = await retriever.getAllParticipantPersonas(context, testPersonalityId);

      expect(result.size).toBe(1);
      expect(result.get('persona-empty')).toEqual(
        expect.objectContaining({
          content: '',
          isActive: true,
          personaId: 'persona-empty',
        })
      );
    });

    it('should drop participant only when persona record is truly missing', async () => {
      mockPersonaResolver.resolveToUuid.mockResolvedValueOnce('persona-missing');
      mockPersonaResolver.getPersonaForPrompt.mockResolvedValueOnce(null);

      const context: ConversationContext = {
        turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
        userId: 'user-123',
        participants: [
          { personaId: 'persona-missing', personaName: 'Ghost User', isActive: false },
        ],
      };

      const result = await retriever.getAllParticipantPersonas(context, testPersonalityId);

      expect(result.size).toBe(0);
    });

    it('CANARY: two participants with distinct personaIds and identical names must both appear', async () => {
      // Regression guard for TASK-528: two different Discord users sharing a
      // persona name (different personaId) must both survive into the map —
      // previously the map was keyed by personaName, so the second set()
      // silently overwrote the first and one human vanished from the prompt.
      mockPersonaResolver.resolveToUuid
        .mockResolvedValueOnce('persona-alice-1')
        .mockResolvedValueOnce('persona-alice-2');
      mockPersonaResolver.getPersonaForPrompt
        .mockResolvedValueOnce(personaFixture('Alice #1 content', 'owner-1'))
        .mockResolvedValueOnce(personaFixture('Alice #2 content', 'owner-2'));

      const context: ConversationContext = {
        turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
        userId: 'user-123',
        participants: [
          { personaId: 'persona-alice-1', personaName: 'Alice', isActive: false },
          { personaId: 'persona-alice-2', personaName: 'Alice', isActive: false },
        ],
      };

      const result = await retriever.getAllParticipantPersonas(context, testPersonalityId);

      expect(result.size).toBe(2);
      const personaIds = Array.from(result.values()).map(v => v.personaId);
      expect(personaIds).toContain('persona-alice-1');
      expect(personaIds).toContain('persona-alice-2');
    });

    describe('same-personaId dedup (two sightings of the SAME user under different names)', () => {
      it('keeps the active-speaker sighting even when the later sighting has a longer name', async () => {
        mockPersonaResolver.resolveToUuid
          .mockResolvedValueOnce('persona-lila')
          .mockResolvedValueOnce('persona-lila');
        mockPersonaResolver.getPersonaForPrompt.mockResolvedValueOnce(
          personaFixture('Lila content', 'owner-1')
        );

        const context: ConversationContext = {
          turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
          userId: 'user-123',
          participants: [
            { personaId: 'persona-lila', personaName: 'Lila', isActive: true },
            { personaId: 'persona-lila', personaName: 'Lila Shabbat Nachiel', isActive: false },
          ],
        };

        const result = await retriever.getAllParticipantPersonas(context, testPersonalityId);

        expect(result.size).toBe(1);
        expect(result.get('persona-lila')?.personaName).toBe('Lila');
        expect(result.get('persona-lila')?.isActive).toBe(true);
        // Second sighting was skipped before ever calling getPersonaForPrompt again
        expect(mockPersonaResolver.getPersonaForPrompt).toHaveBeenCalledTimes(1);
      });

      it('keeps the shorter (persona) name over a longer (Discord display) name when neither sighting is active', async () => {
        mockPersonaResolver.resolveToUuid
          .mockResolvedValueOnce('persona-lila')
          .mockResolvedValueOnce('persona-lila');
        mockPersonaResolver.getPersonaForPrompt.mockResolvedValueOnce(
          personaFixture('Lila content', 'owner-1')
        );

        const context: ConversationContext = {
          turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
          userId: 'user-123',
          participants: [
            { personaId: 'persona-lila', personaName: 'Lila', isActive: false },
            { personaId: 'persona-lila', personaName: 'Lila Shabbat Nachiel', isActive: false },
          ],
        };

        const result = await retriever.getAllParticipantPersonas(context, testPersonalityId);

        expect(result.size).toBe(1);
        expect(result.get('persona-lila')?.personaName).toBe('Lila');
      });

      it('replaces a longer first-seen name when a shorter inactive name arrives second', async () => {
        // The mirror of the shorter-name test above: there, the short name was
        // seen FIRST and simply won by being kept. Here the long name lands
        // first, so preferring the short one requires actually REPLACING the
        // existing entry. Every other test in this block puts the short name
        // first, which leaves this replace path unexercised.
        mockPersonaResolver.resolveToUuid
          .mockResolvedValueOnce('persona-lila')
          .mockResolvedValueOnce('persona-lila');
        mockPersonaResolver.getPersonaForPrompt
          .mockResolvedValueOnce(personaFixture('Lila v1', 'owner-1'))
          .mockResolvedValueOnce(personaFixture('Lila v2', 'owner-2'));

        const context: ConversationContext = {
          turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
          userId: 'user-123',
          participants: [
            { personaId: 'persona-lila', personaName: 'Lila Shabbat Nachiel', isActive: false },
            { personaId: 'persona-lila', personaName: 'Lila', isActive: false },
          ],
        };

        const result = await retriever.getAllParticipantPersonas(context, testPersonalityId);

        expect(result.size).toBe(1);
        expect(result.get('persona-lila')?.personaName).toBe('Lila');
      });

      it('keeps the FIRST-seen name when both sightings are the same length', async () => {
        // The tie-break is `<=`, so equal-length names leave the existing entry
        // in place rather than churning it for an equally-good alternative.
        // Pinned because `<` and `<=` are indistinguishable on every other case
        // in this block.
        mockPersonaResolver.resolveToUuid
          .mockResolvedValueOnce('persona-lila')
          .mockResolvedValueOnce('persona-lila');
        mockPersonaResolver.getPersonaForPrompt.mockResolvedValueOnce(
          personaFixture('Lila content', 'owner-1')
        );

        const context: ConversationContext = {
          turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
          userId: 'user-123',
          participants: [
            { personaId: 'persona-lila', personaName: 'Lila', isActive: false },
            { personaId: 'persona-lila', personaName: 'Nyxa', isActive: false },
          ],
        };

        const result = await retriever.getAllParticipantPersonas(context, testPersonalityId);

        expect(result.size).toBe(1);
        expect(result.get('persona-lila')?.personaName).toBe('Lila');
      });

      it('replaces a shorter name with a longer one when the later sighting is the active speaker', async () => {
        mockPersonaResolver.resolveToUuid
          .mockResolvedValueOnce('persona-lila')
          .mockResolvedValueOnce('persona-lila');
        mockPersonaResolver.getPersonaForPrompt
          .mockResolvedValueOnce(personaFixture('Lila content v1', 'owner-1'))
          .mockResolvedValueOnce(personaFixture('Lila content v2', 'owner-2'));

        const context: ConversationContext = {
          turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
          userId: 'user-123',
          participants: [
            { personaId: 'persona-lila', personaName: 'Lila', isActive: false },
            { personaId: 'persona-lila', personaName: 'Lila Shabbat Nachiel', isActive: true },
          ],
        };

        const result = await retriever.getAllParticipantPersonas(context, testPersonalityId);

        expect(result.size).toBe(1);
        expect(result.get('persona-lila')?.personaName).toBe('Lila Shabbat Nachiel');
        expect(result.get('persona-lila')?.isActive).toBe(true);
        expect(result.get('persona-lila')?.content).toBe('Lila content v2');
      });

      it("replaces the losing sighting's guildInfo wholesale rather than merging it", async () => {
        // The map SLOT survives a replace (same key), but the stored object is
        // rebuilt from scratch — the winning (second) sighting supplies its own
        // guildInfo, and the losing (first) sighting's guildInfo is discarded,
        // not merged in. Pins the key-choice comment on the personaMap
        // declaration in MemoryRetriever.ts.
        mockPersonaResolver.resolveToUuid
          .mockResolvedValueOnce('persona-lila')
          .mockResolvedValueOnce('persona-lila');
        mockPersonaResolver.getPersonaForPrompt
          .mockResolvedValueOnce(personaFixture('Lila v1', 'owner-1'))
          .mockResolvedValueOnce(personaFixture('Lila v2', 'owner-2'));

        const context: ConversationContext = {
          turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
          userId: 'user-123',
          participants: [
            { personaId: 'persona-lila', personaName: 'Lila', isActive: false },
            // Second sighting is the active speaker, so it wins and replaces
            // the first sighting's entry (including guildInfo).
            { personaId: 'persona-lila', personaName: 'Lila Shabbat Nachiel', isActive: true },
          ],
          participantGuildInfo: {
            // The losing, non-active first sighting's guildInfo. This fixture
            // cannot show WHICH id the lookup uses — resolveToUuid is mocked as
            // identity here, so pre-resolution and resolved are the same string.
            // (The source indexes by the resolved id; that is not what this
            // test proves, and it is not what this test is for.)
            'persona-lila': { roles: ['Member'] },
          },
          activePersonaGuildInfo: { roles: ['Admin'], displayColor: '#FF0000' },
        };

        const result = await retriever.getAllParticipantPersonas(context, testPersonalityId);

        expect(result.size).toBe(1);
        // Winning (active) sighting's guildInfo — not a merge of both.
        expect(result.get('persona-lila')?.guildInfo).toEqual({
          roles: ['Admin'],
          displayColor: '#FF0000',
        });
        // guildInfo alone would still pass if a future change merged the OTHER
        // fields from the losing sighting. content proves the whole entry was
        // rebuilt, which is what the personaMap comment now claims.
        expect(result.get('persona-lila')?.content).toBe('Lila v2');
        expect(result.get('persona-lila')?.personaName).toBe('Lila Shabbat Nachiel');
      });

      it('keeps a replaced participant in its ORIGINAL roster position', async () => {
        // Map iteration order is the <participants> render order. Overwriting an
        // existing key preserves that key's first-insertion position, so a
        // participant whose name is later replaced does not jump to the end of
        // the roster. Pinned because it is easy to reintroduce a delete+set
        // (which appends) while refactoring the dedup branch.
        mockPersonaResolver.resolveToUuid
          .mockResolvedValueOnce('persona-lila')
          .mockResolvedValueOnce('persona-bob')
          .mockResolvedValueOnce('persona-lila');
        mockPersonaResolver.getPersonaForPrompt
          .mockResolvedValueOnce(personaFixture('Lila v1', 'owner-1'))
          .mockResolvedValueOnce(personaFixture('Bob content', 'owner-2'))
          .mockResolvedValueOnce(personaFixture('Lila v2', 'owner-3'));

        const context: ConversationContext = {
          turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
          userId: 'user-123',
          participants: [
            { personaId: 'persona-lila', personaName: 'Lila', isActive: false },
            { personaId: 'persona-bob', personaName: 'Bob', isActive: false },
            // Third sighting is the active speaker, so it replaces Lila's entry
            { personaId: 'persona-lila', personaName: 'Lila Shabbat Nachiel', isActive: true },
          ],
        };

        const result = await retriever.getAllParticipantPersonas(context, testPersonalityId);

        expect([...result.keys()]).toEqual(['persona-lila', 'persona-bob']);
        expect(result.get('persona-lila')?.personaName).toBe('Lila Shabbat Nachiel');
      });
    });

    describe('participant timezone (owner batched read)', () => {
      // A dedicated prisma mock: the shared module-level mockPrismaClient is a
      // bare object, and only these tests exercise the timezone query.
      function retrieverWithUserFindMany(findMany: ReturnType<typeof vi.fn>): MemoryRetriever {
        return new MemoryRetriever(
          { user: { findMany } } as unknown as PrismaClient,
          mockMemoryManager,
          mockPersonaResolver as unknown as PersonaResolver
        );
      }

      function ownerFixture(ownerId: string) {
        return personaFixture('content', ownerId);
      }

      function twoParticipantContext(): ConversationContext {
        return {
          userId: 'user-123',
          participants: [
            { personaId: 'persona-1', personaName: 'User One', isActive: true },
            { personaId: 'persona-2', personaName: 'User Two', isActive: false },
          ],
        };
      }

      it('crosses the fetched DB timezone into the built ParticipantInfo (seam)', async () => {
        const findMany = vi.fn().mockResolvedValue([
          { id: 'owner-1', timezone: 'Europe/Lisbon' },
          { id: 'owner-2', timezone: 'America/New_York' },
        ]);
        const scopedRetriever = retrieverWithUserFindMany(findMany);
        mockPersonaResolver.resolveToUuid.mockImplementation(async id => id);
        mockPersonaResolver.getPersonaForPrompt
          .mockResolvedValueOnce(ownerFixture('owner-1'))
          .mockResolvedValueOnce(ownerFixture('owner-2'));

        const result = await scopedRetriever.getAllParticipantPersonas(
          twoParticipantContext(),
          testPersonalityId
        );

        // The batched read: one query, both owner ids, bounded by the set size.
        expect(findMany).toHaveBeenCalledTimes(1);
        expect(findMany).toHaveBeenCalledWith({
          where: { id: { in: ['owner-1', 'owner-2'] } },
          select: { id: true, timezone: true },
          take: 2,
        });
        expect(result.get('persona-1')?.timezone).toBe('Europe/Lisbon');
        expect(result.get('persona-2')?.timezone).toBe('America/New_York');
      });

      it('maps DB null to undefined — never set crosses as absent, no UTC guess', async () => {
        const findMany = vi.fn().mockResolvedValue([{ id: 'owner-1', timezone: null }]);
        const scopedRetriever = retrieverWithUserFindMany(findMany);
        mockPersonaResolver.resolveToUuid.mockImplementation(async id => id);
        mockPersonaResolver.getPersonaForPrompt.mockResolvedValue(ownerFixture('owner-1'));

        const result = await scopedRetriever.getAllParticipantPersonas(
          {
            userId: 'user-123',
            participants: [{ personaId: 'persona-1', personaName: 'User One', isActive: true }],
          },
          testPersonalityId
        );

        expect(findMany).toHaveBeenCalledTimes(1);
        const info = result.get('persona-1');
        expect(info).toBeDefined();
        expect(info?.timezone).toBeUndefined();
        expect('timezone' in (info as object)).toBe(false);
      });

      it('skips the timezone query when no participant resolves a persona', async () => {
        const findMany = vi.fn().mockResolvedValue([]);
        const scopedRetriever = retrieverWithUserFindMany(findMany);
        mockPersonaResolver.resolveToUuid.mockImplementation(async id => id);
        mockPersonaResolver.getPersonaForPrompt.mockResolvedValue(null);

        const result = await scopedRetriever.getAllParticipantPersonas(
          twoParticipantContext(),
          testPersonalityId
        );

        expect(findMany).not.toHaveBeenCalled();
        expect(result.size).toBe(0);
      });
    });
  });

  describe('retrieveRelevantMemories', () => {
    const context: ConversationContext = {
      turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
      userId: 'discord-user-123',
    };

    it('should return empty array if persona not found', async () => {
      mockPersonaResolver.resolveForMemory.mockResolvedValue(null);

      const result = await retriever.retrieveRelevantMemories(
        mockPersonality,
        'test query',
        context
      );

      expect(result).toEqual({ memories: [], freshModeEnabled: false });
      expect(mockMemoryManager.queryMemories).not.toHaveBeenCalled();
    });

    it('should return empty memories for an incognito summon', async () => {
      const incognitoContext: ConversationContext = {
        userId: 'discord-user-123',
        summonAnonymity: { kind: 'incognito' },
      };

      const result = await retriever.retrieveRelevantMemories(
        mockPersonality,
        'test query',
        incognitoContext
      );

      expect(result).toEqual({ memories: [], freshModeEnabled: false });
      // Should NOT even resolve persona or query memories
      expect(mockPersonaResolver.resolveForMemory).not.toHaveBeenCalled();
      expect(mockMemoryManager.queryMemories).not.toHaveBeenCalled();
    });

    it('retrieves LTM for a personal summon (even with weigh-in framing)', async () => {
      mockPersonaResolver.resolveForMemory.mockResolvedValue({
        personaId: 'persona-123',
      });
      const mockMemories = [{ pageContent: 'Memory content', metadata: { id: 'mem-1' } }];
      (mockMemoryManager.queryMemories as any).mockResolvedValue(mockMemories);

      // The summon is personal, so LTM retrieval proceeds. isWeighIn is framing
      // only and does not force anonymity — the persona-presence union decides.
      const personalWeighIn: ConversationContext = {
        turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
        userId: 'discord-user-123',
        isWeighIn: true,
        summonAnonymity: {
          kind: 'personal',
          activePersonaId: 'persona-123',
          activePersonaName: 'Vee',
        },
      };

      const result = await retriever.retrieveRelevantMemories(
        mockPersonality,
        'test query',
        personalWeighIn
      );

      expect(result.memories).toEqual(mockMemories);
      expect(mockPersonaResolver.resolveForMemory).toHaveBeenCalled();
      expect(mockMemoryManager.queryMemories).toHaveBeenCalled();
    });

    it('should return empty array when the job mode does not use the past', async () => {
      const result = await retriever.retrieveRelevantMemories(mockPersonality, 'test query', {
        ...context,
        turnMode: { usesPast: false, leavesTrace: true, knowsYou: true },
      });

      expect(result).toEqual({ memories: [], freshModeEnabled: true });
      // Should NOT query memories (or even resolve the persona) when fresh mode is on
      expect(mockPersonaResolver.resolveForMemory).not.toHaveBeenCalled();
      expect(mockMemoryManager.queryMemories).not.toHaveBeenCalled();
    });

    describe.each([
      { usesPast: false, skips: true },
      { usesPast: true, skips: false },
    ])('a job mode (usesPast=$usesPast)', ({ usesPast, skips }) => {
      it('follows the job mode', async () => {
        mockPersonaResolver.resolveForMemory.mockResolvedValue({ personaId: 'persona-123' });
        (mockMemoryManager.queryMemories as any).mockResolvedValue([]);

        const result = await retriever.retrieveRelevantMemories(mockPersonality, 'test query', {
          ...context,
          turnMode: { usesPast, leavesTrace: true, knowsYou: true },
        });

        expect(result.freshModeEnabled).toBe(skips);
        expect(vi.mocked(mockMemoryManager.queryMemories).mock.calls.length > 0).toBe(!skips);
      });
    });

    it('an absent mode reads no past: no persona, no memory query', async () => {
      const result = await retriever.retrieveRelevantMemories(mockPersonality, 'test query', {
        ...context,
        turnMode: undefined,
      });

      expect(result).toEqual({ memories: [], freshModeEnabled: true });
      expect(mockPersonaResolver.resolveForMemory).not.toHaveBeenCalled();
      expect(mockMemoryManager.queryMemories).not.toHaveBeenCalled();
    });

    it('should query memories normally when fresh mode is inactive', async () => {
      mockPersonaResolver.resolveForMemory.mockResolvedValue({
        personaId: 'persona-123',
      });

      const mockMemories = [{ pageContent: 'Memory content', metadata: { id: 'mem-1' } }];
      (mockMemoryManager.queryMemories as any).mockResolvedValue(mockMemories);

      const result = await retriever.retrieveRelevantMemories(
        mockPersonality,
        'test query',
        context
      );

      expect(result).toEqual({
        memories: mockMemories,
        freshModeEnabled: false,
        personaId: 'persona-123',
      });
      // Should query memories when fresh mode is off (no checker = inactive)
      expect(mockMemoryManager.queryMemories).toHaveBeenCalled();
    });

    it('should return empty array if memory manager not available', async () => {
      const retrieverWithoutMemory = new MemoryRetriever(
        mockPrismaClient,
        undefined,
        mockPersonaResolver as unknown as PersonaResolver
      );

      mockPersonaResolver.resolveForMemory.mockResolvedValue({
        personaId: 'persona-123',
      });

      const result = await retrieverWithoutMemory.retrieveRelevantMemories(
        mockPersonality,
        'test query',
        context
      );

      // No memory manager → no episodes, but the persona still resolves (facts
      // path in ConversationalRAGService inherits this personaId).
      expect(result).toEqual({ memories: [], freshModeEnabled: false, personaId: 'persona-123' });
    });

    it('should query memories with correct parameters', async () => {
      mockPersonaResolver.resolveForMemory.mockResolvedValue({
        personaId: 'persona-123',
      });

      const mockMemories = [
        {
          pageContent: 'User likes pizza',
          metadata: {
            id: 'mem-1',
            createdAt: Date.now() - 86400000,
            score: 0.85,
          },
        },
        {
          pageContent: 'User prefers tea over coffee',
          metadata: {
            id: 'mem-2',
            createdAt: Date.now() - 172800000,
            score: 0.75,
          },
        },
      ];

      (mockMemoryManager.queryMemories as any).mockResolvedValue(mockMemories);

      const result = await retriever.retrieveRelevantMemories(
        mockPersonality,
        'What food do I like?',
        context
      );

      expect(result).toEqual({
        memories: mockMemories,
        freshModeEnabled: false,
        personaId: 'persona-123',
      });
      // No configOverrides passed → retrieval params fall back to AI_DEFAULTS
      // (MEMORY_LIMIT=20, MEMORY_SCORE_THRESHOLD=0.5). The old per-personality
      // LlmConfig-column tier was retired; cascade + AI_DEFAULTS are the only sources.
      expect(mockMemoryManager.queryMemories).toHaveBeenCalledWith('What food do I like?', {
        personaId: 'persona-123',
        personalityId: 'personality-123',
        sessionId: undefined,
        limit: 20,
        scoreThreshold: 0.5,
        excludeNewerThan: undefined,
      });
    });

    it('should apply STM/LTM deduplication buffer', async () => {
      mockPersonaResolver.resolveForMemory.mockResolvedValue({
        personaId: 'persona-123',
      });

      const oldestTimestamp = Date.now() - 3600000; // 1 hour ago
      const contextWithHistory: ConversationContext = {
        ...context,
        oldestHistoryTimestamp: oldestTimestamp,
      };

      await retriever.retrieveRelevantMemories(mockPersonality, 'test', contextWithHistory);

      // Should exclude memories newer than (oldestTimestamp - buffer)
      // Buffer is 10000ms (10 seconds) based on AI_DEFAULTS.STM_LTM_BUFFER_MS
      expect(mockMemoryManager.queryMemories).toHaveBeenCalledWith(
        'test',
        expect.objectContaining({
          excludeNewerThan: oldestTimestamp - 10000,
        })
      );
    });

    it('logs historyMessageCount from rawConversationHistory when STM/LTM deduplication is active', async () => {
      mockPersonaResolver.resolveForMemory.mockResolvedValue({
        personaId: 'persona-123',
      });

      const oldestTimestamp = Date.now() - 3600000;
      const contextWithRawHistory: ConversationContext = {
        ...context,
        oldestHistoryTimestamp: oldestTimestamp,
        rawConversationHistory: [
          { role: 'user', content: 'Hello' },
          { role: 'assistant', content: 'Hi there' },
        ],
      };

      await retriever.retrieveRelevantMemories(mockPersonality, 'test', contextWithRawHistory);

      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.objectContaining({ historyMessageCount: 2 }),
        'STM/LTM deduplication active - excluding memories newer than cutoff'
      );
    });

    it('logs hasConversationHistory and historyMessageCount from rawConversationHistory when oldestHistoryTimestamp is absent', async () => {
      mockPersonaResolver.resolveForMemory.mockResolvedValue({
        personaId: 'persona-123',
      });

      const contextWithRawHistory: ConversationContext = {
        ...context,
        rawConversationHistory: [
          { role: 'user', content: 'Hello' },
          { role: 'assistant', content: 'Hi there' },
        ],
      };

      await retriever.retrieveRelevantMemories(mockPersonality, 'test', contextWithRawHistory);

      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          hasConversationHistory: true,
          historyMessageCount: 2,
        }),
        expect.stringContaining('No oldestHistoryTimestamp - STM/LTM deduplication DISABLED.')
      );
    });

    it('exact mode: cutoff = oldest SHIPPED message PLUS buffer (over-retrieve past the boundary)', async () => {
      mockPersonaResolver.resolveForMemory.mockResolvedValue({
        personaId: 'persona-123',
      });

      const oldestShipped = Date.now() - 3600000;
      const contextExact: ConversationContext = {
        ...context,
        // Legacy field present too — exact mode must take precedence over it.
        oldestHistoryTimestamp: oldestShipped - 999999,
        stmLtmCutoffInputs: { oldestSelectedTs: oldestShipped },
      };

      await retriever.retrieveRelevantMemories(mockPersonality, 'test', contextExact);

      expect(mockMemoryManager.queryMemories).toHaveBeenCalledWith(
        'test',
        expect.objectContaining({ excludeNewerThan: oldestShipped + 10000 })
      );
    });

    it('exact mode: refs/cross-channel keep the pessimistic MINUS-buffer bound when older', async () => {
      mockPersonaResolver.resolveForMemory.mockResolvedValue({
        personaId: 'persona-123',
      });

      const oldestShipped = Date.now() - 3600000;
      const oldCrossChannel = oldestShipped - 500000; // older → binding
      const contextExact: ConversationContext = {
        ...context,
        nonHistoryOldestTimestamp: oldCrossChannel,
        stmLtmCutoffInputs: { oldestSelectedTs: oldestShipped },
      };

      await retriever.retrieveRelevantMemories(mockPersonality, 'test', contextExact);

      expect(mockMemoryManager.queryMemories).toHaveBeenCalledWith(
        'test',
        expect.objectContaining({ excludeNewerThan: oldCrossChannel - 10000 })
      );
    });

    it('exact mode: nothing shipped and no refs → NO cutoff (everything-truncated turns keep full LTM coverage)', async () => {
      mockPersonaResolver.resolveForMemory.mockResolvedValue({
        personaId: 'persona-123',
      });

      const contextExact: ConversationContext = {
        ...context,
        // Legacy field present (fetched history existed) but nothing SHIPPED.
        oldestHistoryTimestamp: Date.now() - 3600000,
        stmLtmCutoffInputs: {},
      };

      await retriever.retrieveRelevantMemories(mockPersonality, 'test', contextExact);

      expect(mockMemoryManager.queryMemories).toHaveBeenCalledWith(
        'test',
        expect.objectContaining({ excludeNewerThan: undefined })
      );
    });

    it('should use session context if provided', async () => {
      mockPersonaResolver.resolveForMemory.mockResolvedValue({
        personaId: 'persona-123',
      });

      const contextWithSession: ConversationContext = {
        ...context,
        sessionId: 'session-789',
      };

      await retriever.retrieveRelevantMemories(mockPersonality, 'test', contextWithSession);

      expect(mockMemoryManager.queryMemories).toHaveBeenCalledWith(
        'test',
        expect.objectContaining({
          sessionId: 'session-789',
        })
      );
    });

    describe('with configOverrides', () => {
      const cascadeOverrides: ResolvedConfigOverrides = {
        maxMessages: 30,
        maxAge: null,
        maxImages: 5,
        memoryScoreThreshold: 0.8,
        memoryLimit: 10,
        crossChannelHistoryEnabled: false,
        crossChannelMaxMessages: null,
        sameChannelRenderMode: 'both',
        sameChannelVerbatimExchanges: 10,
        shareLtmAcrossPersonalities: false,
        footerStyle: 'compact',
        voiceResponseMode: 'always' as const,
        voiceTranscriptionEnabled: true,
        shareHistoryAcrossPersonalities: 'always' as const,
        sources: {
          maxMessages: 'user-personality',
          maxAge: 'hardcoded',
          maxImages: 'personality',
          memoryScoreThreshold: 'admin',
          memoryLimit: 'user-default',
          crossChannelHistoryEnabled: 'hardcoded' as const,
          crossChannelMaxMessages: 'hardcoded' as const,
          sameChannelRenderMode: 'hardcoded' as const,
          sameChannelVerbatimExchanges: 'hardcoded' as const,
          shareLtmAcrossPersonalities: 'hardcoded' as const,
          footerStyle: 'hardcoded' as const,
          voiceResponseMode: 'hardcoded' as const,
          voiceTranscriptionEnabled: 'hardcoded' as const,
          shareHistoryAcrossPersonalities: 'hardcoded' as const,
        },
        parentValues: {
          maxMessages: 20,
          maxAge: null,
          maxImages: 10,
          memoryScoreThreshold: 0.5,
          memoryLimit: 20,
          crossChannelHistoryEnabled: false,
          crossChannelMaxMessages: null,
          sameChannelRenderMode: 'both',
          sameChannelVerbatimExchanges: 10,
          shareLtmAcrossPersonalities: false,
          footerStyle: 'compact',
          voiceResponseMode: 'always',
          voiceTranscriptionEnabled: true,
          shareHistoryAcrossPersonalities: 'always',
        },
      };

      it('should exclude personalityId when shareLtmAcrossPersonalities is true in configOverrides', async () => {
        mockPersonaResolver.resolveForMemory.mockResolvedValue({
          personaId: 'persona-123',
        });

        const shareLtmOverrides: ResolvedConfigOverrides = {
          ...cascadeOverrides,
          shareLtmAcrossPersonalities: true,
        };

        await retriever.retrieveRelevantMemories(
          mockPersonality,
          'test',
          context,
          shareLtmOverrides
        );

        expect(mockMemoryManager.queryMemories).toHaveBeenCalledWith(
          'test',
          expect.objectContaining({
            personaId: 'persona-123',
            personalityId: undefined, // Not filtered by personality when sharing
          })
        );
      });

      it('should use cascade memoryLimit and memoryScoreThreshold over AI_DEFAULTS', async () => {
        mockPersonaResolver.resolveForMemory.mockResolvedValue({
          personaId: 'persona-123',
        });

        await retriever.retrieveRelevantMemories(
          mockPersonality,
          'test query',
          context,
          cascadeOverrides
        );

        expect(mockMemoryManager.queryMemories).toHaveBeenCalledWith(
          'test query',
          expect.objectContaining({
            limit: 10, // From cascade, not AI_DEFAULTS' 20
            scoreThreshold: 0.8, // From cascade, not AI_DEFAULTS' 0.5
          })
        );
      });

      it('skips retrieval entirely when cascade memoryLimit is 0 (disabled)', async () => {
        mockPersonaResolver.resolveForMemory.mockResolvedValue({
          personaId: 'persona-123',
        });

        const disabledOverrides: ResolvedConfigOverrides = {
          ...cascadeOverrides,
          memoryLimit: 0,
        };

        const result = await retriever.retrieveRelevantMemories(
          mockPersonality,
          'test query',
          context,
          disabledOverrides
        );

        // 0 must mean "no memories", not "fall through to a downstream
        // default" — the query builder treats a non-positive limit as
        // "use the default", so the skip has to happen here. personaId must
        // be ABSENT like every other skip branch: the fact-retrieval path
        // gates on it, so its omission is what keeps facts (distilled
        // memories) suppressed together with the memories.
        expect(result).toEqual({
          memories: [],
          freshModeEnabled: false,
        });
        expect(result.personaId).toBeUndefined();
        expect(mockMemoryManager.queryMemories).not.toHaveBeenCalled();
      });

      it('should fall back to AI_DEFAULTS when configOverrides is undefined', async () => {
        mockPersonaResolver.resolveForMemory.mockResolvedValue({
          personaId: 'persona-123',
        });

        await retriever.retrieveRelevantMemories(
          mockPersonality,
          'test query',
          context,
          undefined // No cascade overrides
        );

        expect(mockMemoryManager.queryMemories).toHaveBeenCalledWith(
          'test query',
          expect.objectContaining({
            limit: 20, // AI_DEFAULTS.MEMORY_LIMIT (no cascade, retired column tier)
            scoreThreshold: 0.5, // AI_DEFAULTS.MEMORY_SCORE_THRESHOLD
          })
        );
      });

      it('forwards limitOverride and recordRetrieval: false when retrievalOptions is provided', async () => {
        mockPersonaResolver.resolveForMemory.mockResolvedValue({
          personaId: 'persona-123',
        });

        await retriever.retrieveRelevantMemories(
          mockPersonality,
          'test query',
          context,
          cascadeOverrides,
          { limitOverride: 15, recordRetrieval: false }
        );

        expect(mockMemoryManager.queryMemories).toHaveBeenCalledWith(
          'test query',
          expect.objectContaining({
            limit: 15,
            scoreThreshold: 0.8,
            recordRetrieval: false,
          })
        );
      });

      it('applyRetrievalOptions arm: recordRetrieval alone forwards the flag and leaves the limit untouched', async () => {
        mockPersonaResolver.resolveForMemory.mockResolvedValue({
          personaId: 'persona-123',
        });

        await retriever.retrieveRelevantMemories(
          mockPersonality,
          'test query',
          context,
          cascadeOverrides,
          {
            recordRetrieval: false,
          }
        );

        expect(mockMemoryManager.queryMemories).toHaveBeenCalledWith(
          'test query',
          expect.objectContaining({
            limit: 10, // cascade memoryLimit — no limitOverride key was provided
            scoreThreshold: 0.8,
            recordRetrieval: false,
          })
        );
      });

      it('applyRetrievalOptions arm: limitOverride alone overrides the limit without inventing a recordRetrieval key', async () => {
        mockPersonaResolver.resolveForMemory.mockResolvedValue({
          personaId: 'persona-123',
        });

        await retriever.retrieveRelevantMemories(
          mockPersonality,
          'test query',
          context,
          cascadeOverrides,
          {
            limitOverride: 12,
          }
        );

        expect(mockMemoryManager.queryMemories).toHaveBeenCalledWith(
          'test query',
          expect.objectContaining({
            limit: 12,
            scoreThreshold: 0.8,
          })
        );
        // No recordRetrieval key: the adapter's `!== false` default (stamp)
        // must stay selected by the CALLER's silence, not by an injected false.
        const passedOptions = (mockMemoryManager.queryMemories as ReturnType<typeof vi.fn>).mock
          .calls[0]?.[1] as Record<string, unknown>;
        expect(passedOptions.recordRetrieval).toBeUndefined();
      });

      it('forwards channelBudgetOverride based on effectiveMemoryLimit when limitOverride exceeds it with referencedChannels', async () => {
        mockPersonaResolver.resolveForMemory.mockResolvedValue({
          personaId: 'persona-123',
        });

        const contextWithChannels: ConversationContext = {
          ...context,
          referencedChannels: [{ channelId: 'channel-1', channelName: '#general' }],
        };

        await retriever.retrieveRelevantMemories(
          mockPersonality,
          'test query',
          contextWithChannels,
          cascadeOverrides, // memoryLimit: 10
          { limitOverride: 15, recordRetrieval: false }
        );

        expect(mockMemoryManager.queryMemoriesWithChannelScoping).toHaveBeenCalledWith(
          'test query',
          expect.objectContaining({
            limit: 15,
            channelIds: ['channel-1'],
            channelBudgetOverride: 5, // floor(10 * 0.5)
            recordRetrieval: false,
          })
        );
      });

      it('does not set channelBudgetOverride when limitOverride does not exceed effectiveMemoryLimit', async () => {
        mockPersonaResolver.resolveForMemory.mockResolvedValue({
          personaId: 'persona-123',
        });

        const contextWithChannels: ConversationContext = {
          ...context,
          referencedChannels: [{ channelId: 'channel-1', channelName: '#general' }],
        };

        await retriever.retrieveRelevantMemories(
          mockPersonality,
          'test query',
          contextWithChannels,
          cascadeOverrides, // memoryLimit: 10
          { limitOverride: 10, recordRetrieval: false }
        );

        const passedOptions = (
          mockMemoryManager.queryMemoriesWithChannelScoping as ReturnType<typeof vi.fn>
        ).mock.calls[0]?.[1] as Record<string, unknown>;
        expect(passedOptions.channelBudgetOverride).toBeUndefined();
      });

      it('still skips retrieval when memoryLimit is 0 even if retrievalOptions provides limitOverride', async () => {
        mockPersonaResolver.resolveForMemory.mockResolvedValue({
          personaId: 'persona-123',
        });

        const result = await retriever.retrieveRelevantMemories(
          mockPersonality,
          'test query',
          context,
          { ...cascadeOverrides, memoryLimit: 0 },
          { limitOverride: 15, recordRetrieval: false }
        );

        expect(result).toEqual({ memories: [], freshModeEnabled: false });
        expect(result.personaId).toBeUndefined();
        expect(mockMemoryManager.queryMemories).not.toHaveBeenCalled();
      });
    });

    describe('stampRetrievedMemories', () => {
      it('delegates to memoryManager.stampRetrievedMemories', () => {
        const docs = [{ pageContent: 'm1', metadata: { id: 'mem-1' } }];
        retriever.stampRetrievedMemories(docs);

        expect(mockMemoryManager.stampRetrievedMemories).toHaveBeenCalledWith(docs);
      });

      it('is a safe no-op when no memoryManager is configured', () => {
        const noManagerRetriever = new MemoryRetriever(
          mockPrismaClient,
          undefined,
          mockPersonaResolver as unknown as PersonaResolver
        );
        expect(() =>
          noManagerRetriever.stampRetrievedMemories([
            { pageContent: 'm1', metadata: { id: 'mem-1' } },
          ])
        ).not.toThrow();
      });
    });

    it('should use channel-scoped retrieval when channels are referenced', async () => {
      mockPersonaResolver.resolveForMemory.mockResolvedValue({
        personaId: 'persona-123',
      });

      const contextWithChannels: ConversationContext = {
        ...context,
        referencedChannels: [
          { channelId: 'channel-1', channelName: '#general' },
          { channelId: 'channel-2', channelName: '#random' },
        ],
      };

      await retriever.retrieveRelevantMemories(mockPersonality, 'test', contextWithChannels);

      expect(mockMemoryManager.queryMemoriesWithChannelScoping).toHaveBeenCalledWith(
        'test',
        expect.objectContaining({
          channelIds: ['channel-1', 'channel-2'],
        })
      );
      expect(mockMemoryManager.queryMemories).not.toHaveBeenCalled();
    });

    describe('Memory retrieved logging', () => {
      const memoryContent = 'Persona bio content that must never reach a deployed log';

      beforeEach(() => {
        mockPersonaResolver.resolveForMemory.mockResolvedValue({
          personaId: 'persona-123',
        });
        (mockMemoryManager.queryMemories as any).mockResolvedValue([
          { pageContent: memoryContent, metadata: { id: 'mem-1', score: 0.9 } },
        ]);
      });

      function memoryRetrievedFields(): Record<string, unknown> {
        const call = mockLogger.info.mock.calls.find(
          call => call[1] === 'Memory CANDIDATE (pre-filter)'
        );
        expect(call).toBeDefined();
        return call?.[0] as Record<string, unknown>;
      }

      it('omits the content preview by default, keeping the always-on length', async () => {
        await retriever.retrieveRelevantMemories(mockPersonality, 'test query', context);

        const fields = memoryRetrievedFields();
        expect(fields.contentPreview).toBeUndefined();
        expect(fields.contentLength).toBe(memoryContent.length);
        expect(JSON.stringify(mockLogger.info.mock.calls)).not.toContain(memoryContent);
      });

      it('includes the content preview when content previews are enabled', async () => {
        mockConfig.NODE_ENV = 'development';
        mockConfig.LOG_CONTENT_PREVIEWS = true;

        await retriever.retrieveRelevantMemories(mockPersonality, 'test query', context);

        const fields = memoryRetrievedFields();
        expect(fields.contentPreview).toBe(memoryContent);
      });
    });
  });
});

describe('MemoryRetriever persisted guild-info fallback', () => {
  const SERVER = '123456789012345678';
  const STORED = {
    roles: ['Admin'],
    displayColor: '#FF00FF',
    joinedAt: '2024-01-01T00:00:00.000Z',
  };

  let findMany: ReturnType<typeof vi.fn>;
  let retriever: MemoryRetriever;

  function storedRow(userId: string): Record<string, unknown> {
    return {
      userId,
      guildId: SERVER,
      roles: STORED.roles,
      displayColor: STORED.displayColor,
      joinedAt: new Date(STORED.joinedAt),
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    findMany = vi.fn().mockResolvedValue([]);
    retriever = new MemoryRetriever(
      {
        // The timezone read runs for every owner id the fixtures carry
        // ('owner-1'/'owner-2'); [] = no stored timezone for anyone.
        user: { findMany: vi.fn().mockResolvedValue([]) },
        userGuildInfo: { findMany },
      } as unknown as PrismaClient,
      undefined,
      mockPersonaResolver as unknown as PersonaResolver
    );

    mockPersonaResolver.resolveToUuid.mockImplementation(async (id: string) =>
      id === 'discord:user1' ? 'persona-1' : 'persona-2'
    );
    mockPersonaResolver.getPersonaForPrompt.mockImplementation(async (id: string) =>
      personaFixture(`content for ${id}`, id === 'persona-1' ? 'owner-1' : 'owner-2')
    );
  });

  function contextWith(overrides: Partial<ConversationContext> = {}): ConversationContext {
    return {
      userId: 'user-123',
      serverId: SERVER,
      participants: [
        { personaId: 'discord:user1', personaName: 'Active User', isActive: true },
        { personaId: 'discord:user2', personaName: 'Quiet User', isActive: false },
      ],
      ...overrides,
    } as ConversationContext;
  }

  it("fills a participant this turn's fetch did not observe", async () => {
    findMany.mockResolvedValue([storedRow('owner-2')]);

    const result = await retriever.getAllParticipantPersonas(contextWith(), 'personality-123');

    expect(result.get('persona-2')?.guildInfo).toEqual(STORED);
  });

  it('keys the lookup on the OWNING HUMAN, not the persona', async () => {
    await retriever.getAllParticipantPersonas(contextWith(), 'personality-123');

    // Guild membership belongs to the person. Querying by persona id would
    // miss every row, silently, and look exactly like "nothing stored yet".
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { guildId: SERVER, userId: { in: ['owner-1', 'owner-2'] } },
      })
    );
  });

  it('does not overwrite what this turn actually observed', async () => {
    findMany.mockResolvedValue([storedRow('owner-1'), storedRow('owner-2')]);

    const result = await retriever.getAllParticipantPersonas(
      contextWith({
        activePersonaGuildInfo: { roles: ['Live'] },
        participantGuildInfo: { 'persona-2': { roles: ['AlsoLive'] } },
      }),
      'personality-123'
    );

    expect(result.get('persona-1')?.guildInfo).toEqual({ roles: ['Live'] });
    expect(result.get('persona-2')?.guildInfo).toEqual({ roles: ['AlsoLive'] });
  });

  it('treats an empty observation as unobserved', async () => {
    findMany.mockResolvedValue([storedRow('owner-2')]);

    // `{ roles: [] }` is what a null `msg.member` produces. It renders as
    // nothing, so treating it as a real observation would leave the flicker
    // exactly where it was.
    const result = await retriever.getAllParticipantPersonas(
      contextWith({ participantGuildInfo: { 'persona-2': { roles: [] } } }),
      'personality-123'
    );

    expect(result.get('persona-2')?.guildInfo).toEqual(STORED);
  });

  it('skips the query entirely in a DM', async () => {
    await retriever.getAllParticipantPersonas(
      contextWith({ serverId: undefined }),
      'personality-123'
    );

    expect(findMany).not.toHaveBeenCalled();
  });

  it('renders identical bytes whether or not the live guild map was populated', async () => {
    // The acceptance criterion for TASK-651, stated end to end: the two runs
    // differ only in whether this turn's Discord fetch saw the participants,
    // which is precisely the difference that used to cost the whole prompt
    // prefix below <participants>.
    findMany.mockResolvedValue([storedRow('owner-1'), storedRow('owner-2')]);

    const withStoredFallback = await retriever.getAllParticipantPersonas(
      contextWith(),
      'personality-123'
    );
    const withLiveFetch = await retriever.getAllParticipantPersonas(
      contextWith({
        activePersonaGuildInfo: STORED,
        participantGuildInfo: { 'persona-2': STORED },
      }),
      'personality-123'
    );

    expect(formatParticipantsContext(withStoredFallback, 'TestBot')).toBe(
      formatParticipantsContext(withLiveFetch, 'TestBot')
    );
    // Guard against the degenerate pass where neither run rendered guild info.
    expect(formatParticipantsContext(withStoredFallback, 'TestBot')).toContain('<guild_info');
  });
});
