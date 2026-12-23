/**
 * Unit tests for the shared server-side metadata merge.
 *
 * These assert the SQL shape rather than its effect — the effect is pinned
 * against a real database in `ConversationHistoryService.component.test.ts`
 * (§ message_metadata writers interleaving). What belongs here is the part a
 * component test cannot see: that the patch is passed as a bound parameter,
 * that `updated_at` is bumped explicitly, and that a DB error becomes a
 * result rather than a throw.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mergeMessageMetadata, markHistoryWindowIncognito } from './messageMetadataMerge.js';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { type RawCapableConversationHistoryClient } from './ConversationMessageMapper.js';

const ROW_ID = 'a3f1c2d4-0000-4000-8000-000000000001';

describe('mergeMessageMetadata', () => {
  let executeRaw: ReturnType<typeof vi.fn>;
  let prisma: RawCapableConversationHistoryClient;

  beforeEach(() => {
    executeRaw = vi.fn().mockResolvedValue(1);
    prisma = { $executeRaw: executeRaw } as unknown as RawCapableConversationHistoryClient;
  });

  it('merges rather than replaces, and bumps updated_at', async () => {
    const result = await mergeMessageMetadata(
      prisma,
      ROW_ID,
      { embedsXml: ['<e/>'] },
      { operation: 'test' }
    );

    expect(result).toBe('updated');
    const sql = (executeRaw.mock.calls[0][0] as string[]).join('');
    // A stored value that is not a JSON object (SQL NULL, jsonb null, a
    // scalar) is treated as empty before the `||`: `NULL || '{...}'` is NULL
    // and would silently write nothing, and `'null'::jsonb || '{...}'` does not
    // error either: it returns `[null, {...}]`, corrupting the column into an
    // array (probed on Postgres 15).
    // The behavioral proof is the component test; this pins the guard's shape.
    expect(sql).toContain("jsonb_typeof(message_metadata) = 'object'");
    expect(sql).toMatch(/THEN message_metadata ELSE '\{\}'::jsonb END\s+\|\|/);
    // Raw SQL bypasses Prisma's @updatedAt, and this table is sync-tracked.
    expect(sql).toContain('updated_at = NOW()');
  });

  it('passes the patch as a bound parameter, never as SQL text', async () => {
    // The patch carries user-derived content. A tagged template binds it, so
    // the interpolated values must arrive as arguments beside the strings.
    await mergeMessageMetadata(
      prisma,
      ROW_ID,
      { embedsXml: ["'; DROP TABLE conversation_history; --"] },
      { operation: 'test' }
    );

    const [strings, patch, id] = executeRaw.mock.calls[0] as [string[], string, string];
    expect(strings.join('')).not.toContain('DROP TABLE');
    expect(JSON.parse(patch)).toEqual({
      embedsXml: ["'; DROP TABLE conversation_history; --"],
    });
    expect(id).toBe(ROW_ID);
  });

  it('reports missing when no row matched', async () => {
    executeRaw.mockResolvedValue(0);

    expect(
      await mergeMessageMetadata(prisma, ROW_ID, { embedsXml: [] }, { operation: 'test' })
    ).toBe('missing');
  });

  it('reports failed instead of throwing when the database errors', async () => {
    executeRaw.mockRejectedValue(new Error('connection reset'));

    expect(
      await mergeMessageMetadata(prisma, ROW_ID, { embedsXml: [] }, { operation: 'test' })
    ).toBe('failed');
  });
});

const PERSONA_ID = 'a3f1c2d4-0000-4000-8000-000000000010';
const SIBLING_PERSONA_ID = 'a3f1c2d4-0000-4000-8000-000000000012';
const PERSONALITY_ID = 'a3f1c2d4-0000-4000-8000-000000000011';

describe('markHistoryWindowIncognito', () => {
  let queryRaw: ReturnType<typeof vi.fn>;
  let prisma: Pick<PrismaClient, '$queryRaw'>;

  beforeEach(() => {
    queryRaw = vi.fn().mockResolvedValue([]);
    prisma = { $queryRaw: queryRaw } as unknown as Pick<PrismaClient, '$queryRaw'>;
  });

  it('merges session-incognito server-side, skips already-incognito rows, and deduplicates personality IDs', async () => {
    queryRaw.mockResolvedValue([
      { personality_id: PERSONALITY_ID },
      { personality_id: PERSONALITY_ID },
    ]);
    const cutoff = new Date('2026-01-15T11:45:00.000Z');

    const result = await markHistoryWindowIncognito(prisma, {
      personaIds: [PERSONA_ID, SIBLING_PERSONA_ID],
      personalityId: PERSONALITY_ID,
      cutoff,
    });

    expect(result).toEqual({
      markedCount: 2,
      affectedPersonalityIds: [PERSONALITY_ID],
    });
    const [strings, patch, personaIds, boundCutoff, personalityFilter] = queryRaw.mock.calls[0] as [
      string[],
      string,
      string[],
      Date,
      { strings: string[]; values: unknown[] },
    ];
    const sql = strings.join('');
    expect(sql).toContain("jsonb_typeof(message_metadata) = 'object'");
    expect(sql).toMatch(/THEN message_metadata ELSE '\{\}'::jsonb END\s+\|\|/);
    expect(sql).toContain('updated_at = NOW()');
    expect(sql).toContain('deleted_at IS NULL');
    expect(sql).toContain("(message_metadata->>'incognito') IS DISTINCT FROM 'true'");
    expect(sql).toContain('RETURNING personality_id');
    expect(JSON.parse(patch)).toEqual({ incognito: true, incognitoKind: 'session' });
    expect(sql).toContain('persona_id = ANY(');
    expect(personaIds).toEqual([PERSONA_ID, SIBLING_PERSONA_ID]);
    expect(boundCutoff).toBe(cutoff);
    expect(personalityFilter.strings.join('')).toContain('personality_id =');
    expect(personalityFilter.values).toEqual([PERSONALITY_ID]);
  });

  it('selects the rows FOR UPDATE in id order and updates only those', async () => {
    await markHistoryWindowIncognito(prisma, {
      personaIds: [PERSONA_ID],
      cutoff: new Date('2026-01-15T11:45:00.000Z'),
    });

    const sql = (queryRaw.mock.calls[0][0] as string[]).join('');
    expect(sql).toMatch(/SELECT id FROM conversation_history[\s\S]*ORDER BY id\s+FOR UPDATE\s+\)/);
    expect(sql).toContain('WHERE conversation_history.id = locked.id');
  });

  it('omits the personality filter when personalityId is undefined', async () => {
    const cutoff = new Date('2026-01-15T11:45:00.000Z');

    const result = await markHistoryWindowIncognito(prisma, {
      personaIds: [PERSONA_ID],
      cutoff,
    });

    expect(result).toEqual({ markedCount: 0, affectedPersonalityIds: [] });
    const [, , , , personalityFilter] = queryRaw.mock.calls[0] as [
      string[],
      string,
      string,
      Date,
      { strings: string[]; values: unknown[] },
    ];
    expect(personalityFilter.strings.join('')).toBe('');
    expect(personalityFilter.values).toEqual([]);
  });

  it('propagates database errors so an enclosing transaction rolls back cleanly', async () => {
    queryRaw.mockRejectedValue(new Error('deadlock detected'));

    await expect(
      markHistoryWindowIncognito(prisma, {
        personaIds: [PERSONA_ID],
        cutoff: new Date('2026-01-15T11:45:00.000Z'),
      })
    ).rejects.toThrow('deadlock detected');
  });
});
