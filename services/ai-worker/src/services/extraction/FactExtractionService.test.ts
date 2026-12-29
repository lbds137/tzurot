import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { ApiErrorCategory } from '@tzurot/common-types/constants/error';
import { JobType } from '@tzurot/common-types/constants/queue';
import {
  registerSystemSettings,
  resetSystemSettingsRegistration,
  type SystemSettingsService,
} from '@tzurot/common-types/services/SystemSettingsService';
import type { FactExtractionJobData } from '@tzurot/common-types/types/jobs';
import {
  EXTRACTION_MAX_TOKENS,
  FactExtractionService,
  hasEntityOverlap,
  ExtractionProviderBusyError,
  invokeExtractionModel,
} from './FactExtractionService.js';
import { hashErasedEntityName } from '@tzurot/common-types/utils/erasedEntityNames';
import { generateFactExtractionJobUuid } from '@tzurot/common-types/utils/deterministicUuid';
import type { FactStore, SimilarFact } from './FactStore.js';
import type { ExtractionBudget } from './ExtractionBudget.js';
import type { SystemModelResult } from '../systemModel/systemModelCall.js';
import { invokeSystemModel } from '../systemModel/systemModelCall.js';
import { AIProvider } from '@tzurot/common-types/constants/ai';

const { mockLoggerWarn, mockLoggerInfo } = vi.hoisted(() => ({
  mockLoggerWarn: vi.fn(),
  mockLoggerInfo: vi.fn(),
}));
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      info: mockLoggerInfo,
      warn: mockLoggerWarn,
      error: vi.fn(),
      debug: vi.fn(),
    }),
  };
});

vi.mock('../systemModel/systemModelCall.js', () => ({
  invokeSystemModel: vi.fn(),
}));

const PERSONALITY = '4f9b0f66-0000-4000-8000-0000000000aa';
const PERSONA_A = '4f9b0f66-0000-4000-8000-0000000000bb';
const PERSONA_B = '4f9b0f66-0000-4000-8000-0000000000cc';
const MEM = (n: number): string =>
  `4f9b0f66-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;

const job: FactExtractionJobData = {
  requestId: 'req-1',
  jobType: JobType.FactExtraction,
  responseDestination: { type: 'api' },
  version: 1,
  channelId: 'chan-1',
  personalityId: PERSONALITY,
  sourceMemoryIds: [MEM(1), MEM(2)],
  windowStart: MEM(1),
};

interface Setup {
  service: FactExtractionService;
  factStore: FactStore;
  budget: ExtractionBudget;
  invokeModel: ReturnType<typeof vi.fn>;
  commitMock: ReturnType<typeof vi.fn>;
  usageCreateMock: ReturnType<typeof vi.fn>;
  prisma: PrismaClient;
}

function makeSetup(options: {
  episodes?: unknown[];
  modelResponse?: string | Error;
  budgetAllowed?: boolean;
  /** tier defaults to 'observed' — set 'corrected' to exercise the tier shield. */
  similarFacts?: (Omit<SimilarFact, 'tier'> & { tier?: string })[];
  forgottenFacts?: { id: string; entityTags: string[]; similarity: number }[];
  knownFacts?: {
    id: string;
    statement: string;
    entityTags: string[];
    isLocked: boolean;
    tier?: string;
  }[];
}): Setup {
  const episodes = options.episodes ?? [
    {
      id: MEM(1),
      content: '{user}: my cat is Miso',
      personaId: PERSONA_A,
      isFiction: false,
      createdAt: new Date('2026-01-10T00:00:00Z'),
    },
    {
      id: MEM(2),
      content: '{user}: I love tea',
      personaId: PERSONA_A,
      isFiction: false,
      createdAt: new Date('2026-01-12T00:00:00Z'),
    },
  ];
  const usageCreateMock = vi.fn().mockResolvedValue({});
  const prisma = {
    memory: { findMany: vi.fn().mockResolvedValue(episodes) },
    persona: { findUnique: vi.fn().mockResolvedValue({ ownerId: 'user-uuid-1' }) },
    usageLog: { create: usageCreateMock },
    erasedEntitySuppression: { findMany: vi.fn().mockResolvedValue([]) },
  } as unknown as PrismaClient;

  const commitMock = vi
    .fn()
    .mockImplementation(async (input: { memoryIds: string[]; facts: unknown[] }) => ({
      claimedCount: input.memoryIds.length,
      writtenCount: input.facts.length,
    }));
  const withTier = <T extends { tier?: string }>(facts: T[]): (T & { tier: string })[] =>
    facts.map(f => ({ ...f, tier: f.tier ?? 'observed' }));
  const factStore = {
    getRecentActiveFacts: vi.fn().mockResolvedValue(withTier(options.knownFacts ?? [])),
    findSimilarActiveFacts: vi.fn().mockResolvedValue(withTier(options.similarFacts ?? [])),
    findForgottenFacts: vi.fn().mockResolvedValue(options.forgottenFacts ?? []),
    embedStatement: vi.fn().mockResolvedValue(new Array(384).fill(0.1)),
    commitExtractionGroup: commitMock,
  } as unknown as FactStore;

  const budget = {
    tryConsume: vi.fn().mockResolvedValue(options.budgetAllowed ?? true),
    refund: vi.fn().mockResolvedValue(undefined),
  } as unknown as ExtractionBudget;

  const invokeModel =
    options.modelResponse instanceof Error
      ? vi.fn().mockRejectedValue(options.modelResponse)
      : vi.fn().mockResolvedValue({
          content:
            options.modelResponse ??
            JSON.stringify({
              facts: [
                {
                  statement: "Alice's cat is named Miso",
                  entityTags: ['user:alice', 'pet:miso'],
                  salience: 0.7,
                  supersedesIndex: null,
                },
              ],
            }),
          tokensIn: 120,
          tokensOut: 40,
          provider: 'openrouter',
        });

  const service = new FactExtractionService(prisma, factStore, budget, invokeModel);
  return { service, factStore, budget, invokeModel, commitMock, usageCreateMock, prisma };
}

describe('FactExtractionService', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('extracts and commits a fact group atomically with full-list jobId and factsExtractedAt: null filter', async () => {
    const s = makeSetup({});

    const written = await s.service.processBatch(job);

    expect(written).toBe(1);
    expect(s.prisma.memory.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          factsExtractedAt: null,
        }),
      })
    );
    // Assert the seam: scope + statement + provenance + evidence time cross
    // to the store (validFrom = the NEWEST source episode's createdAt).
    expect(s.commitMock).toHaveBeenCalledWith(
      expect.objectContaining({
        personalityId: PERSONALITY,
        personaId: PERSONA_A,
        memoryIds: [MEM(1), MEM(2)],
        forceReextract: false,
        facts: [
          expect.objectContaining({
            fact: expect.objectContaining({
              personalityId: PERSONALITY,
              personaId: PERSONA_A,
              statement: "Alice's cat is named Miso",
              sourceMemoryIds: [MEM(1), MEM(2)],
              extractionJobId: generateFactExtractionJobUuid('chan-1', PERSONALITY, [
                MEM(1),
                MEM(2),
              ]),
              validFrom: new Date('2026-01-12T00:00:00Z'),
            }),
            supersededIds: [],
            embedding: expect.any(Array),
          }),
        ],
      })
    );
  });

  it('uses explicit bullmqJobId for extractionJobId when provided and omits factsExtractedAt filter on forceReextract', async () => {
    const s = makeSetup({});

    await s.service.processBatch({ ...job, forceReextract: true }, 'bullmq-job-42');

    const findManyArg = vi.mocked(s.prisma.memory.findMany).mock.calls[0][0] as {
      where: Record<string, unknown>;
    };
    expect(findManyArg.where).not.toHaveProperty('factsExtractedAt');
    expect(s.commitMock).toHaveBeenCalledWith(
      expect.objectContaining({
        forceReextract: true,
        facts: [
          expect.objectContaining({
            fact: expect.objectContaining({ extractionJobId: 'bullmq-job-42' }),
          }),
        ],
      })
    );
  });

  it('stamps validFrom from the newest source episode even when episodes arrive out of order', async () => {
    const s = makeSetup({
      episodes: [
        {
          id: MEM(1),
          content: '{user}: newest first for some reason',
          personaId: PERSONA_A,
          isFiction: false,
          createdAt: new Date('2026-03-05T00:00:00Z'),
        },
        {
          id: MEM(2),
          content: '{user}: older episode',
          personaId: PERSONA_A,
          isFiction: false,
          createdAt: new Date('2026-01-02T00:00:00Z'),
        },
      ],
    });

    await s.service.processBatch(job);

    expect(s.commitMock).toHaveBeenCalledWith(
      expect.objectContaining({
        facts: [
          expect.objectContaining({
            fact: expect.objectContaining({ validFrom: new Date('2026-03-05T00:00:00Z') }),
          }),
        ],
      })
    );
  });

  it('budget denial skips the group BEFORE any model call (tripwire order)', async () => {
    const s = makeSetup({ budgetAllowed: false });

    const written = await s.service.processBatch(job);

    expect(written).toBe(0);
    expect(s.invokeModel).not.toHaveBeenCalled();
    expect(s.commitMock).not.toHaveBeenCalled();
  });

  it('budgetExempt jobs (backfill) bypass the tripwire entirely — even a denied budget', async () => {
    const s = makeSetup({ budgetAllowed: false }); // would deny if consulted

    const written = await s.service.processBatch({ ...job, budgetExempt: true });

    expect(s.budget.tryConsume).not.toHaveBeenCalled();
    expect(written).toBe(1); // extraction proceeded
  });

  it('budgetExempt busy path refunds NOTHING (no unit was consumed)', async () => {
    const s = makeSetup({
      modelResponse: Object.assign(new Error('Too many requests'), { status: 429 }),
    });

    await expect(s.service.processBatch({ ...job, budgetExempt: true })).rejects.toThrow(
      ExtractionProviderBusyError
    );

    expect(s.budget.tryConsume).not.toHaveBeenCalled();
    expect(s.budget.refund).not.toHaveBeenCalled(); // asymmetric refund would corrupt the counter
  });

  it('fail-to-skip: malformed JSON writes nothing and does NOT commit done stamp', async () => {
    const s = makeSetup({ modelResponse: 'sorry, I cannot do that' });

    const written = await s.service.processBatch(job);

    expect(written).toBe(0);
    expect(s.commitMock).not.toHaveBeenCalled();
  });

  it('fail-to-skip: schema-invalid response writes nothing and does NOT commit done stamp', async () => {
    const s = makeSetup({
      modelResponse: JSON.stringify({ facts: [{ statement: '', salience: 5 }] }),
    });

    const written = await s.service.processBatch(job);

    expect(written).toBe(0);
    expect(s.commitMock).not.toHaveBeenCalled();
  });

  it('zero-result response still commits empty facts to stamp episodes done (AC #4)', async () => {
    const s = makeSetup({ modelResponse: JSON.stringify({ facts: [] }) });

    const written = await s.service.processBatch(job);

    expect(written).toBe(0);
    expect(s.commitMock).toHaveBeenCalledWith(
      expect.objectContaining({
        memoryIds: [MEM(1), MEM(2)],
        facts: [],
      })
    );
  });

  it('fail-to-skip: model error writes nothing, does not throw, and does NOT commit done stamp', async () => {
    const s = makeSetup({ modelResponse: new Error('provider 500') });

    await expect(s.service.processBatch(job)).resolves.toBe(0);
    expect(s.commitMock).not.toHaveBeenCalled();
  });

  it('resolves an LLM-named supersession index to the known fact id', async () => {
    const known = [
      {
        id: 'fact-old-1',
        statement: 'Alice has no pets',
        entityTags: ['user:alice'],
        isLocked: false,
      },
    ];
    const s = makeSetup({
      knownFacts: known,
      modelResponse: JSON.stringify({
        facts: [
          {
            statement: "Alice's cat is named Miso",
            entityTags: ['user:alice'],
            salience: 0.7,
            supersedesIndex: 0,
          },
        ],
      }),
    });

    await s.service.processBatch(job);

    expect(s.commitMock).toHaveBeenCalledWith(
      expect.objectContaining({
        facts: [expect.objectContaining({ supersededIds: ['fact-old-1'] })],
      })
    );
  });

  it('ignores an out-of-range supersession index (model noise, not a crash)', async () => {
    const s = makeSetup({
      knownFacts: [{ id: 'fact-old-1', statement: 'x', entityTags: [], isLocked: false }],
      modelResponse: JSON.stringify({
        facts: [
          {
            statement: 'New fact',
            entityTags: ['user:alice'],
            salience: 0.5,
            supersedesIndex: 7,
          },
        ],
      }),
    });

    await s.service.processBatch(job);

    expect(s.commitMock).toHaveBeenCalledWith(
      expect.objectContaining({
        facts: [expect.objectContaining({ supersededIds: [] })],
      })
    );
  });

  it('never auto-supersedes a LOCKED fact — by index or by similarity', async () => {
    const s = makeSetup({
      knownFacts: [
        {
          id: 'locked-fact',
          statement: 'Protected fact',
          entityTags: ['user:alice'],
          isLocked: true,
        },
      ],
      similarFacts: [
        {
          id: 'locked-similar',
          statement: 'Alice has a cat',
          entityTags: ['user:alice'],
          similarity: 0.95,
          isLocked: true,
          personalityId: PERSONALITY,
          personalityName: 'TestBot',
        },
      ],
      modelResponse: JSON.stringify({
        facts: [
          {
            statement: "Alice's cat is named Miso",
            entityTags: ['user:alice'],
            salience: 0.7,
            supersedesIndex: 0, // names the locked fact — must be ignored
          },
        ],
      }),
    });

    await s.service.processBatch(job);

    expect(s.commitMock).toHaveBeenCalledWith(
      expect.objectContaining({
        facts: [
          expect.objectContaining({
            supersededIds: [],
            protectedConflictIds: ['locked-fact', 'locked-similar'],
          }),
        ],
      })
    );
  });

  it('never auto-supersedes a user-authored CORRECTED fact — by index or by similarity', async () => {
    // Corrections are unlocked (no unlock ceremony to re-correct), so the TIER
    // is the shield that must hold at target-resolution time.
    const s = makeSetup({
      knownFacts: [
        {
          id: 'corrected-fact',
          statement: 'User-corrected fact',
          entityTags: ['user:alice'],
          isLocked: false,
          tier: 'corrected',
        },
      ],
      similarFacts: [
        {
          id: 'corrected-similar',
          statement: 'Alice has a cat',
          entityTags: ['user:alice'],
          similarity: 0.95,
          isLocked: false,
          tier: 'corrected',
          personalityId: PERSONALITY,
          personalityName: 'TestBot',
        },
      ],
      modelResponse: JSON.stringify({
        facts: [
          {
            statement: "Alice's cat is named Miso",
            entityTags: ['user:alice'],
            salience: 0.7,
            supersedesIndex: 0, // names the corrected fact — must be ignored
          },
        ],
      }),
    });

    await s.service.processBatch(job);

    expect(s.commitMock).toHaveBeenCalledWith(
      expect.objectContaining({
        facts: [
          expect.objectContaining({
            supersededIds: [],
            protectedConflictIds: ['corrected-fact', 'corrected-similar'],
          }),
        ],
      })
    );
  });

  it('similarity fallback supersedes only above-threshold candidates WITH entity overlap', async () => {
    const s = makeSetup({
      similarFacts: [
        {
          id: 'similar-overlap',
          statement: 'Alice has a cat',
          entityTags: ['user:alice'],
          similarity: 0.93,
          isLocked: false,
          personalityId: PERSONALITY,
          personalityName: 'TestBot',
        },
        {
          id: 'similar-wrong-entity',
          statement: 'Bob has a cat',
          entityTags: ['user:bob'],
          similarity: 0.92,
          isLocked: false,
          personalityId: PERSONALITY,
          personalityName: 'TestBot',
        },
        {
          id: 'similar-below-threshold',
          statement: 'Alice enjoys gardening',
          entityTags: ['user:alice'],
          similarity: 0.5,
          isLocked: false,
          personalityId: PERSONALITY,
          personalityName: 'TestBot',
        },
      ],
    });

    await s.service.processBatch(job);

    expect(s.commitMock).toHaveBeenCalledWith(
      expect.objectContaining({
        facts: [expect.objectContaining({ supersededIds: ['similar-overlap'] })],
      })
    );
  });

  it('drops a restatement of a forgotten fact but still commits the group', async () => {
    const s = makeSetup({
      forgottenFacts: [{ id: 'forgotten-1', entityTags: ['user:alice'], similarity: 0.95 }],
    });

    await s.service.processBatch(job);

    expect(s.factStore.findForgottenFacts).toHaveBeenCalledWith(
      expect.any(Array),
      PERSONALITY,
      PERSONA_A,
      new Date('2026-01-12T00:00:00Z')
    );
    expect(s.commitMock).toHaveBeenCalledWith(
      expect.objectContaining({ memoryIds: [MEM(1), MEM(2)], facts: [] })
    );
  });

  it('keeps a fact whose forgotten neighbor is below the floor or about another subject', async () => {
    const s = makeSetup({
      forgottenFacts: [
        { id: 'far', entityTags: ['user:alice'], similarity: 0.5 },
        { id: 'other-subject', entityTags: ['user:bob'], similarity: 0.95 },
      ],
    });

    await s.service.processBatch(job);

    expect(s.commitMock).toHaveBeenCalledWith(
      expect.objectContaining({ facts: [expect.any(Object)] })
    );
  });

  it('groups a multi-persona batch and extracts per scope', async () => {
    const s = makeSetup({
      episodes: [
        {
          id: MEM(1),
          content: 'a',
          personaId: PERSONA_A,
          isFiction: false,
          createdAt: new Date('2026-01-10T00:00:00Z'),
        },
        {
          id: MEM(2),
          content: 'b',
          personaId: PERSONA_B,
          isFiction: false,
          createdAt: new Date('2026-01-11T00:00:00Z'),
        },
      ],
    });

    await s.service.processBatch(job);

    expect(s.invokeModel).toHaveBeenCalledTimes(2);
    const scopes = vi.mocked(s.factStore.getRecentActiveFacts).mock.calls.map(c => c[1] as string);
    expect(scopes).toEqual(expect.arrayContaining([PERSONA_A, PERSONA_B]));

    // Provenance is GROUP-scoped: persona A's fact must not carry persona B's
    // episode ids (they merely share the batch window).
    const provenanceByPersona = s.commitMock.mock.calls.map(c => {
      const arg = c[0] as {
        personaId: string;
        memoryIds: string[];
        facts: { fact: { personaId: string; sourceMemoryIds: string[] } }[];
      };
      return {
        personaId: arg.personaId,
        memoryIds: arg.memoryIds,
        sourceMemoryIds: arg.facts[0].fact.sourceMemoryIds,
      };
    });
    expect(provenanceByPersona).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          personaId: PERSONA_A,
          memoryIds: [MEM(1)],
          sourceMemoryIds: [MEM(1)],
        }),
        expect.objectContaining({
          personaId: PERSONA_B,
          memoryIds: [MEM(2)],
          sourceMemoryIds: [MEM(2)],
        }),
      ])
    );
  });

  it('a failed prepare/embedding aborts the group before committing (no partial facts, no done stamp)', async () => {
    const s = makeSetup({
      modelResponse: JSON.stringify({
        facts: [
          { statement: 'Fact one', entityTags: ['user:a'], salience: 0.5, supersedesIndex: null },
          { statement: 'Fact two', entityTags: ['user:a'], salience: 0.5, supersedesIndex: null },
        ],
      }),
    });
    vi.mocked(s.factStore.embedStatement)
      .mockResolvedValueOnce(new Array(384).fill(0.1))
      .mockRejectedValueOnce(new Error('embedding failed'));

    await expect(s.service.processBatch(job)).rejects.toThrow('embedding failed');
    expect(s.commitMock).not.toHaveBeenCalled();
  });
});

describe('referenced content stays out of the extraction prompt', () => {
  const UNSPLITTABLE =
    '{user}: first\n\n[Referenced content: inner block]\n{assistant}: second\n\n[Referenced content: outer block]';
  const episode = (id: string, content: string) => ({
    id,
    content,
    personaId: PERSONA_A,
    isFiction: false,
    createdAt: new Date('2026-01-10T00:00:00Z'),
  });

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('a quote at the end of the user part is dropped from the prompt, the turns kept', async () => {
    const s = makeSetup({
      episodes: [
        episode(
          MEM(1),
          '{user}: look at this\n\n[Referenced content: SECRET QUOTE]\n{assistant}: neat find'
        ),
      ],
    });

    await s.service.processBatch(job);

    const prompt = s.invokeModel.mock.calls[0][0] as string;
    expect(prompt).toContain('<excerpt>\n{user}: look at this\n{assistant}: neat find\n</excerpt>');
    expect(prompt).not.toContain('SECRET QUOTE');
  });

  it('a legacy quote at the end of the whole content is dropped from the prompt', async () => {
    const s = makeSetup({
      episodes: [episode(MEM(1), '{user}: hi\n{assistant}: reply\n\n[Referenced content: LEGACY]')],
    });

    await s.service.processBatch(job);

    const prompt = s.invokeModel.mock.calls[0][0] as string;
    expect(prompt).toContain('<excerpt>\n{user}: hi\n{assistant}: reply\n</excerpt>');
    expect(prompt).not.toContain('LEGACY');
  });

  it('a quote line the user typed is preserved wrapped in <shared_text kind="quote">', async () => {
    const s = makeSetup({
      episodes: [episode(MEM(1), '{user}: hi\n> typed quote\n{assistant}: reply')],
    });

    await s.service.processBatch(job);

    const prompt = s.invokeModel.mock.calls[0][0] as string;
    expect(prompt).toContain(
      '<excerpt>\n{user}: hi\n<shared_text kind="quote">typed quote</shared_text>\n{assistant}: reply\n</excerpt>'
    );
  });

  it('an off-template episode without a marker reaches the prompt inside <excerpt>', async () => {
    const s = makeSetup({ episodes: [episode(MEM(1), 'just a free-form note')] });

    await s.service.processBatch(job);

    const prompt = s.invokeModel.mock.calls[0][0] as string;
    expect(prompt).toContain('<excerpt>\njust a free-form note\n</excerpt>');
    expect(s.commitMock).toHaveBeenCalledWith(expect.objectContaining({ memoryIds: [MEM(1)] }));
  });

  it('a block that cannot be split is left out of the prompt, its id still stamped (normal mode)', async () => {
    const s = makeSetup({
      episodes: [episode(MEM(1), UNSPLITTABLE), episode(MEM(2), '{user}: I love tea')],
    });

    await s.service.processBatch(job);

    const prompt = s.invokeModel.mock.calls[0][0] as string;
    expect(prompt).not.toContain('inner block');
    expect(prompt).not.toContain('outer block');
    expect(prompt).toContain('<excerpt>\n{user}: I love tea\n</excerpt>');
    expect(s.commitMock).toHaveBeenCalledWith(
      expect.objectContaining({ memoryIds: [MEM(1), MEM(2)], forceReextract: false })
    );
  });

  it('counts omitted episodes in the info log by count and personality, never content', async () => {
    mockLoggerInfo.mockClear();
    const s = makeSetup({
      episodes: [episode(MEM(1), UNSPLITTABLE), episode(MEM(2), '{user}: I love tea')],
    });

    await s.service.processBatch(job);

    expect(mockLoggerInfo).toHaveBeenCalledWith(
      { omittedCount: 1, personalityId: PERSONALITY },
      expect.any(String)
    );
    expect(JSON.stringify(mockLoggerInfo.mock.calls)).not.toContain('inner block');
  });

  it('a normal-mode group where every episode is left out makes no model call and no budget use, but stamps its rows', async () => {
    const s = makeSetup({
      episodes: [episode(MEM(1), UNSPLITTABLE), episode(MEM(2), UNSPLITTABLE)],
    });

    const written = await s.service.processBatch(job);

    expect(written).toBe(0);
    expect(s.invokeModel).not.toHaveBeenCalled();
    expect(s.budget.tryConsume).not.toHaveBeenCalled();
    expect(s.usageCreateMock).not.toHaveBeenCalled();
    expect(s.commitMock).toHaveBeenCalledWith(
      expect.objectContaining({
        memoryIds: [MEM(1), MEM(2)],
        facts: [],
        forceReextract: false,
      })
    );
  });

  it('wires all five shared-words and reply cases through episodeGrouping -> episodeTextForExtraction -> buildExtractionPrompt', async () => {
    const s = makeSetup({
      episodes: [
        episode(
          MEM(1),
          '{user}: > I built my house on shifting sand\nthis song fits me\n{assistant}: Glad it resonates.'
        ),
        episode(MEM(2), '{user}: > Every night I ache in silence\n{assistant}: Heavy words.'),
        episode(
          MEM(3),
          '{user}: > Marcus: I am moving to Austin\nHappy for my coworker\n{assistant}: Big move!'
        ),
        episode(
          MEM(4),
          '{user}: [Forwarded content: Saturday book club moved to Maple Street Library at 2pm]\n{assistant}: Planning to go?'
        ),
        episode(
          MEM(5),
          '{user}: haha yeah totally\n\n[Referenced content: I just adopted two greyhounds]\n{assistant}: Fun update!'
        ),
      ],
    });

    await s.service.processBatch({
      ...job,
      sourceMemoryIds: [MEM(1), MEM(2), MEM(3), MEM(4), MEM(5)],
    });

    expect(s.invokeModel).toHaveBeenCalledTimes(1);
    const prompt = s.invokeModel.mock.calls[0][0] as string;
    expect(prompt).toContain(
      '<excerpt>\n{user}: <shared_text kind="quote">I built my house on shifting sand</shared_text>\nthis song fits me\n{assistant}: Glad it resonates.\n</excerpt>'
    );
    expect(prompt).toContain(
      '<excerpt>\n{user}: <shared_text kind="quote">Every night I ache in silence</shared_text>\n{assistant}: Heavy words.\n</excerpt>'
    );
    expect(prompt).toContain(
      '<excerpt>\n{user}: <shared_text kind="quote">Marcus: I am moving to Austin</shared_text>\nHappy for my coworker\n{assistant}: Big move!\n</excerpt>'
    );
    expect(prompt).toContain(
      '<excerpt>\n{user}: <shared_text kind="forward">Saturday book club moved to Maple Street Library at 2pm</shared_text>\n{assistant}: Planning to go?\n</excerpt>'
    );
    expect(prompt).toContain(
      '<excerpt>\n{user}: haha yeah totally\n{assistant}: Fun update!\n</excerpt>'
    );
    expect(prompt).not.toContain('greyhounds');
  });

  it('forced mode: a mixed group commits only the readable ids', async () => {
    const s = makeSetup({
      episodes: [episode(MEM(1), UNSPLITTABLE), episode(MEM(2), '{user}: I love tea')],
    });

    await s.service.processBatch({ ...job, forceReextract: true });

    expect(s.invokeModel).toHaveBeenCalledTimes(1);
    expect(s.commitMock).toHaveBeenCalledTimes(1);
    expect(s.commitMock).toHaveBeenCalledWith(
      expect.objectContaining({ memoryIds: [MEM(2)], forceReextract: true })
    );
  });

  it('forced mode: an all-omitted batch makes no model call and no commit', async () => {
    const s = makeSetup({
      episodes: [episode(MEM(1), UNSPLITTABLE), episode(MEM(2), UNSPLITTABLE)],
    });

    const written = await s.service.processBatch({ ...job, forceReextract: true });

    expect(written).toBe(0);
    expect(s.invokeModel).not.toHaveBeenCalled();
    expect(s.commitMock).not.toHaveBeenCalled();
  });
});

describe('hasEntityOverlap', () => {
  it('matches case-insensitively and requires both sides non-empty', () => {
    expect(hasEntityOverlap(['user:Alice'], ['user:alice'])).toBe(true);
    expect(hasEntityOverlap(['user:alice'], ['user:bob'])).toBe(false);
    expect(hasEntityOverlap([], ['user:alice'])).toBe(false);
    expect(hasEntityOverlap(['user:alice'], [])).toBe(false);
  });
});

describe('extraction usage rows (cost visibility)', () => {
  it("writes one usage_logs row per model call, attributed to the persona's owner", async () => {
    const s = makeSetup({});

    await s.service.processBatch(job);

    expect(s.usageCreateMock).toHaveBeenCalledTimes(1);
    expect(s.usageCreateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          userId: 'user-uuid-1',
          provider: 'openrouter',
          requestType: 'fact_extraction',
          tokensIn: 120,
          tokensOut: 40,
          personalityId: PERSONALITY,
        }),
      })
    );
  });

  it("carries the invoker's ACTUAL provider into the row (no independent re-resolution)", async () => {
    const s = makeSetup({});
    // An injected invoker (eval harness, future routing) may bill a different
    // provider than a fresh config resolution would claim — the row must
    // reflect what was billed, not what config says now.
    s.invokeModel.mockResolvedValue({
      content: JSON.stringify({ facts: [] }),
      tokensIn: 10,
      tokensOut: 2,
      provider: 'zai-coding',
    });

    await s.service.processBatch(job);

    expect(s.usageCreateMock).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ provider: 'zai-coding' }) })
    );
  });

  it('a usage-row failure never costs the extraction batch (fail-soft)', async () => {
    const s = makeSetup({});
    s.usageCreateMock.mockRejectedValue(new Error('db hiccup'));

    const written = await s.service.processBatch(job);

    expect(written).toBeGreaterThan(0); // facts still written
  });

  it('skips the usage row (without failing) when the persona has no owner row', async () => {
    const s = makeSetup({});
    (
      s.prisma as unknown as { persona: { findUnique: ReturnType<typeof vi.fn> } }
    ).persona.findUnique.mockResolvedValue(null);

    const written = await s.service.processBatch(job);

    expect(s.usageCreateMock).not.toHaveBeenCalled();
    expect(written).toBeGreaterThan(0);
  });

  it('writes NO usage row when the model call itself failed', async () => {
    const s = makeSetup({ modelResponse: new Error('model down') });

    await s.service.processBatch(job);

    expect(s.usageCreateMock).not.toHaveBeenCalled();
  });
});

describe('delay-not-downgrade (provider busy)', () => {
  function rejectingSetup(status: number, message: string) {
    return makeSetup({
      modelResponse: Object.assign(new Error(message), { status }),
    });
  }

  function buildDroppedConnectionError(): Error {
    const inner = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });
    const middle = new TypeError('fetch failed', { cause: inner });
    return new Error('Connection error.', { cause: middle });
  }

  it('a 429 (rate limit) THROWS ExtractionProviderBusyError instead of skipping', async () => {
    const s = rejectingSetup(429, 'Too many requests');
    await expect(s.service.processBatch(job)).rejects.toThrow(ExtractionProviderBusyError);
    expect(s.commitMock).not.toHaveBeenCalled();
    expect(s.usageCreateMock).not.toHaveBeenCalled(); // busy batches never count usage
  });

  it('multi-persona batch: only UNFINISHED groups ride the requeue — completed groups are never re-billed', async () => {
    // Group A (mem 1-2) succeeds; group B (mem 3) hits the busy provider. The
    // rethrown error must carry ONLY group B's ids — this is the guarantee
    // that a sustained busy window can't re-bill already-extracted groups on
    // every 30-min retry.
    const s = makeSetup({
      episodes: [
        {
          id: MEM(1),
          content: '{user}: my cat is Miso',
          personaId: PERSONA_A,
          isFiction: false,
          createdAt: new Date('2026-01-10T00:00:00Z'),
        },
        {
          id: MEM(2),
          content: '{user}: I love tea',
          personaId: PERSONA_A,
          isFiction: false,
          createdAt: new Date('2026-01-12T00:00:00Z'),
        },
        {
          id: MEM(3),
          content: '{user}: I moved to Berlin',
          personaId: PERSONA_B,
          isFiction: false,
          createdAt: new Date('2026-01-13T00:00:00Z'),
        },
      ],
    });
    s.invokeModel
      .mockResolvedValueOnce({
        content: JSON.stringify({ facts: [] }),
        tokensIn: 50,
        tokensOut: 5,
        provider: 'openrouter',
      })
      .mockRejectedValueOnce(Object.assign(new Error('Too many requests'), { status: 429 }));

    const multiJob = { ...job, sourceMemoryIds: [MEM(1), MEM(2), MEM(3)] };
    await expect(s.service.processBatch(multiJob)).rejects.toMatchObject({
      name: 'ExtractionProviderBusyError',
      remainingMemoryIds: [MEM(3)],
    });

    // Group A's completed call billed usage once; group B's busy call did not.
    expect(s.usageCreateMock).toHaveBeenCalledTimes(1);
    // Only the busy group's consume is refunded — group A's spend stands.
    expect(s.budget.tryConsume).toHaveBeenCalledTimes(2);
    expect(s.budget.refund).toHaveBeenCalledTimes(1);
  });

  it('busy REFUNDS the consumed budget unit — retries of a sustained window are budget-neutral', async () => {
    const s = rejectingSetup(429, 'Too many requests');
    await expect(s.service.processBatch(job)).rejects.toThrow(ExtractionProviderBusyError);
    // Without the refund, each 30-min requeue burns a unit for zero facts and
    // the tripwire eventually skips REAL batches after the provider recovers.
    expect(s.budget.tryConsume).toHaveBeenCalledTimes(1);
    expect(s.budget.refund).toHaveBeenCalledTimes(1);
    expect(s.budget.refund).toHaveBeenCalledWith(PERSONALITY);
  });

  it('a 5xx THROWS busy (transient — the batch delays rather than losing facts)', async () => {
    const s = rejectingSetup(503, 'Service overloaded');
    await expect(s.service.processBatch(job)).rejects.toThrow(ExtractionProviderBusyError);
    expect(s.budget.refund).toHaveBeenCalledTimes(1);
  });

  it('a 402 (quota) THROWS busy — deliberate divergence from the completions fail-fast', async () => {
    // Completions fail fast on QUOTA_EXCEEDED (a user is waiting); extraction
    // delays instead, because fail-to-skip would LOSE the batch's facts on a
    // state a human fixes by topping up.
    const s = rejectingSetup(402, 'Payment required');
    await expect(s.service.processBatch(job)).rejects.toThrow(ExtractionProviderBusyError);
    expect(s.budget.refund).toHaveBeenCalledTimes(1);
  });

  it('account-level credit exhaustion (402 sub-classified) also delays — the drained-key shape', async () => {
    const s = rejectingSetup(402, 'Insufficient credits. Add more using https://openrouter.ai');
    await expect(s.service.processBatch(job)).rejects.toThrow(ExtractionProviderBusyError);
    expect(s.usageCreateMock).not.toHaveBeenCalled();
  });

  it('routing exhaustion (404 "No allowed providers") THROWS busy and REFUNDS — a host outage delays, not skips', async () => {
    // Classified ROUTING_EXHAUSTED by parseApiError's message hoist, ahead of
    // the 404 → MODEL_NOT_FOUND status mapping. Busy here: skipping loses facts.
    const s = rejectingSetup(404, 'No allowed providers are available for the selected model');
    await expect(s.service.processBatch(job)).rejects.toThrow(ExtractionProviderBusyError);
    expect(s.usageCreateMock).not.toHaveBeenCalled();
    expect(s.budget.refund).toHaveBeenCalledTimes(1);
  });

  it('emits the routing-exhausted warn with category and model before throwing busy', async () => {
    // Mock-reachability: makeSetup/rejectingSetup stubs prisma.memory.findMany
    // (one non-null personaId group), budget.tryConsume (true), and
    // factStore.getRecentActiveFacts ([]), and injects invokeModel as a
    // rejecting mock so processGroup's try/catch around this.invokeModel(prompt)
    // is reached and real parseApiError classifies the specimen as ROUTING_EXHAUSTED.
    mockLoggerWarn.mockClear();
    registerSystemSettings({
      get: (key: string) => (key === 'extractionModel' ? 'test/extraction-sentinel' : undefined),
    } as unknown as SystemSettingsService);
    try {
      const s = rejectingSetup(
        404,
        'No allowed providers are available for the selected model (data_collection: deny)'
      );

      await expect(s.service.processBatch(job)).rejects.toThrow(ExtractionProviderBusyError);

      expect(mockLoggerWarn).toHaveBeenCalledWith(
        {
          category: ApiErrorCategory.ROUTING_EXHAUSTED,
          model: 'test/extraction-sentinel',
        },
        'OpenRouter routing exhausted: no eligible host for model'
      );
      expect(JSON.stringify(mockLoggerWarn.mock.calls)).not.toContain('No allowed providers');
    } finally {
      resetSystemSettingsRegistration();
    }
  });

  it('a dropped provider connection (nested cause chain) THROWS busy with category network and REFUNDS', async () => {
    const s = makeSetup({ modelResponse: buildDroppedConnectionError() });

    const batchPromise = s.service.processBatch(job);
    await expect(batchPromise).rejects.toBeInstanceOf(ExtractionProviderBusyError);
    await expect(batchPromise).rejects.toMatchObject({ category: ApiErrorCategory.NETWORK });
    expect(s.commitMock).not.toHaveBeenCalled();
    expect(s.usageCreateMock).not.toHaveBeenCalled();
    expect(s.budget.refund).toHaveBeenCalledTimes(1);
    expect(s.budget.refund).toHaveBeenCalledWith(PERSONALITY);
  });

  it('a permanent 400 keeps fail-to-skip (writes nothing, does not throw)', async () => {
    const s = rejectingSetup(400, 'Invalid API parameter');
    const written = await s.service.processBatch(job);
    expect(written).toBe(0);
    // Permanent failures spent the attempt legitimately — no refund.
    expect(s.budget.refund).not.toHaveBeenCalled();
  });

  it('forceReextract drops factsExtractedAt filter and passes group ids to excludeSourceMemoryIds and commitExtractionGroup', async () => {
    const s = makeSetup({});
    const forceJob: FactExtractionJobData = {
      ...job,
      forceReextract: true,
      budgetExempt: true,
    };

    const written = await s.service.processBatch(forceJob, 'bullmq-force-1');
    expect(written).toBe(1);

    // Episode fetch drops factsExtractedAt: null in forceReextract mode.
    const findManyArg = vi.mocked(s.prisma.memory.findMany).mock.calls[0][0];
    expect(findManyArg?.where).not.toHaveProperty('factsExtractedAt');

    // Both prompt-context and similarity-candidate queries exclude the group's own prior facts.
    expect(s.factStore.getRecentActiveFacts).toHaveBeenCalledWith(
      PERSONALITY,
      PERSONA_A,
      expect.any(Number),
      [MEM(1), MEM(2)]
    );
    expect(s.factStore.findSimilarActiveFacts).toHaveBeenCalledWith(
      expect.any(Array),
      PERSONALITY,
      PERSONA_A,
      5,
      [MEM(1), MEM(2)]
    );

    // Commit receives forceReextract: true; budgetExempt skips tryConsume while usage is still logged.
    expect(s.commitMock).toHaveBeenCalledWith(
      expect.objectContaining({
        memoryIds: [MEM(1), MEM(2)],
        forceReextract: true,
      })
    );
    expect(s.budget.tryConsume).not.toHaveBeenCalled();
    expect(s.usageCreateMock).toHaveBeenCalledTimes(1);
  });

  it('drops suppressed facts before embedding while still committing the episode stamp', async () => {
    const salt = '0123456789abcdef0123456789abcdef';
    const s = makeSetup({});
    vi.mocked(s.prisma.erasedEntitySuppression.findMany).mockResolvedValue([
      {
        id: 'supp-1',
        salt,
        nameHashes: [hashErasedEntityName(salt, 'alice')],
        talkedPersonalityIds: [],
        erasedAt: new Date('2026-01-15T00:00:00Z'),
        expiresAt: new Date('2026-04-15T00:00:00Z'),
      },
    ]);
    (
      s.prisma as unknown as { persona: { findUnique: ReturnType<typeof vi.fn> } }
    ).persona.findUnique.mockImplementation(async (args: { select?: Record<string, unknown> }) => {
      if ('owner' in (args.select ?? {})) {
        return { owner: { username: 'holder', ownedPersonas: [] } };
      }
      return { ownerId: 'user-uuid-1' };
    });

    const written = await s.service.processBatch(job);

    expect(written).toBe(0);
    expect(s.factStore.embedStatement).not.toHaveBeenCalled();
    expect(s.commitMock).toHaveBeenCalledWith(
      expect.objectContaining({
        memoryIds: [MEM(1), MEM(2)],
        facts: [],
      })
    );
  });
});

describe('invokeExtractionModel seam', () => {
  it('passes the extraction output cap and time limit across the shared model call', async () => {
    vi.mocked(invokeSystemModel).mockClear();
    vi.mocked(invokeSystemModel).mockResolvedValueOnce({
      content: '{}',
      tokensIn: 1,
      tokensOut: 1,
      provider: AIProvider.ZaiCoding,
      model: 'z-ai/glm-5.2',
    } satisfies SystemModelResult);

    await invokeExtractionModel('p');

    expect(invokeSystemModel).toHaveBeenCalledWith(
      'p',
      expect.objectContaining({ maxTokens: EXTRACTION_MAX_TOKENS })
    );
    const timeoutMs = vi.mocked(invokeSystemModel).mock.calls[0]?.[1].timeoutMs;
    expect(timeoutMs).toBeGreaterThan(180_000);
    expect(timeoutMs).toBeLessThan(300_000);
  });
});
