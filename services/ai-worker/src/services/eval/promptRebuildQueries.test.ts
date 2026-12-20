import { describe, it, expect, vi } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';

import {
  SAMPLE_TRIGGER_LOOKBACK_SECONDS,
  fetchTriggerForSampleTurnFromDb,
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
