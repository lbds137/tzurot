/**
 * Component test: the full extraction flow over REAL PGLite + pgvector.
 *
 * Mocks ONLY the external boundary (the extraction model call) — episodes,
 * fact writes, the supersession transaction, and the similarity fallback all
 * run against the real schema. This is the wiring test the unit suite can't
 * be: it proves the raw INSERT actually satisfies memory_facts' DDL, the
 * updateMany actually flips supersession columns, and the fallback query's
 * SQL is valid pgvector.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi, type Mock } from 'vitest';
import { type PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { LocalEmbeddingService } from '@tzurot/embeddings';
import { JobType } from '@tzurot/common-types/constants/queue';
import type { FactExtractionJobData } from '@tzurot/common-types/types/jobs';
import { deterministicMemoryUuid } from '@tzurot/common-types/constants/memory';
import type { Redis } from 'ioredis';
import { FactExtractionService } from './FactExtractionService.js';
import { AIProvider } from '@tzurot/common-types/constants/ai';
import type { SystemModelInvoker } from '../systemModel/systemModelCall.js';

/**
 * Wrap raw model content in the SystemModelResult shape the invoker returns.
 *
 * Typed on purpose: an untyped `vi.fn().mockResolvedValue({...})` names no
 * interface, so neither the compiler nor a type-name grep sees it when
 * SystemModelResult gains a field — which is exactly how this fixture went
 * stale and broke this suite while every typed fixture was caught at compile
 * time.
 */
const mockInvoker = (content: string): Mock<SystemModelInvoker> =>
  vi.fn<SystemModelInvoker>().mockResolvedValue({
    content,
    tokensIn: 10,
    tokensOut: 5,
    provider: AIProvider.OpenRouter,
    model: 'z-ai/glm-5.2',
  });
import { ConcurrentExtractionConflictError, FactStore } from './FactStore.js';
import { ExtractionBudget } from './ExtractionBudget.js';
import { cleanupExpiredErasedEntitySuppressions } from './erasedEntitySuppression.js';
import { hashErasedEntityName } from '@tzurot/common-types/utils/erasedEntityNames';

const USER = '4f9b0f66-0000-4000-8000-00000000f001';
const PERSONA = '4f9b0f66-0000-4000-8000-00000000f002';
const PERSONALITY = '4f9b0f66-0000-4000-8000-00000000f003';
const SYSTEM_PROMPT = '4f9b0f66-0000-4000-8000-00000000f004';

describe('FactExtractionService (component, PGLite)', () => {
  let pglite: PGlite;
  let prisma: PrismaClient;
  let embeddings: LocalEmbeddingService;
  let factStore: FactStore;

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;

    await seedUserWithPersona(prisma, {
      userId: USER,
      personaId: PERSONA,
      discordId: '900000000000000042',
      username: 'factuser',
      personaName: 'Fact Persona',
      personaPreferredName: 'Facty',
      personaContent: 'The fact-extraction persona',
    });
    await prisma.$executeRaw`
      INSERT INTO system_prompts (id, name, content, updated_at)
      VALUES (${SYSTEM_PROMPT}::uuid, 'Fact Prompt', 'You are a fact bot.', NOW())
    `;
    await prisma.$executeRaw`
      INSERT INTO personalities (id, name, display_name, slug, system_prompt_id, character_info, personality_traits, owner_id, updated_at)
      VALUES (${PERSONALITY}::uuid, 'FactBot', 'Fact Bot', 'factbot', ${SYSTEM_PROMPT}::uuid, 'Fact character', 'Precise', ${USER}::uuid, NOW())
    `;

    embeddings = new LocalEmbeddingService();
    const ready = await embeddings.initialize();
    if (!ready) {
      throw new Error('Local embedding model failed to initialize');
    }
    factStore = new FactStore(prisma, embeddings);
  }, 180_000);

  afterAll(async () => {
    await embeddings.shutdown();
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.$executeRaw`DELETE FROM memory_facts`;
    await prisma.$executeRaw`DELETE FROM memories`;
    await prisma.$executeRaw`DELETE FROM usage_logs`;
    await prisma.$executeRaw`DELETE FROM erased_entity_suppressions`;
  });

  function makeBudget(allowed = true): ExtractionBudget {
    const redis = {
      eval: vi.fn().mockResolvedValue(allowed ? 1 : 9999),
    } as unknown as Redis;
    return new ExtractionBudget(redis, allowed ? 100 : 1);
  }

  async function seedEpisode(text: string, createdAt?: string): Promise<string> {
    const createdSql = createdAt === undefined ? 'NOW()' : `'${createdAt}'::timestamp`;
    const id = deterministicMemoryUuid(PERSONA, PERSONALITY, text);
    const vec = await embeddings.getEmbedding(text);
    const vecLiteral = `[${Array.from(vec ?? []).join(',')}]`;
    await prisma.$executeRawUnsafe(
      `INSERT INTO memories (id, persona_id, personality_id, content, embedding, created_at, updated_at)
       VALUES ('${id}', '${PERSONA}', '${PERSONALITY}', $1, '${vecLiteral}'::vector, ${createdSql}, NOW())
       ON CONFLICT (id) DO NOTHING`,
      text
    );
    return id;
  }

  function makeJob(
    sourceMemoryIds: string[],
    overrides: Partial<FactExtractionJobData> = {}
  ): FactExtractionJobData {
    return {
      requestId: 'req-component-1',
      jobType: JobType.FactExtraction,
      responseDestination: { type: 'api' },
      version: 1,
      channelId: 'chan-component',
      personalityId: PERSONALITY,
      sourceMemoryIds,
      windowStart: sourceMemoryIds[0],
      ...overrides,
    };
  }

  it('extracts a fact end-to-end: real episode rows → real memory_facts row', async () => {
    const ep = await seedEpisode('{user}: my cat is named Miso\n{assistant}: Lovely name!');
    const invoker = mockInvoker(
      JSON.stringify({
        facts: [
          {
            statement: 'The user has a cat named Miso',
            entityTags: ['user', 'pet:miso'],
            salience: 0.7,
            supersedesIndex: null,
          },
        ],
      })
    );
    const service = new FactExtractionService(prisma, factStore, makeBudget(), invoker);

    const written = await service.processBatch(makeJob([ep]));

    expect(written).toBe(1);
    const rows = await prisma.memoryFact.findMany({ where: { personalityId: PERSONALITY } });
    expect(rows).toHaveLength(1);
    expect(rows[0].statement).toBe('The user has a cat named Miso');
    expect(rows[0].personaId).toBe(PERSONA);
    expect(rows[0].tier).toBe('observed');
    expect(rows[0].supersededAt).toBeNull();
    expect(rows[0].sourceMemoryIds).toEqual([ep]);

    // The usage row must REALLY insert (logExtractionUsage is fail-soft, so a
    // shape drift in the invoker result would otherwise no-op silently here —
    // this assertion is what catches that class of regression).
    const usage = await prisma.usageLog.findMany({ where: { userId: USER } });
    expect(usage).toHaveLength(1);
    expect(usage[0].provider).toBe('openrouter');
    expect(usage[0].requestType).toBe('fact_extraction');
    expect(usage[0].tokensIn).toBe(10);
  });

  it('supersession end-to-end: an indexed target gets its columns flipped in the same write', async () => {
    // Seed an existing active fact via the store (real embed + insert).
    const oldEmbedding = await factStore.embedStatement('The user lives in Seattle');
    const oldId = await factStore.writeFactWithSupersessions(
      {
        personalityId: PERSONALITY,
        personaId: PERSONA,
        statement: 'The user lives in Seattle',
        entityTags: ['user'],
        salience: 0.6,
        isFiction: false,
        sourceMemoryIds: [],
        extractionJobId: 'seed',
        validFrom: new Date('2026-02-01T00:00:00.000Z'),
      },
      [],
      oldEmbedding
    );

    const ep = await seedEpisode('{user}: I moved to Denver last week!\n{assistant}: Congrats!');
    const invoker = mockInvoker(
      JSON.stringify({
        facts: [
          {
            statement: 'The user lives in Denver',
            entityTags: ['user'],
            salience: 0.7,
            supersedesIndex: 0, // the injected known-facts list has exactly the Seattle fact
          },
        ],
      })
    );
    const service = new FactExtractionService(prisma, factStore, makeBudget(), invoker);

    await service.processBatch(makeJob([ep]));

    const oldFact = await prisma.memoryFact.findUnique({ where: { id: oldId } });
    expect(oldFact?.supersededAt).not.toBeNull();
    const newFact = await prisma.memoryFact.findFirst({
      where: { statement: 'The user lives in Denver' },
    });
    expect(newFact).not.toBeNull();
    expect(oldFact?.supersededById).toBe(newFact?.id);

    // The prompt really carried the numbered known fact (the seam the index depends on).
    const prompt = invoker.mock.calls[0][0] as string;
    expect(prompt).toContain('[0] The user lives in Seattle');
  });

  it('AC #1: re-running a finished batch makes NO model call and writes NO rows even when the model rewords facts', async () => {
    const ep = await seedEpisode('{user}: I am a nurse\n{assistant}: A demanding job!');
    const before = await prisma.memory.findUniqueOrThrow({ where: { id: ep } });

    const invoker = vi
      .fn<SystemModelInvoker>()
      .mockResolvedValueOnce({
        content: JSON.stringify({
          facts: [
            {
              statement: 'The user works as a nurse',
              entityTags: ['user'],
              salience: 0.7,
              supersedesIndex: null,
            },
          ],
        }),
        tokensIn: 10,
        tokensOut: 5,
        provider: AIProvider.OpenRouter,
        model: 'z-ai/glm-5.2',
      })
      .mockResolvedValueOnce({
        // Reworded statement — produces a DIFFERENT content-hash UUID if called
        content: JSON.stringify({
          facts: [
            {
              statement: 'The user is employed in nursing',
              entityTags: ['user'],
              salience: 0.7,
              supersedesIndex: null,
            },
          ],
        }),
        tokensIn: 10,
        tokensOut: 5,
        provider: AIProvider.OpenRouter,
        model: 'z-ai/glm-5.2',
      });
    const service = new FactExtractionService(prisma, factStore, makeBudget(), invoker);

    const first = await service.processBatch(makeJob([ep]));
    const afterFirst = await prisma.memory.findUniqueOrThrow({ where: { id: ep } });
    const second = await service.processBatch(makeJob([ep]));

    expect(first).toBe(1);
    expect(second).toBe(0);
    expect(invoker).toHaveBeenCalledTimes(1);
    expect(afterFirst.factsExtractedAt).not.toBeNull();
    // Operational bookkeeping must NEVER bump updated_at (db-sync LWW safety).
    expect(afterFirst.updatedAt.getTime()).toBe(before.updatedAt.getTime());

    const rows = await prisma.memoryFact.findMany({ where: { personalityId: PERSONALITY } });
    expect(rows).toHaveLength(1);
    expect(rows[0].statement).toBe('The user works as a nurse');
  });

  it('AC #2: two overlapping windows with different first episodes extract each episode once', async () => {
    const ep1 = await seedEpisode('{user}: I play cello\n{assistant}: Lovely!');
    const ep2 = await seedEpisode('{user}: I bake sourdough\n{assistant}: Delicious!');
    const ep3 = await seedEpisode('{user}: I hike on weekends\n{assistant}: Fun!');

    const invoker = vi
      .fn<SystemModelInvoker>()
      .mockResolvedValueOnce({
        content: JSON.stringify({
          facts: [
            {
              statement: 'The user plays cello',
              entityTags: ['user'],
              salience: 0.7,
              supersedesIndex: null,
            },
            {
              statement: 'The user bakes sourdough',
              entityTags: ['user'],
              salience: 0.7,
              supersedesIndex: null,
            },
          ],
        }),
        tokensIn: 20,
        tokensOut: 10,
        provider: AIProvider.OpenRouter,
        model: 'z-ai/glm-5.2',
      })
      .mockResolvedValueOnce({
        content: JSON.stringify({
          facts: [
            {
              statement: 'The user goes hiking on weekends',
              entityTags: ['user'],
              salience: 0.7,
              supersedesIndex: null,
            },
          ],
        }),
        tokensIn: 10,
        tokensOut: 5,
        provider: AIProvider.OpenRouter,
        model: 'z-ai/glm-5.2',
      });
    const service = new FactExtractionService(prisma, factStore, makeBudget(), invoker);

    // Window 1: [ep1, ep2]; Window 2 overlaps on ep2 with a different windowStart: [ep2, ep3]
    expect(await service.processBatch(makeJob([ep1, ep2]))).toBe(2);
    expect(await service.processBatch(makeJob([ep2, ep3]))).toBe(1);

    expect(invoker).toHaveBeenCalledTimes(2);
    // Window 2's conversation excerpts saw ONLY ep3 — ep2 was already stamped and skipped
    // (ep2's already-extracted fact still appears in the "Existing known facts" context above).
    const secondPrompt = invoker.mock.calls[1][0] as string;
    const excerptsSection = secondPrompt.split('Conversation excerpts')[1] ?? '';
    expect(excerptsSection).toContain('hike on weekends');
    expect(excerptsSection).not.toContain('sourdough');

    const rows = await prisma.memoryFact.findMany({ where: { personalityId: PERSONALITY } });
    expect(rows).toHaveLength(3);
    const hikingFact = rows.find(r => r.statement === 'The user goes hiking on weekends');
    expect(hikingFact?.sourceMemoryIds).toEqual([ep3]);
  });

  it('AC #3: a job killed partway through writing a group rolls back cleanly and re-run produces one complete set', async () => {
    const ep = await seedEpisode(
      '{user}: I live in Lisbon and speak Portuguese\n{assistant}: Cool!'
    );
    const twoFacts = JSON.stringify({
      facts: [
        {
          statement: 'The user lives in Lisbon',
          entityTags: ['user'],
          salience: 0.7,
          supersedesIndex: null,
        },
        {
          statement: 'The user speaks Portuguese',
          entityTags: ['user'],
          salience: 0.7,
          supersedesIndex: null,
        },
      ],
    });
    const invoker = mockInvoker(twoFacts);
    const service = new FactExtractionService(prisma, factStore, makeBudget(), invoker);

    // Intercept the FIRST $transaction to fail AFTER the 1st fact INSERT inside
    // the real PGLite transaction — simulates a mid-group kill/crash.
    const realTransaction = prisma.$transaction.bind(prisma);
    let intercepted = false;
    const txSpy = vi.spyOn(prisma, '$transaction').mockImplementation(((
      fnOrQueries: unknown,
      opts?: unknown
    ) => {
      if (!intercepted && typeof fnOrQueries === 'function') {
        intercepted = true;
        return realTransaction(
          async tx => {
            let insertCount = 0;
            const origExec = tx.$executeRaw.bind(tx);
            const wrappedTx = new Proxy(tx, {
              get(target, prop, receiver) {
                if (prop === '$executeRaw') {
                  return (...args: Parameters<typeof tx.$executeRaw>) => {
                    insertCount += 1;
                    if (insertCount === 2) {
                      return Promise.reject(new Error('simulated crash mid-group write'));
                    }
                    return origExec(...args);
                  };
                }
                return Reflect.get(target, prop, receiver);
              },
            });
            return (fnOrQueries as (t: typeof tx) => Promise<unknown>)(wrappedTx);
          },
          opts as { timeout?: number }
        );
      }
      return realTransaction(fnOrQueries as never, opts as never);
    }) as typeof prisma.$transaction);

    try {
      await expect(service.processBatch(makeJob([ep]))).rejects.toThrow(
        'simulated crash mid-group write'
      );

      // Entire transaction rolled back: 0 facts, facts_extracted_at still NULL.
      expect(await prisma.memoryFact.count()).toBe(0);
      const afterCrash = await prisma.memory.findUniqueOrThrow({ where: { id: ep } });
      expect(afterCrash.factsExtractedAt).toBeNull();

      // Re-run writes ALL facts cleanly with no duplicates and none missing.
      const written = await service.processBatch(makeJob([ep]));
      expect(written).toBe(2);
      const rows = await prisma.memoryFact.findMany({ where: { personalityId: PERSONALITY } });
      expect(rows.map(r => r.statement).sort()).toEqual([
        'The user lives in Lisbon',
        'The user speaks Portuguese',
      ]);
      const afterRetry = await prisma.memory.findUniqueOrThrow({ where: { id: ep } });
      expect(afterRetry.factsExtractedAt).not.toBeNull();
    } finally {
      txSpy.mockRestore();
    }
  });

  it('AC #4 & #6: zero-result episode is stamped done and skipped by both worker and backfill query', async () => {
    const ep = await seedEpisode('{user}: hey\n{assistant}: hi there!');
    const invoker = mockInvoker(JSON.stringify({ facts: [] }));
    const service = new FactExtractionService(prisma, factStore, makeBudget(), invoker);

    expect(await service.processBatch(makeJob([ep]))).toBe(0);
    expect(await prisma.memoryFact.count()).toBe(0);

    const mem = await prisma.memory.findUniqueOrThrow({ where: { id: ep } });
    expect(mem.factsExtractedAt).not.toBeNull();

    // Re-running via worker makes NO second model call.
    expect(await service.processBatch(makeJob([ep]))).toBe(0);
    expect(invoker).toHaveBeenCalledTimes(1);

    // Backfill SQL predicate (`facts_extracted_at IS NULL`) agrees with worker.
    const backfillEligible = await prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM memories
      WHERE visibility = 'normal' AND persona_id IS NOT NULL AND facts_extracted_at IS NULL
    `;
    expect(backfillEligible).toHaveLength(0);
  });

  it('explicit forceReextract replaces prior observed facts, unwinds supersessions, and preserves locked facts', async () => {
    // Seed an earlier fact that pass 1 will supersede.
    const oldEmbedding = await factStore.embedStatement('The user has no pets');
    const noPetsId = await factStore.writeFactWithSupersessions(
      {
        personalityId: PERSONALITY,
        personaId: PERSONA,
        statement: 'The user has no pets',
        entityTags: ['user'],
        salience: 0.6,
        isFiction: false,
        sourceMemoryIds: [],
        extractionJobId: 'seed-0',
        validFrom: new Date('2026-01-01T00:00:00.000Z'),
      },
      [],
      oldEmbedding
    );

    const ep = await seedEpisode('{user}: I adopted a cat named Miso\n{assistant}: Yay!');
    const invoker = vi
      .fn<SystemModelInvoker>()
      .mockResolvedValueOnce({
        content: JSON.stringify({
          facts: [
            {
              statement: 'The user has a cat named Miso',
              entityTags: ['user', 'pet:miso'],
              salience: 0.7,
              supersedesIndex: 0, // supersedes "The user has no pets"
            },
          ],
        }),
        tokensIn: 10,
        tokensOut: 5,
        provider: AIProvider.OpenRouter,
        model: 'z-ai/glm-5.2',
      })
      .mockResolvedValueOnce({
        // Pass 2 rewords the fact and does NOT supersede "The user has no pets"
        content: JSON.stringify({
          facts: [
            {
              statement: 'The user owns a feline named Miso',
              entityTags: ['user', 'pet:miso'],
              salience: 0.8,
              supersedesIndex: null,
            },
          ],
        }),
        tokensIn: 10,
        tokensOut: 5,
        provider: AIProvider.OpenRouter,
        model: 'z-ai/glm-5.2',
      });
    const service = new FactExtractionService(prisma, factStore, makeBudget(), invoker);

    // Pass 1 writes observed fact + supersedes "The user has no pets".
    await service.processBatch(makeJob([ep]));
    expect(
      (await prisma.memoryFact.findUnique({ where: { id: noPetsId } }))?.supersededAt
    ).not.toBeNull();

    // Also add a LOCKED fact citing the same episode — forceReextract must preserve it.
    const lockedEmbedding = await factStore.embedStatement('Locked note on Miso');
    const lockedId = await factStore.writeFactWithSupersessions(
      {
        personalityId: PERSONALITY,
        personaId: PERSONA,
        statement: 'Locked note on Miso',
        entityTags: ['user'],
        salience: 0.9,
        isFiction: false,
        sourceMemoryIds: [ep],
        extractionJobId: 'seed-locked',
        validFrom: new Date('2026-02-01T00:00:00.000Z'),
      },
      [],
      lockedEmbedding
    );
    await prisma.memoryFact.update({ where: { id: lockedId }, data: { isLocked: true } });

    // Pass 2: explicit forceReextract replaces pass 1's observed fact.
    const written = await service.processBatch(makeJob([ep], { forceReextract: true }));
    expect(written).toBe(1);
    expect(invoker).toHaveBeenCalledTimes(2);
    // Pass 2 prompt excluded pass 1's replaceable observed fact, but kept the locked fact.
    const pass2Prompt = invoker.mock.calls[1][0] as string;
    expect(pass2Prompt).not.toContain('The user has a cat named Miso');
    expect(pass2Prompt).toContain('Locked note on Miso');

    const epFacts = await prisma.memoryFact.findMany({
      where: { personalityId: PERSONALITY, sourceMemoryIds: { has: ep } },
    });
    expect(epFacts.map(f => f.statement).sort()).toEqual([
      'Locked note on Miso',
      'The user owns a feline named Miso',
    ]);
    // Dangling superseded_by_id pointing at the deleted pass-1 row is cleared,
    // while superseded_at stays set (forward-only supersession — no revival of
    // contradictory "no pets" alongside "owns a feline named Miso").
    const noPetsAfter = await prisma.memoryFact.findUnique({ where: { id: noPetsId } });
    expect(noPetsAfter?.supersededById).toBeNull();
    expect(noPetsAfter?.supersededAt).not.toBeNull();
  });

  it('forceReextract preserves provenance when re-asserting an active multi-group fact and leaves superseded history intact', async () => {
    const ep1 = await seedEpisode('{user}: I love matcha\n{assistant}: Yum');
    const ep2 = await seedEpisode('{user}: Still love matcha every day\n{assistant}: Nice');
    await prisma.memory.updateMany({
      where: { id: { in: [ep1, ep2] } },
      data: { factsExtractedAt: new Date('2026-02-01T00:00:00.000Z') },
    });

    // Active observed fact citing BOTH ep1 (outside group) and ep2 (inside group).
    const sharedEmb = await factStore.embedStatement('The user loves matcha');
    const sharedId = await factStore.writeFactWithSupersessions(
      {
        personalityId: PERSONALITY,
        personaId: PERSONA,
        statement: 'The user loves matcha',
        entityTags: ['user'],
        salience: 0.8,
        isFiction: false,
        sourceMemoryIds: [ep1, ep2],
        extractionJobId: 'seed-shared',
        validFrom: new Date('2026-02-01T00:00:00.000Z'),
      },
      [],
      sharedEmb
    );

    // Already-superseded historical fact citing ep2 — must NOT be deleted by forceReextract.
    const histEmb = await factStore.embedStatement('The user only drinks coffee');
    const histId = await factStore.writeFactWithSupersessions(
      {
        personalityId: PERSONALITY,
        personaId: PERSONA,
        statement: 'The user only drinks coffee',
        entityTags: ['user'],
        salience: 0.5,
        isFiction: false,
        sourceMemoryIds: [ep2],
        extractionJobId: 'seed-hist',
        validFrom: new Date('2026-01-01T00:00:00.000Z'),
      },
      [],
      histEmb
    );
    await prisma.memoryFact.update({
      where: { id: histId },
      data: { supersededAt: new Date('2026-01-15T00:00:00.000Z') },
    });

    // forceReextract on [ep2] re-asserts the exact same statement as the active multi-group fact.
    const invoker = vi.fn().mockResolvedValue({
      content: JSON.stringify({
        facts: [
          {
            statement: 'The user loves matcha',
            entityTags: ['user'],
            salience: 0.8,
            supersedesIndex: null,
          },
        ],
      }),
      tokensIn: 10,
      tokensOut: 5,
      provider: AIProvider.OpenRouter,
      model: 'z-ai/glm-5.2',
    });
    const service = new FactExtractionService(prisma, factStore, makeBudget(), invoker);

    const written = await service.processBatch(makeJob([ep2], { forceReextract: true }));
    expect(written).toBe(1);

    // Provenance preserved AND row stayed active (never self-superseded).
    const sharedAfter = await prisma.memoryFact.findUnique({ where: { id: sharedId } });
    expect([...(sharedAfter?.sourceMemoryIds ?? [])].sort()).toEqual([ep1, ep2].sort());
    expect(sharedAfter?.supersededAt).toBeNull();
    expect(sharedAfter?.supersededById).toBeNull();

    // Historical superseded row citing ep2 was NOT deleted.
    const histAfter = await prisma.memoryFact.findUnique({ where: { id: histId } });
    expect(histAfter).not.toBeNull();
    expect(histAfter?.supersededAt).not.toBeNull();
  });

  it('forceReextract keeps superseded_by_id intact when the new pass re-asserts the same fact statement', async () => {
    // Earlier fact superseded by ep's pass-1 fact.
    const oldEmb = await factStore.embedStatement('The user lives in Boston');
    const bostonId = await factStore.writeFactWithSupersessions(
      {
        personalityId: PERSONALITY,
        personaId: PERSONA,
        statement: 'The user lives in Boston',
        entityTags: ['user', 'location'],
        salience: 0.7,
        isFiction: false,
        sourceMemoryIds: ['00000000-0000-4000-8000-000000000008'],
        extractionJobId: 'seed-boston',
        validFrom: new Date('2026-01-01T00:00:00.000Z'),
      },
      [],
      oldEmb
    );

    const ep = await seedEpisode('{user}: I moved to Seattle\n{assistant}: Welcome!');
    const invoker = vi
      .fn()
      .mockResolvedValueOnce({
        content: JSON.stringify({
          facts: [
            {
              statement: 'The user lives in Seattle',
              entityTags: ['user', 'location'],
              salience: 0.8,
              supersedesIndex: 0,
            },
          ],
        }),
        tokensIn: 10,
        tokensOut: 5,
        provider: AIProvider.OpenRouter,
        model: 'z-ai/glm-5.2',
      })
      .mockResolvedValueOnce({
        // Pass 2 re-asserts the exact same statement ("The user lives in Seattle").
        content: JSON.stringify({
          facts: [
            {
              statement: 'The user lives in Seattle',
              entityTags: ['user', 'location'],
              salience: 0.9,
              supersedesIndex: null,
            },
          ],
        }),
        tokensIn: 10,
        tokensOut: 5,
        provider: AIProvider.OpenRouter,
        model: 'z-ai/glm-5.2',
      });
    const service = new FactExtractionService(prisma, factStore, makeBudget(), invoker);

    await service.processBatch(makeJob([ep]));
    const seattle = await prisma.memoryFact.findFirst({
      where: { personalityId: PERSONALITY, statement: 'The user lives in Seattle' },
    });
    if (seattle === null) {
      throw new Error('Expected pass-1 Seattle fact');
    }
    const bostonAfterPass1 = await prisma.memoryFact.findUnique({ where: { id: bostonId } });
    expect(bostonAfterPass1?.supersededById).toBe(seattle.id);

    // forceReextract re-asserting the identical statement updates it in place
    // without deleting it, so Boston's superseded_by_id chain stays intact.
    const written = await service.processBatch(makeJob([ep], { forceReextract: true }));
    expect(written).toBe(1);
    const bostonAfterPass2 = await prisma.memoryFact.findUnique({ where: { id: bostonId } });
    expect(bostonAfterPass2?.supersededById).toBe(seattle.id);
    expect(bostonAfterPass2?.supersededAt).not.toBeNull();
    const seattleAfterPass2 = await prisma.memoryFact.findUnique({ where: { id: seattle.id } });
    expect(seattleAfterPass2?.salience).toBeCloseTo(0.9);
  });

  it('normal mode verbatim re-assertion never self-supersedes the existing active fact', async () => {
    const ep1 = await seedEpisode('{user}: I love espresso\n{assistant}: Great');
    const ep2 = await seedEpisode('{user}: Really, I love espresso\n{assistant}: Same');
    const sameResponse = {
      content: JSON.stringify({
        facts: [
          {
            statement: 'The user loves espresso',
            entityTags: ['user', 'drink:espresso'],
            salience: 0.7,
            supersedesIndex: null,
          },
        ],
      }),
      tokensIn: 10,
      tokensOut: 5,
      provider: AIProvider.OpenRouter,
      model: 'z-ai/glm-5.2',
    };
    const invoker = vi.fn().mockResolvedValue(sameResponse);
    const service = new FactExtractionService(prisma, factStore, makeBudget(), invoker);

    expect(await service.processBatch(makeJob([ep1]))).toBe(1);
    // Second window re-asserts the exact same statement with identical embedding
    // (similarity 1.0 >= 0.88) and overlapping entity tags — must NOT self-supersede!
    expect(await service.processBatch(makeJob([ep2]))).toBe(0);

    const facts = await prisma.memoryFact.findMany({
      where: { personalityId: PERSONALITY, statement: 'The user loves espresso' },
    });
    expect(facts).toHaveLength(1);
    expect(facts[0].supersededAt).toBeNull();
    expect(facts[0].supersededById).toBeNull();
  });

  it('concurrent partial claim rolls back cleanly (throws ConcurrentExtractionConflictError, writes no facts)', async () => {
    const ep1 = await seedEpisode('{user}: first episode\n{assistant}: ok');
    const ep2 = await seedEpisode('{user}: second episode\n{assistant}: ok');
    // Simulate another worker having already finished ep1.
    await prisma.memory.update({ where: { id: ep1 }, data: { factsExtractedAt: new Date() } });

    const embedding = await factStore.embedStatement('The user sent two messages');
    await expect(
      factStore.commitExtractionGroup({
        personalityId: PERSONALITY,
        personaId: PERSONA,
        memoryIds: [ep1, ep2],
        facts: [
          {
            fact: {
              personalityId: PERSONALITY,
              personaId: PERSONA,
              statement: 'The user sent two messages',
              entityTags: ['user'],
              salience: 0.6,
              isFiction: false,
              sourceMemoryIds: [ep1, ep2],
              extractionJobId: 'concurrent-job',
              validFrom: new Date(),
            },
            supersededIds: [],
            protectedConflictIds: [],
            embedding,
          },
        ],
      })
    ).rejects.toBeInstanceOf(ConcurrentExtractionConflictError);

    expect(await prisma.memoryFact.count()).toBe(0);
    // Partial claim on ep2 rolled back to NULL so a retry picks up ep2 cleanly.
    const ep2Row = await prisma.memory.findUniqueOrThrow({ where: { id: ep2 } });
    expect(ep2Row.factsExtractedAt).toBeNull();
  });

  it('revives a superseded fact re-asserted verbatim (Seattle→Denver→Seattle)', async () => {
    // Seed Seattle (active), then supersede it with Denver.
    const seattleEmbedding = await factStore.embedStatement('The user lives in Seattle');
    const seattleId = await factStore.writeFactWithSupersessions(
      {
        personalityId: PERSONALITY,
        personaId: PERSONA,
        statement: 'The user lives in Seattle',
        entityTags: ['user'],
        salience: 0.6,
        isFiction: false,
        sourceMemoryIds: [],
        extractionJobId: 'seed-1',
        validFrom: new Date('2026-02-01T00:00:00.000Z'),
      },
      [],
      seattleEmbedding
    );
    const denverEmbedding = await factStore.embedStatement('The user lives in Denver');
    const denverId = await factStore.writeFactWithSupersessions(
      {
        personalityId: PERSONALITY,
        personaId: PERSONA,
        statement: 'The user lives in Denver',
        entityTags: ['user'],
        salience: 0.6,
        isFiction: false,
        sourceMemoryIds: [],
        extractionJobId: 'seed-2',
        validFrom: new Date('2026-02-01T00:00:00.000Z'),
      },
      [seattleId],
      denverEmbedding
    );

    // The user moves back: the extractor re-asserts Seattle VERBATIM and
    // names Denver (index 0 of the active-facts context) as superseded.
    const ep = await seedEpisode('{user}: moved back to Seattle!\n{assistant}: Welcome home!');
    const invoker = mockInvoker(
      JSON.stringify({
        facts: [
          {
            statement: 'The user lives in Seattle',
            entityTags: ['user'],
            salience: 0.7,
            supersedesIndex: 0,
          },
        ],
      })
    );
    const service = new FactExtractionService(prisma, factStore, makeBudget(), invoker);

    await service.processBatch(makeJob([ep]));

    // Seattle is ACTIVE again; Denver is superseded; exactly one active fact.
    const seattle = await prisma.memoryFact.findUnique({ where: { id: seattleId } });
    expect(seattle?.supersededAt).toBeNull();
    expect(seattle?.supersededById).toBeNull();
    const denver = await prisma.memoryFact.findUnique({ where: { id: denverId } });
    expect(denver?.supersededAt).not.toBeNull();
    const active = await prisma.memoryFact.findMany({
      where: { personalityId: PERSONALITY, supersededAt: null },
    });
    expect(active).toHaveLength(1);
    expect(active[0].statement).toBe('The user lives in Seattle');
  });

  it('does NOT revive a forgotten fact re-asserted verbatim (user removal is terminal)', async () => {
    const embedding = await factStore.embedStatement('The user lives in Seattle');
    const id = await factStore.writeFactWithSupersessions(
      {
        personalityId: PERSONALITY,
        personaId: PERSONA,
        statement: 'The user lives in Seattle',
        entityTags: ['user'],
        salience: 0.6,
        isFiction: false,
        sourceMemoryIds: [],
        extractionJobId: 'seed-1',
        validFrom: new Date('2026-02-01T00:00:00.000Z'),
      },
      [],
      embedding
    );
    // User forgets it (terminal: forgotten + supersededAt, no successor).
    await prisma.memoryFact.update({
      where: { id },
      data: { forgotten: true, supersededAt: new Date() },
    });

    const ep = await seedEpisode('{user}: I live in Seattle btw\n{assistant}: Noted!');
    const invoker = mockInvoker(
      JSON.stringify({
        facts: [
          {
            statement: 'The user lives in Seattle',
            entityTags: ['user'],
            salience: 0.7,
            supersedesIndex: null,
          },
        ],
      })
    );
    const service = new FactExtractionService(prisma, factStore, makeBudget(), invoker);

    await service.processBatch(makeJob([ep]));

    const fact = await prisma.memoryFact.findUnique({ where: { id } });
    expect(fact?.forgotten).toBe(true);
    expect(fact?.supersededAt).not.toBeNull();
  });

  it('budget exhaustion skips extraction entirely (no model call, no rows, not marked done)', async () => {
    const ep = await seedEpisode('{user}: I am from Tokyo\n{assistant}: Nice!');
    const invoker = vi.fn();
    const service = new FactExtractionService(prisma, factStore, makeBudget(false), invoker);

    const written = await service.processBatch(makeJob([ep]));

    expect(written).toBe(0);
    expect(invoker).not.toHaveBeenCalled();
    expect(await prisma.memoryFact.count()).toBe(0);
    expect(
      (await prisma.memory.findUniqueOrThrow({ where: { id: ep } })).factsExtractedAt
    ).toBeNull();
  });

  it('AC #4: fail-to-skip on non-JSON response or permanent model error writes nothing and does NOT mark done', async () => {
    const ep = await seedEpisode('{user}: hello\n{assistant}: hi');
    const badJsonInvoker = mockInvoker('I cannot help with that.');
    const s1 = new FactExtractionService(prisma, factStore, makeBudget(), badJsonInvoker);

    expect(await s1.processBatch(makeJob([ep]))).toBe(0);
    expect(await prisma.memoryFact.count()).toBe(0);
    expect(
      (await prisma.memory.findUniqueOrThrow({ where: { id: ep } })).factsExtractedAt
    ).toBeNull();

    const failingInvoker = vi
      .fn<SystemModelInvoker>()
      .mockRejectedValue(Object.assign(new Error('Bad request'), { status: 400 }));
    const s2 = new FactExtractionService(prisma, factStore, makeBudget(), failingInvoker);

    expect(await s2.processBatch(makeJob([ep]))).toBe(0);
    expect(await prisma.memoryFact.count()).toBe(0);
    expect(
      (await prisma.memory.findUniqueOrThrow({ where: { id: ep } })).factsExtractedAt
    ).toBeNull();
  });

  describe('newest evidence wins', () => {
    const JAN = '2026-01-15T00:00:00.000Z';
    const MAR = '2026-03-15T00:00:00.000Z';
    const MAY = '2026-05-15T00:00:00.000Z';
    const JUN = '2026-06-15T00:00:00.000Z';
    const AUG = '2026-08-15T00:00:00.000Z';
    const SEP = '2026-09-15T00:00:00.000Z';
    const DEC = '2026-12-15T00:00:00.000Z';

    interface FactSeed {
      tags?: string[];
      sources?: string[];
    }

    async function seedFact(
      statement: string,
      validFrom: string,
      { tags = ['user'], sources = [] }: FactSeed = {}
    ): Promise<string> {
      return factStore.writeFactWithSupersessions(
        {
          personalityId: PERSONALITY,
          personaId: PERSONA,
          statement,
          entityTags: tags,
          salience: 0.6,
          isFiction: false,
          sourceMemoryIds: sources,
          extractionJobId: 'seed',
          validFrom: new Date(validFrom),
        },
        [],
        await factStore.embedStatement(statement)
      );
    }

    async function markSuperseded(id: string, successorId: string): Promise<void> {
      await prisma.memoryFact.update({
        where: { id },
        data: { supersededAt: new Date(SEP), supersededById: successorId },
      });
    }

    async function markForgotten(id: string, at: string): Promise<void> {
      await prisma.memoryFact.update({
        where: { id },
        data: { forgotten: true, supersededAt: new Date(at) },
      });
    }

    const usageRows = () => prisma.usageLog.count({ where: { userId: USER } });
    const row = (id: string) => prisma.memoryFact.findUniqueOrThrow({ where: { id } });
    const byStatement = (statement: string) =>
      prisma.memoryFact.findFirstOrThrow({ where: { statement } });
    const activeStatements = async (): Promise<string[]> =>
      (await prisma.memoryFact.findMany({ where: { supersededAt: null, forgotten: false } }))
        .map(f => f.statement)
        .sort();
    const stamp = async (ep: string): Promise<Date | null> =>
      (await prisma.memory.findUniqueOrThrow({ where: { id: ep } })).factsExtractedAt;

    async function similarityTo(statement: string, id: string): Promise<number> {
      const vector = await factStore.embedStatement(statement);
      const [{ similarity }] = await prisma.$queryRawUnsafe<{ similarity: number }[]>(
        `SELECT 1 - (embedding <=> '[${vector.join(',')}]'::vector) AS similarity
         FROM memory_facts WHERE id = '${id}'`
      );
      return similarity;
    }

    /** Runs one episode through the real chain with only the model faked. */
    async function extract(
      createdAt: string,
      statement: string,
      options: {
        /** Statement of the known fact the model names as superseded. */
        supersedes?: string;
        tags?: string[];
        force?: string;
      } = {}
    ): Promise<{ ep: string; written: number; consumed: number; refunded: number }> {
      const ep =
        options.force ?? (await seedEpisode(`{user}: ${statement} (${createdAt})`, createdAt));
      const invoker = vi.fn<SystemModelInvoker>().mockImplementation(async prompt => {
        let supersedesIndex: number | null = null;
        if (options.supersedes !== undefined) {
          const named = prompt
            .split('\n')
            .map(line => /^\[(\d+)\] (.*)$/.exec(line.trim()))
            .find(m => m?.[2] === options.supersedes);
          if (named === null || named === undefined) {
            throw new Error(`"${options.supersedes}" is not in the known-facts list`);
          }
          supersedesIndex = Number(named[1]);
        }
        return {
          content: JSON.stringify({
            facts: [
              {
                statement,
                entityTags: options.tags ?? ['user'],
                salience: 0.7,
                supersedesIndex,
              },
            ],
          }),
          tokensIn: 10,
          tokensOut: 5,
          provider: AIProvider.OpenRouter,
          model: 'z-ai/glm-5.2',
        };
      });
      const budget = makeBudget();
      const consume = vi.spyOn(budget, 'tryConsume');
      const refund = vi.spyOn(budget, 'refund');
      const service = new FactExtractionService(prisma, factStore, budget, invoker);
      const written = await service.processBatch(
        makeJob([ep], options.force === undefined ? {} : { forceReextract: true })
      );
      return {
        ep,
        written,
        consumed: consume.mock.calls.length,
        refunded: refund.mock.calls.length,
      };
    }

    const DENVER = 'The user lives in Denver';
    const BOSTON = 'The user lives in Boston';

    it('stores an older statement named against a newer fact as history', async () => {
      const denverId = await seedFact(DENVER, DEC);
      const before = await row(denverId);

      const usageBefore = await usageRows();
      const { ep, consumed, refunded } = await extract(AUG, BOSTON, { supersedes: DENVER });

      expect({ consumed, refunded }).toEqual({ consumed: 1, refunded: 0 });
      expect((await usageRows()) - usageBefore).toBe(1);

      expect(await row(denverId)).toEqual(before);
      const boston = await byStatement(BOSTON);
      expect(boston.supersededAt).not.toBeNull();
      expect(boston.supersededById).toBe(denverId);
      expect(await activeStatements()).toEqual([DENVER]);
      expect(await stamp(ep)).not.toBeNull();
    });

    it('applies the same rule to a target found by similarity alone', async () => {
      const newer = 'The user favorite color is blue';
      const older = 'The user favorite color is navy blue';
      const newerId = await seedFact(newer, DEC, { tags: ['user', 'color'] });
      expect(await similarityTo(older, newerId)).toBeGreaterThanOrEqual(0.88);

      await extract(AUG, older, { tags: ['user', 'color'] });

      expect((await byStatement(older)).supersededById).toBe(newerId);
      expect(await activeStatements()).toEqual([newer]);
    });

    it('does not revive a replaced fact from evidence older than its replacement', async () => {
      const aId = await seedFact(BOSTON, JAN);
      const bId = await seedFact(DENVER, DEC);
      await markSuperseded(aId, bId);
      const before = await row(aId);

      const { written } = await extract(MAY, BOSTON);

      expect(written).toBe(0);
      expect(await row(aId)).toEqual(before);
      expect(await activeStatements()).toEqual([DENVER]);
    });

    it('compares with the end of the chain, not the next link', async () => {
      const aId = await seedFact(BOSTON, JAN);
      const bId = await seedFact('The user lives in Chicago', MAR);
      const cId = await seedFact(DENVER, DEC);
      await markSuperseded(aId, bId);
      await markSuperseded(bId, cId);

      await extract(MAY, BOSTON);

      expect((await row(aId)).supersededById).toBe(bId);
      expect(await activeStatements()).toEqual([DENVER]);
    });

    it('retires an older conflict even when the statement itself stays history', async () => {
      const chicago = 'The user lives in Chicago';
      const aId = await seedFact(BOSTON, JAN);
      const bId = await seedFact(DENVER, DEC);
      await markSuperseded(aId, bId);
      const cId = await seedFact(chicago, MAR);

      await extract(MAY, BOSTON, { supersedes: chicago });

      expect((await row(cId)).supersededById).toBe(aId);
      expect((await row(aId)).supersededById).toBe(bId);
      expect(await activeStatements()).toEqual([DENVER]);
    });

    it('retires an older conflict of an active fact repeated from still older evidence', async () => {
      const denverId = await seedFact(DENVER, DEC);
      const bostonId = await seedFact(BOSTON, SEP);

      await extract(AUG, DENVER, { supersedes: BOSTON });

      expect((await row(bostonId)).supersededById).toBe(denverId);
      expect((await row(denverId)).supersededAt).toBeNull();
      expect((await row(denverId)).validFrom).toEqual(new Date(DEC));
      expect(await activeStatements()).toEqual([DENVER]);
    });

    it('yields an active fact repeated from older evidence to a conflict newer than both', async () => {
      const denverId = await seedFact(DENVER, SEP);
      const bostonId = await seedFact(BOSTON, DEC);

      await extract(AUG, DENVER, { supersedes: BOSTON });

      expect((await row(denverId)).supersededById).toBe(bostonId);
      expect(await activeStatements()).toEqual([BOSTON]);
    });

    it('revives a soft-deleted fact, then yields it to a newer conflicting one', async () => {
      const aId = await seedFact(BOSTON, JAN);
      await prisma.memoryFact.update({ where: { id: aId }, data: { visibility: 'deleted' } });
      const bId = await seedFact(DENVER, DEC);

      await extract(MAY, BOSTON, { supersedes: DENVER });

      const a = await row(aId);
      expect(a.visibility).toBe('normal');
      expect(a.supersededById).toBe(bId);
      expect(await activeStatements()).toEqual([DENVER]);
    });

    it('revives a soft-deleted fact as active when nothing conflicts', async () => {
      const aId = await seedFact(BOSTON, JAN);
      await prisma.memoryFact.update({ where: { id: aId }, data: { visibility: 'deleted' } });

      await extract(MAY, BOSTON);

      const a = await row(aId);
      expect(a.visibility).toBe('normal');
      expect(a.supersededAt).toBeNull();
    });

    it('retires the older conflict and yields to the newer one in the same write', async () => {
      const olderId = await seedFact('The user lives in Chicago', JAN);
      const newerId = await seedFact(DENVER, DEC);
      const ep = await seedEpisode('{user}: I live in Boston\n{assistant}: ok', JUN);

      await factStore.commitExtractionGroup({
        personalityId: PERSONALITY,
        personaId: PERSONA,
        memoryIds: [ep],
        facts: [
          {
            fact: {
              personalityId: PERSONALITY,
              personaId: PERSONA,
              statement: BOSTON,
              entityTags: ['user'],
              salience: 0.7,
              isFiction: false,
              sourceMemoryIds: [ep],
              extractionJobId: 'job-both',
              validFrom: new Date(JUN),
            },
            supersededIds: [olderId, newerId],
            protectedConflictIds: [],
            embedding: await factStore.embedStatement(BOSTON),
          },
        ],
      });

      const boston = await byStatement(BOSTON);
      expect((await row(olderId)).supersededById).toBe(boston.id);
      expect(boston.supersededById).toBe(newerId);
      expect(await activeStatements()).toEqual([DENVER]);
    });

    it.each([
      ['corrected', { tier: 'corrected' }],
      ['locked', { isLocked: true }],
    ])('yields to a newer %s fact without modifying it', async (_label, protection) => {
      const denverId = await seedFact(DENVER, DEC);
      await prisma.memoryFact.update({ where: { id: denverId }, data: protection });
      const before = await row(denverId);

      await extract(AUG, BOSTON, { supersedes: DENVER });

      expect(await row(denverId)).toEqual(before);
      expect((await byStatement(BOSTON)).supersededById).toBe(denverId);
      expect(await activeStatements()).toEqual([DENVER]);
    });

    it('leaves an older locked fact and the newer statement both active', async () => {
      const denverId = await seedFact(DENVER, JAN);
      await prisma.memoryFact.update({ where: { id: denverId }, data: { isLocked: true } });

      await extract(AUG, BOSTON, { supersedes: DENVER });

      expect(await activeStatements()).toEqual([BOSTON, DENVER]);
    });

    const ALLERGY = 'The user has a peanut allergy';
    const REWORDED = 'The user has an allergy to peanuts';

    it('drops a forgotten fact reworded from evidence before the forgetting', async () => {
      const id = await seedFact(ALLERGY, JAN, { tags: ['user', 'allergy'] });
      await markForgotten(id, JUN);
      expect(await similarityTo(REWORDED, id)).toBeGreaterThanOrEqual(0.88);

      const usageBefore = await usageRows();
      const { ep, written, consumed, refunded } = await extract(MAR, REWORDED, {
        tags: ['user', 'allergy'],
      });

      expect({ consumed, refunded }).toEqual({ consumed: 1, refunded: 0 });
      expect((await usageRows()) - usageBefore).toBe(1);

      expect(written).toBe(0);
      expect(await prisma.memoryFact.count()).toBe(1);
      expect(await stamp(ep)).not.toBeNull();
    });

    it('learns it again from evidence after the forgetting', async () => {
      const id = await seedFact(ALLERGY, JAN, { tags: ['user', 'allergy'] });
      await markForgotten(id, JUN);

      await extract(SEP, REWORDED, { tags: ['user', 'allergy'] });

      expect(await activeStatements()).toEqual([REWORDED]);
    });

    it('retires nothing when the written row is the forgotten one', async () => {
      const id = await seedFact(ALLERGY, JAN);
      await markForgotten(id, JUN);
      await seedFact(DENVER, MAR);

      await extract(SEP, ALLERGY, { supersedes: DENVER });

      expect((await row(id)).forgotten).toBe(true);
      expect(await activeStatements()).toEqual([DENVER]);
    });

    it('refreshes the date and sources of a re-asserted fact that retires another', async () => {
      const oldSource = '00000000-0000-4000-8000-000000000009';
      const eId = await seedFact(DENVER, JAN, { sources: [oldSource] });
      const tId = await seedFact(BOSTON, JUN);

      const { ep } = await extract(DEC, DENVER, { supersedes: BOSTON });

      expect((await row(tId)).supersededById).toBe(eId);
      const e = await row(eId);
      expect(e.supersededAt).toBeNull();
      expect(e.validFrom).toEqual(new Date(DEC));
      expect([...e.sourceMemoryIds].sort()).toEqual([oldSource, ep].sort());
    });

    it('lets the new fact win when the evidence dates are equal', async () => {
      const denverId = await seedFact(DENVER, AUG);

      await extract(AUG, BOSTON, { supersedes: DENVER });

      expect((await row(denverId)).supersededById).toBe((await byStatement(BOSTON)).id);
      expect(await activeStatements()).toEqual([BOSTON]);
    });

    it('keeps the newer fact active through a forced re-extraction of an older episode', async () => {
      const denverId = await seedFact(DENVER, DEC);
      const ep = await seedEpisode('{user}: I live in Boston\n{assistant}: ok', AUG);
      await prisma.memory.update({ where: { id: ep }, data: { factsExtractedAt: new Date(SEP) } });

      await extract(AUG, BOSTON, { supersedes: DENVER, force: ep });

      expect((await row(denverId)).supersededAt).toBeNull();
      expect((await byStatement(BOSTON)).supersededById).toBe(denverId);
    });

    it('ends with the last statement active when a move is undone in date order', async () => {
      const SEATTLE = 'The user lives in Seattle';
      await extract(JAN, SEATTLE);
      await extract(MAR, DENVER, { supersedes: SEATTLE });
      await extract(MAY, SEATTLE, { supersedes: DENVER });

      expect(await activeStatements()).toEqual([SEATTLE]);
    });

    it('revives a self-pointing row, which has no active end', async () => {
      const id = await seedFact(BOSTON, JAN);
      await markSuperseded(id, id);

      await extract(MAY, BOSTON);

      expect((await row(id)).supersededAt).toBeNull();
    });

    it('revives a row in a two-row cycle, which has no active end', async () => {
      const aId = await seedFact(BOSTON, JAN);
      const bId = await seedFact(DENVER, DEC);
      await markSuperseded(aId, bId);
      await markSuperseded(bId, aId);

      await extract(MAY, BOSTON);

      expect((await row(aId)).supersededAt).toBeNull();
    });
  });

  describe('account-erasure suppression (TASK-1989)', () => {
    const SALT = '0123456789abcdef0123456789abcdef';
    const ERASED_AT = new Date('2026-06-01T00:00:00Z');
    const FUTURE = new Date('2099-01-01T00:00:00Z');
    const PAST = new Date('2020-01-01T00:00:00Z');
    const OTHER_CHAR = '4f9b0f66-0000-4000-8000-00000000f009';

    async function seedSuppression(
      overrides: {
        name?: string;
        talkedPersonalityIds?: string[];
        erasedAt?: Date;
        expiresAt?: Date;
      } = {}
    ): Promise<void> {
      await prisma.erasedEntitySuppression.create({
        data: {
          salt: SALT,
          nameHashes: [hashErasedEntityName(SALT, overrides.name ?? 'deletedperson')],
          talkedPersonalityIds: overrides.talkedPersonalityIds ?? [PERSONALITY],
          erasedAt: overrides.erasedAt ?? ERASED_AT,
          expiresAt: overrides.expiresAt ?? FUTURE,
        },
      });
    }

    async function runExtract(
      episodes: { text: string; createdAt: string }[],
      statement: string,
      entityTags: string[]
    ): Promise<{ epIds: string[]; written: number }> {
      const epIds: string[] = [];
      for (const ep of episodes) {
        epIds.push(await seedEpisode(ep.text, ep.createdAt));
      }
      const service = new FactExtractionService(
        prisma,
        factStore,
        makeBudget(),
        mockInvoker(
          JSON.stringify({
            facts: [{ statement, entityTags, salience: 0.7, supersedesIndex: null }],
          })
        )
      );
      const written = await service.processBatch(makeJob(epIds));
      return { epIds, written };
    }

    it('drops a user:-tagged fact from a pre-deletion episode and still stamps facts_extracted_at', async () => {
      await seedSuppression({ talkedPersonalityIds: [] });

      const { epIds, written } = await runExtract(
        [{ text: '{user}: DeletedPerson loves chess', createdAt: '2026-05-01T00:00:00Z' }],
        'DeletedPerson loves chess',
        ['user:deletedperson']
      );

      expect(written).toBe(0);
      expect(await prisma.memoryFact.count()).toBe(0);
      const ep = await prisma.memory.findUniqueOrThrow({ where: { id: epIds[0] } });
      expect(ep.factsExtractedAt).not.toBeNull();
    });

    it('drops person: only on talked-to characters and writes it on untouched characters', async () => {
      await seedSuppression({ talkedPersonalityIds: [PERSONALITY] });

      const talked = await runExtract(
        [{ text: '{user}: DeletedPerson moved away', createdAt: '2026-05-01T00:00:00Z' }],
        'DeletedPerson moved away',
        ['person:deletedperson']
      );
      expect(talked.written).toBe(0);
      expect(await prisma.memoryFact.count()).toBe(0);

      await prisma.erasedEntitySuppression.deleteMany();
      await seedSuppression({ talkedPersonalityIds: [OTHER_CHAR] });

      const untouched = await runExtract(
        [{ text: '{user}: DeletedPerson likes baking', createdAt: '2026-05-01T00:00:00Z' }],
        'DeletedPerson likes baking',
        ['person:deletedperson']
      );
      expect(untouched.written).toBe(1);
      expect(await prisma.memoryFact.count()).toBe(1);
    });

    it('writes the fact when the holding owner is a namesake (matches holder username)', async () => {
      await seedSuppression({ name: 'factuser', talkedPersonalityIds: [PERSONALITY] });

      const { written } = await runExtract(
        [{ text: '{user}: factuser likes coffee', createdAt: '2026-05-01T00:00:00Z' }],
        'factuser likes coffee',
        ['user:factuser']
      );

      expect(written).toBe(1);
    });

    it('writes the fact from a post-deletion episode (createdAt > erasedAt)', async () => {
      await seedSuppression();

      const { written } = await runExtract(
        [{ text: '{user}: DeletedPerson returned', createdAt: '2026-07-01T00:00:00Z' }],
        'DeletedPerson returned',
        ['user:deletedperson']
      );

      expect(written).toBe(1);
    });

    it('drops the fact for a mixed pre/post-deletion batch because oldestSourceAt <= erasedAt', async () => {
      await seedSuppression();

      const { written } = await runExtract(
        [
          { text: '{user}: DeletedPerson spoke earlier', createdAt: '2026-05-01T00:00:00Z' },
          { text: '{user}: DeletedPerson spoke later', createdAt: '2026-07-01T00:00:00Z' },
        ],
        'DeletedPerson spoke twice',
        ['user:deletedperson']
      );

      expect(written).toBe(0);
    });

    it('writes the fact when the suppression record is expired or the tag prefix is character:', async () => {
      await seedSuppression({ expiresAt: PAST });
      const expired = await runExtract(
        [{ text: '{user}: DeletedPerson likes jazz', createdAt: '2026-05-01T00:00:00Z' }],
        'DeletedPerson likes jazz',
        ['user:deletedperson']
      );
      expect(expired.written).toBe(1);

      await prisma.erasedEntitySuppression.deleteMany();
      await seedSuppression();
      const nonPerson = await runExtract(
        [{ text: '{user}: DeletedPerson character note', createdAt: '2026-05-01T00:00:00Z' }],
        'DeletedPerson character note',
        ['character:deletedperson']
      );
      expect(nonPerson.written).toBe(1);
    });

    it('cleanupExpiredErasedEntitySuppressions deletes only expired rows', async () => {
      await seedSuppression({ expiresAt: PAST });
      await seedSuppression({ name: 'stillactive', expiresAt: FUTURE });

      const result = await cleanupExpiredErasedEntitySuppressions(
        prisma,
        new Date('2026-12-29T00:00:00Z')
      );

      expect(result.deletedCount).toBe(1);
      expect(await prisma.erasedEntitySuppression.count()).toBe(1);
    });
  });
});
