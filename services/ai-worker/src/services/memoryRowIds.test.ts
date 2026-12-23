/**
 * The planned ids must be the ids `addMemory` writes: a caller deletes by them
 * when the store that would report them never ran to completion. Runs the real
 * chunker.
 */

import { describe, it, expect, vi } from 'vitest';
import { deterministicMemoryUuid } from '@tzurot/common-types/constants/memory';
import { splitTextByTokens } from '@tzurot/common-types/utils/textChunker';
import type { IEmbeddingService } from '@tzurot/embeddings';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { memoryRowId, plannedMemoryIds } from './memoryRowIds.js';
import { PgvectorMemoryAdapter } from './PgvectorMemoryAdapter.js';

const PERSONA = 'persona-123';
const PERSONALITY = 'personality-456';

function adapter(): PgvectorMemoryAdapter {
  const embeddingService = {
    initialize: vi.fn().mockResolvedValue(true),
    getEmbedding: vi.fn().mockResolvedValue(new Float32Array(384).fill(0.1)),
    getDimensions: vi.fn().mockReturnValue(384),
    isServiceReady: vi.fn().mockReturnValue(true),
    shutdown: vi.fn().mockResolvedValue(undefined),
  } satisfies IEmbeddingService;
  const prisma = { $executeRaw: vi.fn().mockResolvedValue(1) } as unknown as PrismaClient;
  return new PgvectorMemoryAdapter(prisma, embeddingService);
}

async function written(text: string): Promise<string[]> {
  return adapter().addMemory({
    text,
    metadata: {
      personaId: PERSONA,
      personalityId: PERSONALITY,
      canonScope: 'personal',
      createdAt: Date.now(),
    },
  });
}

describe('memoryRowId', () => {
  it('hashes the text itself, and the chunk suffix for a chunk', () => {
    const base = { personaId: PERSONA, personalityId: PERSONALITY, text: 'hello' };

    expect(memoryRowId(base)).toBe(deterministicMemoryUuid(PERSONA, PERSONALITY, 'hello'));
    expect(memoryRowId({ ...base, chunkIndex: 0 })).toBe(
      deterministicMemoryUuid(PERSONA, PERSONALITY, 'hello::chunk::0')
    );
  });
});

describe('plannedMemoryIds', () => {
  it('equals what addMemory writes for a text that fits', async () => {
    const text = '{user}: hi\n{assistant}: hello';

    const planned = plannedMemoryIds({ personaId: PERSONA, personalityId: PERSONALITY, text });

    expect(planned).toHaveLength(1);
    expect(planned).toEqual(await written(text));
  });

  it('plans exactly one id for empty text, the id of the unchunked row', () => {
    const planned = plannedMemoryIds({ personaId: PERSONA, personalityId: PERSONALITY, text: '' });

    expect(planned).toEqual([
      memoryRowId({ personaId: PERSONA, personalityId: PERSONALITY, text: '' }),
    ]);
  });

  it('equals what addMemory writes for a chunked text, in chunk order', async () => {
    const text = `{user}: ${'a long sentence about nothing in particular. '.repeat(2000)}\n{assistant}: ok`;
    expect(splitTextByTokens(text).wasChunked).toBe(true);

    const planned = plannedMemoryIds({ personaId: PERSONA, personalityId: PERSONALITY, text });

    expect(planned.length).toBeGreaterThan(1);
    expect(planned).toEqual(await written(text));
  });
});
