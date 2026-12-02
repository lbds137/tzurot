/**
 * Component test: the batched sibling-expansion query over REAL PGLite +
 * pgvector. The unit suite mocks `$queryRaw`, so it cannot see the SQL's
 * visibility filter or its deterministic ordering; this file pins both:
 *
 * 1. The `visibility = 'normal'` filter excludes soft-deleted (or otherwise
 *    non-normal) sibling rows from a chunk group's fetch.
 * 2. The merge restores groups in first-occurrence order of the matched
 *    heads, with `chunk_index` order within each group.
 *
 * Deterministic vectors are seeded via raw SQL — no embedding model needed,
 * so this suite stays light.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { type PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { LOCAL_EMBEDDING_DIMENSIONS } from '@tzurot/embeddings';
import { expandWithSiblings } from './PgvectorSiblingExpander.js';
import type { PgvectorMemoryDocument } from './PgvectorTypes.js';

const USER = '5a1c0f66-0000-4000-8000-00000000e001';
const PERSONA = '5a1c0f66-0000-4000-8000-00000000e002';
const PERSONALITY = '5a1c0f66-0000-4000-8000-00000000e003';
const SYSTEM_PROMPT = '5a1c0f66-0000-4000-8000-00000000e004';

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

describe('PgvectorSiblingExpander (component, PGLite)', () => {
  let pglite: PGlite;
  let prisma: PrismaClient;

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;

    await seedUserWithPersona(prisma, {
      userId: USER,
      personaId: PERSONA,
      discordId: '900000000000000071',
      username: 'siblingexpanderuser',
      personaName: 'Sibling Persona',
      personaPreferredName: 'Sib',
      personaContent: 'The sibling-expansion persona',
    });
    await prisma.$executeRaw`
      INSERT INTO system_prompts (id, name, content, updated_at)
      VALUES (${SYSTEM_PROMPT}::uuid, 'SE Prompt', 'You are a memory bot.', NOW())
    `;
    await prisma.$executeRaw`
      INSERT INTO personalities (id, name, display_name, slug, system_prompt_id, character_info, personality_traits, owner_id, updated_at)
      VALUES (${PERSONALITY}::uuid, 'SEBot', 'SE Bot', 'sebot', ${SYSTEM_PROMPT}::uuid, 'SE character', 'Curious', ${USER}::uuid, NOW())
    `;
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.$executeRaw`DELETE FROM memories`;
  });

  async function seedChunk(
    id: string,
    chunkGroupId: string,
    chunkIndex: number,
    totalChunks: number,
    visibility: string,
    content: string
  ): Promise<void> {
    const vecSql = `'[${BASIS_VECTOR.join(',')}]'::vector`;
    await prisma.$executeRawUnsafe(
      `INSERT INTO memories
         (id, persona_id, personality_id, content, embedding, visibility,
          chunk_group_id, chunk_index, total_chunks, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, ${vecSql}, $5,
          $6::uuid, $7, $8, NOW(), NOW())`,
      id,
      PERSONA,
      PERSONALITY,
      content,
      visibility,
      chunkGroupId,
      chunkIndex,
      totalChunks
    );
  }

  it('excludes non-normal siblings and merges groups in first-occurrence order, chunk_index order within each group', async () => {
    const groupOne = nextId();
    const groupTwo = nextId();
    const [g1c0, g1c1, g1c2, g1cx, g2c0, g2c1] = [
      nextId(),
      nextId(),
      nextId(),
      nextId(),
      nextId(),
      nextId(),
    ];

    // Group one: three normal chunks plus a soft-deleted sibling that must
    // NOT ride the fetch. Chunk 2 is seeded BEFORE chunk 1, so the SQL's
    // `chunk_index ASC` is what puts the fetched siblings back in order —
    // without it, insertion order would leak chunk 2 ahead of chunk 1.
    await seedChunk(g1c0, groupOne, 0, 4, 'normal', 'group 1 chunk 0');
    await seedChunk(g1c2, groupOne, 2, 4, 'normal', 'group 1 chunk 2');
    await seedChunk(g1c1, groupOne, 1, 4, 'normal', 'group 1 chunk 1');
    await seedChunk(g1cx, groupOne, 3, 4, 'deleted', 'group 1 deleted chunk');
    await seedChunk(g2c0, groupTwo, 0, 2, 'normal', 'group 2 chunk 0');
    await seedChunk(g2c1, groupTwo, 1, 2, 'normal', 'group 2 chunk 1');

    // Matched heads: group TWO first, group one second — groupTwo sorts after
    // groupOne in the SQL's chunk_group_id ASC order, so first-occurrence
    // merge order deliberately differs from the SQL's row order and a plain
    // SQL-order merge would interleave the groups differently.
    const documents: PgvectorMemoryDocument[] = [
      {
        pageContent: 'group 2 chunk 0',
        metadata: { id: g2c0, chunkGroupId: groupTwo, chunkIndex: 0, totalChunks: 2 },
      },
      {
        pageContent: 'group 1 chunk 0',
        metadata: { id: g1c0, chunkGroupId: groupOne, chunkIndex: 0, totalChunks: 4 },
      },
    ];

    const expanded = await expandWithSiblings(prisma, documents, PERSONA);

    // Heads deduped against the input and keep their input order; each
    // group's fetched siblings follow in first-occurrence order (group two's
    // sibling before group one's) and chunk_index order within each group —
    // group one's chunk 1 then chunk 2, NOT the seeded insertion order;
    // the deleted sibling is nowhere in the result.
    expect(expanded.map(doc => doc.metadata?.id)).toEqual([g2c0, g1c0, g2c1, g1c1, g1c2]);
    expect(expanded.map(doc => doc.pageContent)).toEqual([
      'group 2 chunk 0',
      'group 1 chunk 0',
      'group 2 chunk 1',
      'group 1 chunk 1',
      'group 1 chunk 2',
    ]);
    expect(expanded.some(doc => doc.metadata?.id === g1cx)).toBe(false);
  });
});
