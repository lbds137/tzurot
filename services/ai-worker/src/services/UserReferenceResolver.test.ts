import { describe, it, expect, vi, beforeEach } from 'vitest';
import { UserReferenceResolver } from './UserReferenceResolver.js';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';

// Mock the logger — a hoisted singleton so log-field assertions can inspect it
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
  return {
    ...actual,
    createLogger: vi.fn(() => mockLogger),
  };
});

const SHAPES_USER_ID = '98a94b95-cbd0-430b-8be2-602e1c75d8b0';
const OTHER_SHAPES_USER_ID = '11111111-2222-3333-4444-555555555555';

function makePersonality(overrides: Partial<Record<string, string>>): LoadedPersonality {
  return {
    id: 'personality-1',
    name: 'TestBot',
    systemPrompt: '',
    ...overrides,
  } as unknown as LoadedPersonality;
}

describe('UserReferenceResolver', () => {
  let resolver: UserReferenceResolver;
  let mockPrisma: {
    shapesPersonaMapping: {
      findMany: ReturnType<typeof vi.fn>;
    };
    user: {
      findMany: ReturnType<typeof vi.fn>;
    };
  };

  beforeEach(() => {
    vi.clearAllMocks();

    mockPrisma = {
      shapesPersonaMapping: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      user: {
        findMany: vi.fn().mockResolvedValue([]),
      },
    };

    resolver = new UserReferenceResolver(mockPrisma as unknown as PrismaClient);
  });

  describe('resolvePersonalityReferences', () => {
    it('replaces an imported mention in a profile field with the mapped persona name', async () => {
      mockPrisma.shapesPersonaMapping.findMany.mockResolvedValue([
        {
          shapesUserId: SHAPES_USER_ID,
          persona: {
            id: 'persona-uuid',
            name: 'lbds137',
            preferredName: 'Lila',
            pronouns: null,
            content: '',
          },
        },
      ]);

      const result = await resolver.resolvePersonalityReferences(
        makePersonality({ systemPrompt: `Hello @[lbds137](user:${SHAPES_USER_ID}), friend.` })
      );

      expect(result.systemPrompt).toBe('Hello Lila, friend.');
    });

    it('issues one query per field, covering every mention in that field', async () => {
      mockPrisma.shapesPersonaMapping.findMany.mockResolvedValue([]);

      await resolver.resolvePersonalityReferences(
        makePersonality({
          systemPrompt: `@[a](user:${SHAPES_USER_ID}) and @[b](user:${SHAPES_USER_ID}) and @[c](user:${OTHER_SHAPES_USER_ID})`,
        })
      );

      expect(mockPrisma.shapesPersonaMapping.findMany).toHaveBeenCalledTimes(1);
      expect(mockPrisma.shapesPersonaMapping.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { shapesUserId: { in: [SHAPES_USER_ID, OTHER_SHAPES_USER_ID] } },
        })
      );
    });

    it('keeps the written name when the uuid is unmapped', async () => {
      mockPrisma.shapesPersonaMapping.findMany.mockResolvedValue([]);

      const result = await resolver.resolvePersonalityReferences(
        makePersonality({ systemPrompt: `Hi @[alice](user:${SHAPES_USER_ID}).` })
      );

      expect(result.systemPrompt).toBe('Hi alice.');
    });

    it('keeps the written name when the mapping query fails', async () => {
      mockPrisma.shapesPersonaMapping.findMany.mockRejectedValue(new Error('db down'));

      const result = await resolver.resolvePersonalityReferences(
        makePersonality({ systemPrompt: `Hi @[alice](user:${SHAPES_USER_ID}).` })
      );

      expect(result.systemPrompt).toBe('Hi alice.');
    });

    it('does not query when a field holds no imported mention', async () => {
      const result = await resolver.resolvePersonalityReferences(
        makePersonality({ systemPrompt: 'No mentions here.' })
      );

      expect(mockPrisma.shapesPersonaMapping.findMany).not.toHaveBeenCalled();
      expect(result.systemPrompt).toBe('No mentions here.');
    });

    it('leaves an @username, a discord mention and an e-mail address byte-identical, without any lookup', async () => {
      const text =
        'Ping @someuser, <@123456789012345678> or <@!123456789012345678>. a@b.com @everyone';
      // A fake database that would return an account for these forms, if asked
      mockPrisma.user.findMany.mockResolvedValue([
        {
          discordId: '123456789012345678',
          username: 'someuser',
          defaultPersona: {
            id: 'persona-uuid',
            name: 'someone',
            preferredName: 'Someone',
            pronouns: null,
            content: '',
          },
        },
      ]);

      const result = await resolver.resolvePersonalityReferences(
        makePersonality({ systemPrompt: text })
      );

      expect(result.systemPrompt).toBe(text);
      expect(mockPrisma.user.findMany).not.toHaveBeenCalled();
      expect(mockPrisma.shapesPersonaMapping.findMany).not.toHaveBeenCalled();
    });

    it('inserts a persona name containing $& and $1 literally', async () => {
      mockPrisma.shapesPersonaMapping.findMany.mockResolvedValue([
        {
          shapesUserId: SHAPES_USER_ID,
          persona: {
            id: 'persona-uuid',
            name: 'x',
            preferredName: 'A$&B$1C',
            pronouns: null,
            content: '',
          },
        },
      ]);

      const result = await resolver.resolvePersonalityReferences(
        makePersonality({ systemPrompt: `@[a](user:${SHAPES_USER_ID})` })
      );

      expect(result.systemPrompt).toBe('A$&B$1C');
    });

    it('does not mutate the input personality', async () => {
      mockPrisma.shapesPersonaMapping.findMany.mockResolvedValue([
        {
          shapesUserId: SHAPES_USER_ID,
          persona: {
            id: 'persona-uuid',
            name: 'x',
            preferredName: 'Lila',
            pronouns: null,
            content: '',
          },
        },
      ]);
      const input = makePersonality({ systemPrompt: `@[a](user:${SHAPES_USER_ID})` });

      const result = await resolver.resolvePersonalityReferences(input);

      expect(result).not.toBe(input);
      expect(result.systemPrompt).toBe('Lila');
      expect(input.systemPrompt).toBe(`@[a](user:${SHAPES_USER_ID})`);
    });

    it('logs one info line per personality with a count and persona ids, never names', async () => {
      mockPrisma.shapesPersonaMapping.findMany.mockResolvedValue([
        {
          shapesUserId: SHAPES_USER_ID,
          persona: {
            id: 'persona-uuid',
            name: 'lbds137',
            preferredName: 'Lila',
            pronouns: null,
            content: '',
          },
        },
      ]);

      await resolver.resolvePersonalityReferences(
        makePersonality({
          systemPrompt: `@[a](user:${SHAPES_USER_ID})`,
          characterInfo: `@[a](user:${SHAPES_USER_ID})`,
        })
      );

      expect(mockLogger.info).toHaveBeenCalledTimes(1);
      expect(mockLogger.info).toHaveBeenCalledWith(
        { personalityId: 'personality-1', count: 1, personaIds: ['persona-uuid'] },
        'Resolved user references across personality fields'
      );
      const logged = JSON.stringify(mockLogger.info.mock.calls);
      expect(logged).not.toContain('Lila');
      expect(logged).not.toContain('lbds137');
    });

    it('logs no info line when no mention resolved to a persona', async () => {
      mockPrisma.shapesPersonaMapping.findMany.mockResolvedValue([]);

      await resolver.resolvePersonalityReferences(
        makePersonality({ systemPrompt: `@[a](user:${SHAPES_USER_ID})` })
      );

      expect(mockLogger.info).not.toHaveBeenCalled();
    });

    it('logs a warn per failed field and an aggregated error, and still resolves the other fields', async () => {
      mockPrisma.shapesPersonaMapping.findMany.mockResolvedValue([
        {
          shapesUserId: SHAPES_USER_ID,
          persona: {
            id: 'persona-uuid',
            name: 'x',
            preferredName: 'Lila',
            pronouns: null,
            content: '',
          },
        },
      ]);
      const resolverWithFailure = resolver as unknown as {
        resolveField: (text: string, ids: Set<string>) => Promise<string>;
      };
      const original = resolverWithFailure.resolveField.bind(resolver);
      vi.spyOn(resolverWithFailure, 'resolveField').mockImplementation(
        async (text: string, ids: Set<string>) => {
          if (text.startsWith('BROKEN')) {
            throw new Error('field failure');
          }
          return original(text, ids);
        }
      );

      const result = await resolver.resolvePersonalityReferences(
        makePersonality({
          systemPrompt: 'BROKEN',
          characterInfo: `@[a](user:${SHAPES_USER_ID})`,
        })
      );

      expect(result.characterInfo).toBe('Lila');
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ field: 'systemPrompt', personalityId: 'personality-1' }),
        'Failed to resolve user references in personality field'
      );
      expect(mockLogger.error).toHaveBeenCalledWith(
        { failedFields: ['systemPrompt'], failedCount: 1, personalityId: 'personality-1' },
        'Some personality fields failed to resolve user references'
      );
    });
  });
});
