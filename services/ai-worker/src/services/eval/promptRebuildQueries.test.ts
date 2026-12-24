import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { leavesTraceSql } from '@tzurot/common-types/services/storedTurnModeSql';
import { PgvectorMemoryAdapter } from '../PgvectorMemoryAdapter.js';
import { FactRetriever } from '../FactRetriever.js';
import type { PgvectorMemoryDocument } from '../PgvectorTypes.js';
import type { SimilarFact } from '../extraction/FactStore.js';

// Explicit factory: LocalEmbeddingService is replaced with spies on initialize/shutdown.
// LOCAL_EMBEDDING_DIMENSIONS is kept from the actual module because FactStore reads it at runtime.
const embeddingSpies = vi.hoisted(() => ({
  construct: vi.fn(),
  initialize: vi.fn(),
  shutdown: vi.fn(),
}));

vi.mock('@tzurot/embeddings', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/embeddings')>('@tzurot/embeddings');
  return {
    LOCAL_EMBEDDING_DIMENSIONS: actual.LOCAL_EMBEDDING_DIMENSIONS,
    LocalEmbeddingService: class {
      constructor() {
        embeddingSpies.construct();
      }
      initialize = embeddingSpies.initialize;
      shutdown = embeddingSpies.shutdown;
      // PgvectorMemoryAdapter reads the dimension in its constructor.
      getDimensions = () => actual.LOCAL_EMBEDDING_DIMENSIONS;
    },
  };
});

import {
  SAMPLE_TRIGGER_LOOKBACK_SECONDS,
  createPrismaRebuildQueryDeps,
  fetchTriggerForSampleTurnFromDb,
  hasNoTraceRow,
  hasNonOwnerUserRow,
  toParticipantInfoMap,
  toStructuredHistoryEntry,
  type HistoryDbRow,
  type PersonaDbRow,
} from './promptRebuildQueries.js';

describe('hasNonOwnerUserRow', () => {
  const OWNER_PERSONAS = new Set(['owner-p1', 'owner-p2']);

  it('returns false when every user row belongs to the owner (assistant rows may carry any persona)', () => {
    expect(
      hasNonOwnerUserRow(
        [
          { role: 'user', persona_id: 'owner-p1' },
          { role: 'assistant', persona_id: 'other-user-persona' },
          { role: 'User', persona_id: 'owner-p2' },
        ],
        OWNER_PERSONAS
      )
    ).toBe(false);
  });

  it('returns true when any user row belongs to a non-owner persona', () => {
    expect(
      hasNonOwnerUserRow(
        [
          { role: 'user', persona_id: 'owner-p1' },
          { role: 'user', persona_id: 'stranger-p1' },
        ],
        OWNER_PERSONAS
      )
    ).toBe(true);
  });
});

describe('toStructuredHistoryEntry', () => {
  it('maps DB row fields and prefers persona_preferred_name when set', () => {
    const row: HistoryDbRow = {
      id: 'row-1',
      channel_id: 'chan-1',
      guild_id: 'guild-1',
      role: 'user',
      content: 'hello',
      created_at: new Date('2026-07-15T12:00:00.000Z'),
      persona_id: 'p-1',
      personality_id: 'char-1',
      discord_message_id: ['123'],
      message_metadata: { source: 'discord' },
      token_count: 5,
      persona_name: 'Victoria',
      persona_preferred_name: 'Vee',
      personality_name: 'Lyra',
      personality_slug: 'lyra',
    };

    expect(toStructuredHistoryEntry(row)).toEqual({
      id: 'row-1',
      discordMessageId: ['123'],
      role: 'user',
      content: 'hello',
      createdAt: '2026-07-15T12:00:00.000Z',
      personaId: 'p-1',
      personaName: 'Vee',
      tokenCount: 5,
      messageMetadata: { source: 'discord' },
      personalityId: 'char-1',
      personalityName: 'Lyra',
    });
  });
});

describe('toParticipantInfoMap', () => {
  it('marks only the active persona and preserves pronouns/preferredName', () => {
    const map = toParticipantInfoMap(
      new Map<string, PersonaDbRow>([
        [
          'p-1',
          {
            id: 'p-1',
            name: 'Victoria',
            preferred_name: 'Vee',
            pronouns: 'she/her',
            content: 'Engineer',
          },
        ],
        [
          'p-2',
          {
            id: 'p-2',
            name: 'Sam',
            preferred_name: null,
            pronouns: null,
            content: 'Gardener',
          },
        ],
      ]),
      'p-1'
    );

    expect(map.get('p-1')).toEqual({
      personaId: 'p-1',
      personaName: 'Victoria',
      preferredName: 'Vee',
      pronouns: 'she/her',
      content: 'Engineer',
      isActive: true,
    });
    expect(map.get('p-2')).toEqual({
      personaId: 'p-2',
      personaName: 'Sam',
      preferredName: undefined,
      pronouns: undefined,
      content: 'Gardener',
      isActive: false,
    });
  });
});

interface SqlLike {
  strings: readonly string[];
  values: readonly unknown[];
}

function isSqlLike(value: unknown): value is SqlLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    'strings' in value &&
    Array.isArray((value as SqlLike).strings) &&
    'values' in value &&
    Array.isArray((value as SqlLike).values)
  );
}

function flattenTaggedSql(
  strings: readonly string[],
  values: readonly unknown[]
): { sql: string; params: unknown[] } {
  let sql = '';
  const params: unknown[] = [];
  for (let i = 0; i < strings.length; i += 1) {
    sql += strings[i];
    if (i < values.length) {
      const value = values[i];
      if (isSqlLike(value)) {
        const nested = flattenTaggedSql(value.strings, value.values);
        sql += nested.sql;
        params.push(...nested.params);
      } else {
        params.push(value);
        sql += `$${params.length}`;
      }
    }
  }
  return { sql, params };
}

describe('fetchTriggerForSampleTurnFromDb', () => {
  it('bounds lookup to SAMPLE_TRIGGER_LOOKBACK_SECONDS before createdAt and filters by ch.personality_id = ...::uuid when personalityId is supplied', async () => {
    const queryRaw = vi.fn().mockResolvedValue([]);
    const prisma = { $queryRaw: queryRaw } as unknown as PrismaClient;
    const createdAt = new Date('2026-07-16T10:00:00.000Z');
    const expectedEarliest = new Date(createdAt.getTime() - SAMPLE_TRIGGER_LOOKBACK_SECONDS * 1000);

    const result = await fetchTriggerForSampleTurnFromDb(prisma, {
      channelId: 'chan-1',
      createdAt,
      ownerPersonaIds: new Set(['owner-p1']),
      personalityId: 'pers-uuid-1',
    });

    expect(result).toBeNull();
    expect(queryRaw).toHaveBeenCalledTimes(1);
    const [strings, ...values] = queryRaw.mock.calls[0] as [readonly string[], ...unknown[]];
    const { sql, params } = flattenTaggedSql(strings, values);

    expect(sql).toContain('AND ch.created_at <=');
    expect(sql).toContain('AND ch.created_at >=');
    expect(sql).toMatch(/AND ch\.personality_id = \$\d+::uuid/);
    expect(params).toContainEqual(expectedEarliest);
    expect(params).toContain('pers-uuid-1');
    expect(params).toContain(createdAt);
  });

  it('omits ch.personality_id filter when personalityId is undefined and short-circuits when ownerPersonaIds is empty', async () => {
    const queryRaw = vi.fn().mockResolvedValue([]);
    const prisma = { $queryRaw: queryRaw } as unknown as PrismaClient;

    await fetchTriggerForSampleTurnFromDb(prisma, {
      channelId: 'chan-1',
      createdAt: new Date('2026-07-16T10:00:00.000Z'),
      ownerPersonaIds: new Set(['owner-p1']),
    });

    const [strings, ...values] = queryRaw.mock.calls[0] as [readonly string[], ...unknown[]];
    const { sql } = flattenTaggedSql(strings, values);
    expect(sql).toContain('AND ch.created_at >=');
    expect(sql).not.toContain('ch.personality_id =');

    queryRaw.mockClear();
    const empty = await fetchTriggerForSampleTurnFromDb(prisma, {
      channelId: 'chan-1',
      createdAt: new Date('2026-07-16T10:00:00.000Z'),
      ownerPersonaIds: new Set(),
      personalityId: 'pers-uuid-1',
    });
    expect(empty).toBeNull();
    expect(queryRaw).not.toHaveBeenCalled();
  });
});

const TRACED_MODE = { usesPast: true, leavesTrace: true, knowsYou: true };

describe('hasNoTraceRow', () => {
  const unmarked = { message_metadata: null };
  const traced = { message_metadata: { turnMode: TRACED_MODE } };

  it.each([
    ['incognito: true', { incognito: true }],
    ['turnMode.leavesTrace: false', { turnMode: { ...TRACED_MODE, leavesTrace: false } }],
    ['a malformed turnMode', { turnMode: { leavesTrace: true } }],
  ])('returns true for %s between two kept rows', (_label, metadata) => {
    expect(hasNoTraceRow([unmarked, { message_metadata: metadata }, traced])).toBe(true);
  });

  it('returns false for unmarked rows and rows that do leave a trace', () => {
    expect(hasNoTraceRow([unmarked, traced, { message_metadata: { source: 'discord' } }])).toBe(
      false
    );
  });
});

describe('trace filter placement in the rebuild queries', () => {
  function captureSql(queryRaw: ReturnType<typeof vi.fn>): string {
    expect(queryRaw).toHaveBeenCalledTimes(1);
    const [strings, ...values] = queryRaw.mock.calls[0] as [readonly string[], ...unknown[]];
    return flattenTaggedSql(strings, values).sql;
  }

  async function makeQueryDeps() {
    const queryRaw = vi.fn().mockResolvedValue([]);
    const prisma = { $queryRaw: queryRaw } as unknown as PrismaClient;
    return { queryRaw, deps: await createPrismaRebuildQueryDeps(prisma, true) };
  }

  const fragment = leavesTraceSql('ch.message_metadata').sql;
  const fragmentToken = "->>'incognito'";

  it('filters no-trace turns out of the history candidate pool', async () => {
    const { queryRaw, deps } = await makeQueryDeps();

    await deps.fetchHistoryCandidates({
      ownerPersonaIds: new Set(['owner-p1']),
      days: 7,
      limit: 5,
    });

    expect(captureSql(queryRaw)).toContain(`AND ${fragment}`);
  });

  it('leaves the sample trigger and prior window queries unfiltered', async () => {
    // The token really is part of the fragment, so its absence means something.
    expect(fragment).toContain(fragmentToken);

    const trigger = await makeQueryDeps();
    await trigger.deps.fetchTriggerForSampleTurn({
      channelId: 'chan-1',
      createdAt: new Date('2026-07-16T10:00:00.000Z'),
      ownerPersonaIds: new Set(['owner-p1']),
    });
    expect(captureSql(trigger.queryRaw)).not.toContain(fragmentToken);

    const window = await makeQueryDeps();
    await window.deps.fetchPriorWindow({
      channelId: 'chan-1',
      beforeCreatedAt: new Date('2026-07-16T10:00:00.000Z'),
      beforeId: 'row-1',
      limit: 5,
    });
    expect(captureSql(window.queryRaw)).not.toContain(fragmentToken);
  });
});

describe('createPrismaRebuildQueryDeps dispose', () => {
  const prisma = { $queryRaw: vi.fn().mockResolvedValue([]) } as unknown as PrismaClient;

  beforeEach(() => {
    vi.clearAllMocks();
    embeddingSpies.initialize.mockResolvedValue(true);
    embeddingSpies.shutdown.mockResolvedValue(undefined);
  });

  it('shuts the embedding worker down on dispose when embeddings are on', async () => {
    const deps = await createPrismaRebuildQueryDeps(prisma, false);

    expect(embeddingSpies.construct).toHaveBeenCalledTimes(1);
    expect(embeddingSpies.shutdown).not.toHaveBeenCalled();

    await deps.dispose();

    expect(embeddingSpies.shutdown).toHaveBeenCalledTimes(1);
  });

  it('shuts the worker down and rejects with the existing message when initialize returns false', async () => {
    embeddingSpies.initialize.mockResolvedValue(false);

    await expect(createPrismaRebuildQueryDeps(prisma, false)).rejects.toThrow(
      'Local embedding model failed to initialize — pass --skip-embeddings to skip.'
    );
    expect(embeddingSpies.shutdown).toHaveBeenCalledTimes(1);
  });

  it('constructs no embedding service and resolves dispose when embeddings are skipped', async () => {
    const deps = await createPrismaRebuildQueryDeps(prisma, true);

    await expect(deps.dispose()).resolves.toBeUndefined();
    expect(embeddingSpies.construct).not.toHaveBeenCalled();
    expect(embeddingSpies.initialize).not.toHaveBeenCalled();
    expect(embeddingSpies.shutdown).not.toHaveBeenCalled();
  });
});

describe('createPrismaRebuildQueryDeps retrieveContextMemory', () => {
  const prisma = { $queryRaw: vi.fn().mockResolvedValue([]) } as unknown as PrismaClient;

  beforeEach(() => {
    vi.clearAllMocks();
    embeddingSpies.initialize.mockResolvedValue(true);
    embeddingSpies.shutdown.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('queries memories and facts with the given query and ids, and maps each fact to four fields', async () => {
    const memories = [
      {
        pageContent: 'Remembered the rooftop garden.',
        metadata: { personaId: 'persona-1' },
      },
    ] satisfies PgvectorMemoryDocument[];
    const facts = [
      {
        id: 'fact-1',
        statement: '{user} likes rooftop gardens.',
        personalityId: 'pers-1',
        personalityName: 'Lyra',
        entityTags: ['garden'],
        similarity: 0.91,
        isLocked: false,
        tier: 'observed',
      },
    ] satisfies SimilarFact[];
    const queryMemories = vi
      .spyOn(PgvectorMemoryAdapter.prototype, 'queryMemories')
      .mockResolvedValue(memories);
    const retrieveFacts = vi
      .spyOn(FactRetriever.prototype, 'retrieveFacts')
      .mockResolvedValue(facts);

    const deps = await createPrismaRebuildQueryDeps(prisma, false);
    const result = await deps.retrieveContextMemory?.({
      searchQuery: 'rooftop gardens',
      personaId: 'persona-1',
      personalityId: 'pers-1',
    });

    expect(queryMemories).toHaveBeenCalledWith('rooftop gardens', {
      personaId: 'persona-1',
      personalityId: 'pers-1',
      limit: 10,
    });
    expect(retrieveFacts).toHaveBeenCalledWith('rooftop gardens', 'pers-1', 'persona-1');
    expect(result).toEqual({
      memories,
      facts: [
        {
          id: 'fact-1',
          statement: '{user} likes rooftop gardens.',
          personalityId: 'pers-1',
          personalityName: 'Lyra',
        },
      ],
    });
  });
});
