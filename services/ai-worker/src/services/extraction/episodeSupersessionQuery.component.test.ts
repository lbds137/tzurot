/**
 * Component test: `FactStore.findEpisodeSupersessions` row-cap truncation and
 * soft-deleted-intermediate walk-through, over REAL PGLite + pgvector.
 *
 * `FactStore.component.test.ts` covers the chain shapes (multi-hop, cycles,
 * forgotten terminal/intermediate); this file pins the two SQL behaviors the
 * review of the supersession feature flagged as unproven:
 *
 * 1. The `LIMIT cap+1` truncation ORDERS forgotten rows FIRST, so a forgotten
 *    successor is never silently dropped from the result window by a flood of
 *    superseded matches.
 * 2. The recursive walk's join has NO visibility filter on intermediate nodes
 *    (deliberate asymmetry: only the terminal's visibility gates the
 *    replacement) — a soft-deleted intermediate B in A -> B(deleted) -> C
 *    still surfaces C.
 *
 * Deterministic vectors (exact cosine 1 to the basis vector) are seeded via
 * raw SQL — no embedding model needed, so this suite stays light.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { type PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { LOCAL_EMBEDDING_DIMENSIONS } from '@tzurot/embeddings';
import { FactStore } from './FactStore.js';
import { EPISODE_SUPERSESSION_QUERY_CAP } from './episodeSupersessionQuery.js';

const USER = '5a1c0f66-0000-4000-8000-00000000d001';
const PERSONA = '5a1c0f66-0000-4000-8000-00000000d002';
const PERSONALITY = '5a1c0f66-0000-4000-8000-00000000d003';
const SYSTEM_PROMPT = '5a1c0f66-0000-4000-8000-00000000d004';

let seq = 0;
const nextId = (): string => `5a1c0f66-0000-4000-8000-${(seq++).toString(16).padStart(12, '0')}`;

/** Deterministic 384-dim unit vector with exact cosine similarity `cosine` to the basis vector e0. */
function unitVectorWithCosine(cosine: number): number[] {
  const vec = new Array<number>(LOCAL_EMBEDDING_DIMENSIONS).fill(0);
  vec[0] = cosine;
  vec[1] = Math.sqrt(Math.max(0, 1 - cosine * cosine));
  return vec;
}

const BASIS_VECTOR = unitVectorWithCosine(1);

describe('episodeSupersessionQuery (component, PGLite)', () => {
  let pglite: PGlite;
  let prisma: PrismaClient;
  let factStore: FactStore;

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;

    await seedUserWithPersona(prisma, {
      userId: USER,
      personaId: PERSONA,
      discordId: '900000000000000061',
      username: 'supersessionqueryuser',
      personaName: 'Supersession Persona',
      personaPreferredName: 'Sup',
      personaContent: 'The supersession-query persona',
    });
    await prisma.$executeRaw`
      INSERT INTO system_prompts (id, name, content, updated_at)
      VALUES (${SYSTEM_PROMPT}::uuid, 'SQ Prompt', 'You are a fact bot.', NOW())
    `;
    await prisma.$executeRaw`
      INSERT INTO personalities (id, name, display_name, slug, system_prompt_id, character_info, personality_traits, owner_id, updated_at)
      VALUES (${PERSONALITY}::uuid, 'SQBot', 'SQ Bot', 'sqbot', ${SYSTEM_PROMPT}::uuid, 'SQ character', 'Precise', ${USER}::uuid, NOW())
    `;

    // findEpisodeSupersessions never embeds (memoryIds in, matches out), so a
    // stub satisfies the constructor's interface without the model download.
    factStore = new FactStore(prisma, {
      isServiceReady: () => true,
      getEmbedding: async () => null,
    } as never);
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.$executeRaw`DELETE FROM memory_facts`;
    await prisma.$executeRaw`DELETE FROM memories`;
  });

  async function seedMemory(content: string): Promise<string> {
    const id = nextId();
    const vecSql = `'[${BASIS_VECTOR.join(',')}]'::vector`;
    await prisma.$executeRawUnsafe(
      `INSERT INTO memories
         (id, persona_id, personality_id, content, embedding, visibility, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, ${vecSql}, 'normal', NOW(), NOW())`,
      id,
      PERSONA,
      PERSONALITY,
      content
    );
    return id;
  }

  interface SeedFactOpts {
    statement: string;
    supersededAt?: string | null;
    supersededById?: string | null;
    forgotten?: boolean;
    visibility?: string;
    sourceMemoryIds?: string[];
  }

  async function seedFact(opts: SeedFactOpts): Promise<string> {
    const id = nextId();
    const vecSql = `'[${BASIS_VECTOR.join(',')}]'::vector`;
    await prisma.$executeRawUnsafe(
      `INSERT INTO memory_facts
         (id, personality_id, persona_id, statement, embedding, salience, valid_from,
          superseded_at, superseded_by_id, forgotten, visibility, is_locked, tier,
          source_memory_ids, entity_tags, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, ${vecSql}, 0.5, '2026-01-01T00:00:00Z'::timestamptz,
          $5::timestamptz, $6::uuid, $7, $8, false, 'observed',
          $9::text[], ARRAY[]::text[], NOW(), NOW())`,
      id,
      PERSONALITY,
      PERSONA,
      opts.statement,
      opts.supersededAt ?? null,
      opts.supersededById ?? null,
      opts.forgotten ?? false,
      opts.visibility ?? 'normal',
      opts.sourceMemoryIds ?? []
    );
    return id;
  }

  it('truncates at the row cap but keeps forgotten rows inside the window (they sort first)', async () => {
    // More matchable pairs than the cap: EPISODE_SUPERSESSION_QUERY_CAP
    // superseded (dangling) rows PLUS a handful of forgotten rows. All pairs
    // share cosine similarity 1, so without the forgotten-first ORDER BY the
    // forgotten rows would tie-break to arbitrary positions and risk falling
    // outside the truncated window.
    const supersededMemoryIds: string[] = [];
    for (let i = 0; i < EPISODE_SUPERSESSION_QUERY_CAP; i++) {
      const memId = await seedMemory(`episode-superseded-${i}`);
      supersededMemoryIds.push(memId);
      await seedFact({
        statement: `superseded fact ${i}`,
        supersededAt: '2026-05-01T00:00:00Z',
        sourceMemoryIds: [memId],
      });
    }
    const forgottenMemoryIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      const memId = await seedMemory(`episode-forgotten-${i}`);
      forgottenMemoryIds.push(memId);
      await seedFact({
        statement: `forgotten fact ${i}`,
        forgotten: true,
        sourceMemoryIds: [memId],
      });
    }

    const matches = await factStore.findEpisodeSupersessions(
      [...supersededMemoryIds, ...forgottenMemoryIds],
      PERSONA,
      PERSONALITY
    );

    // The window is capped at exactly the row cap...
    expect(matches).toHaveLength(EPISODE_SUPERSESSION_QUERY_CAP);
    // ...every forgotten row survived it...
    const matchedIds = new Set(matches.map(m => m.memoryId));
    for (const memId of forgottenMemoryIds) {
      expect(matchedIds.has(memId)).toBe(true);
    }
    // ...and the forgotten rows sort first (status ordering, not chance).
    expect(matches.slice(0, forgottenMemoryIds.length).every(m => m.status === 'forgotten')).toBe(
      true
    );
    expect(matches.slice(forgottenMemoryIds.length).every(m => m.status === 'superseded')).toBe(
      true
    );
  });

  it('passes through a soft-deleted intermediate fact (A -> B(deleted) -> C(active)) and surfaces C', async () => {
    const memId = await seedMemory('episode with a deleted-middle chain');
    const factC = await seedFact({ statement: 'C is the active replacement' });
    const factB = await seedFact({
      statement: 'B is the soft-deleted intermediate',
      supersededAt: '2026-05-02T00:00:00Z',
      supersededById: factC,
      visibility: 'deleted',
    });
    await seedFact({
      statement: 'A is the original',
      supersededAt: '2026-05-01T00:00:00Z',
      supersededById: factB,
      sourceMemoryIds: [memId],
    });

    const matches = await factStore.findEpisodeSupersessions([memId], PERSONA, PERSONALITY);

    expect(matches).toHaveLength(1);
    expect(matches[0]).toEqual({
      memoryId: memId,
      status: 'superseded',
      matchSimilarity: expect.closeTo(1, 5),
      activeReplacement: {
        id: factC,
        statement: 'C is the active replacement',
        personalityId: PERSONALITY,
        personalityName: 'SQ Bot',
      },
    });
  });
});
