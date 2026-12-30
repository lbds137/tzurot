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
import {
  mergeMessageMetadata,
  markHistoryWindowIncognito,
  findRowsQuoting,
  removeStoredQuotes,
  findRowsWithAuthorMetadata,
  removeStoredQuotesByAuthor,
  clearForwardedOriginByAuthor,
  clearProxyRepostDeferrals,
  findDeferredRepostRows,
} from './messageMetadataMerge.js';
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

  it('omits updated_at when bumpUpdatedAt is false for non-semantic housekeeping writes', async () => {
    const result = await mergeMessageMetadata(
      prisma,
      ROW_ID,
      { embedsXml: ['<e/>'] },
      { operation: 'housekeeping', bumpUpdatedAt: false }
    );

    expect(result).toBe('updated');
    const [strings, patch, id] = executeRaw.mock.calls[0] as [string[], string, string];
    const sql = strings.join('');
    expect(sql).toContain("jsonb_typeof(message_metadata) = 'object'");
    expect(sql).toMatch(/THEN message_metadata ELSE '\{\}'::jsonb END\s+\|\|/);
    expect(sql).not.toContain('updated_at');
    expect(JSON.parse(patch)).toEqual({ embedsXml: ['<e/>'] });
    expect(id).toBe(ROW_ID);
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

describe('findRowsQuoting', () => {
  let queryRaw: ReturnType<typeof vi.fn>;
  let tx: Pick<PrismaClient, '$queryRaw'>;

  beforeEach(() => {
    queryRaw = vi.fn().mockResolvedValue([]);
    tx = { $queryRaw: queryRaw } as unknown as Pick<PrismaClient, '$queryRaw'>;
  });

  it('returns empty without querying when discordIds is empty', async () => {
    expect(await findRowsQuoting(tx, [], new Date('2026-01-15T11:45:00.000Z'))).toEqual([]);
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('bounds by created_at, guards non-array referencedMessages in CASE, and does not scope by channel, persona, personality, or deleted_at', async () => {
    queryRaw.mockResolvedValue([{ id: ROW_ID }]);
    const createdSince = new Date('2026-01-15T11:45:00.000Z');

    const ids = await findRowsQuoting(tx, ['111', '222'], createdSince);

    expect(ids).toEqual([ROW_ID]);
    const [strings, boundSince, boundDiscordIds] = queryRaw.mock.calls[0] as [
      string[],
      Date,
      string[],
    ];
    const sql = strings.join('');
    expect(sql).toContain('created_at >=');
    expect(sql).toMatch(
      /CASE[\s\S]*jsonb_typeof\(message_metadata -> 'referencedMessages'\) = 'array'[\s\S]*THEN[\s\S]*jsonb_array_elements/
    );
    expect(sql).toContain("(elem ->> 'discordMessageId') = ANY(");
    expect(sql).not.toContain('channel_id');
    expect(sql).not.toContain('persona_id');
    expect(sql).not.toContain('personality_id');
    expect(sql).not.toContain('deleted_at');
    expect(boundSince).toBe(createdSince);
    expect(boundDiscordIds).toEqual(['111', '222']);
  });

  it('propagates database errors', async () => {
    queryRaw.mockRejectedValue(new Error('query failed'));

    await expect(
      findRowsQuoting(tx, ['111'], new Date('2026-01-15T11:45:00.000Z'))
    ).rejects.toThrow('query failed');
  });
});

describe('removeStoredQuotes', () => {
  let executeRaw: ReturnType<typeof vi.fn>;
  let tx: Pick<PrismaClient, '$executeRaw'>;

  beforeEach(() => {
    executeRaw = vi.fn().mockResolvedValue(0);
    tx = { $executeRaw: executeRaw } as unknown as Pick<PrismaClient, '$executeRaw'>;
  });

  it('returns 0 without querying when rowIds or discordIds is empty', async () => {
    expect(await removeStoredQuotes(tx, [], ['111'])).toBe(0);
    expect(await removeStoredQuotes(tx, [ROW_ID], [])).toBe(0);
    expect(executeRaw).not.toHaveBeenCalled();
  });

  it('guards non-array values, keeps order and id-less entries, drops the key when empty, and bumps updated_at', async () => {
    executeRaw.mockResolvedValue(2);

    const changed = await removeStoredQuotes(tx, [ROW_ID], ['111', '222']);

    expect(changed).toBe(2);
    const [strings, boundRowIds, boundMatchIds, boundFilterIds] = executeRaw.mock.calls[0] as [
      string[],
      string[],
      string[],
      string[],
    ];
    const sql = strings.join('');
    expect(sql).toMatch(
      /CASE[\s\S]*jsonb_typeof\(message_metadata -> 'referencedMessages'\) = 'array'[\s\S]*THEN[\s\S]*jsonb_array_elements/
    );
    expect(sql).toContain('WITH ORDINALITY');
    expect(sql).toContain('ORDER BY e.ord');
    expect(sql).toContain("NOT COALESCE((e.elem ->> 'discordMessageId') = ANY(");
    expect(sql).toContain("ch.message_metadata - 'referencedMessages'");
    expect(sql).toContain("jsonb_set(ch.message_metadata, '{referencedMessages}', f.remaining)");
    expect(sql).toContain('updated_at = NOW()');
    expect(boundRowIds).toEqual([ROW_ID]);
    expect(boundMatchIds).toEqual(['111', '222']);
    expect(boundFilterIds).toEqual(['111', '222']);
  });

  it('propagates database errors', async () => {
    executeRaw.mockRejectedValue(new Error('update failed'));

    await expect(removeStoredQuotes(tx, [ROW_ID], ['111'])).rejects.toThrow('update failed');
  });
});

describe('findRowsWithAuthorMetadata', () => {
  let queryRaw: ReturnType<typeof vi.fn>;
  let tx: Pick<PrismaClient, '$queryRaw'>;

  beforeEach(() => {
    queryRaw = vi.fn().mockResolvedValue([]);
    tx = { $queryRaw: queryRaw } as unknown as Pick<PrismaClient, '$queryRaw'>;
  });

  it('returns empty arrays without querying when authorDiscordId is empty', async () => {
    expect(await findRowsWithAuthorMetadata(tx, '')).toEqual({ quotingIds: [], forwardedIds: [] });
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('guards both referencedMessages and forwardedFrom in one scan with no created_at lower bound', async () => {
    const ROW_2 = 'a3f1c2d4-0000-4000-8000-000000000002';
    const ROW_3 = 'a3f1c2d4-0000-4000-8000-000000000003';
    queryRaw.mockResolvedValue([
      { id: ROW_ID, hasQuote: true, hasForward: true },
      { id: ROW_2, hasQuote: false, hasForward: true },
      { id: ROW_3, hasQuote: true, hasForward: false },
    ]);

    const result = await findRowsWithAuthorMetadata(tx, '900000000000000071');

    expect(result).toEqual({ quotingIds: [ROW_ID, ROW_3], forwardedIds: [ROW_ID, ROW_2] });
    expect(queryRaw).toHaveBeenCalledTimes(1);
    const [strings, boundQuoteAuthor, boundForwardAuthor] = queryRaw.mock.calls[0] as [
      string[],
      string,
      string,
    ];
    const sql = strings.join('');
    expect(sql).toContain("jsonb_typeof(message_metadata) = 'object'");
    expect(sql).toMatch(
      /CASE[\s\S]*jsonb_typeof\(message_metadata -> 'referencedMessages'\) = 'array'[\s\S]*THEN[\s\S]*jsonb_array_elements/
    );
    expect(sql).toContain("(elem ->> 'authorDiscordId') =");
    expect(sql).toContain("jsonb_typeof(message_metadata -> 'forwardedFrom') = 'object'");
    expect(sql).toContain("(message_metadata -> 'forwardedFrom' ->> 'authorId') =");
    expect(sql).not.toContain('created_at');
    expect(sql).not.toContain('deleted_at');
    expect(boundQuoteAuthor).toBe('900000000000000071');
    expect(boundForwardAuthor).toBe('900000000000000071');
  });

  it('propagates database errors', async () => {
    queryRaw.mockRejectedValue(new Error('query failed'));

    await expect(findRowsWithAuthorMetadata(tx, '900000000000000071')).rejects.toThrow(
      'query failed'
    );
  });
});

describe('removeStoredQuotesByAuthor', () => {
  let executeRaw: ReturnType<typeof vi.fn>;
  let tx: Pick<PrismaClient, '$executeRaw'>;

  beforeEach(() => {
    executeRaw = vi.fn().mockResolvedValue(0);
    tx = { $executeRaw: executeRaw } as unknown as Pick<PrismaClient, '$executeRaw'>;
  });

  it('returns 0 without querying when rowIds or authorDiscordId is empty', async () => {
    expect(await removeStoredQuotesByAuthor(tx, [], '900000000000000071')).toBe(0);
    expect(await removeStoredQuotesByAuthor(tx, [ROW_ID], '')).toBe(0);
    expect(executeRaw).not.toHaveBeenCalled();
  });

  it('guards non-array values, preserves order and author-less entries via COALESCE, drops key when empty, and bumps updated_at', async () => {
    executeRaw.mockResolvedValue(2);

    const changed = await removeStoredQuotesByAuthor(tx, [ROW_ID], '900000000000000071');

    expect(changed).toBe(2);
    const [strings, boundRowIds, boundMatchAuthor, boundFilterAuthor] = executeRaw.mock
      .calls[0] as [string[], string[], string, string];
    const sql = strings.join('');
    expect(sql).toContain("jsonb_typeof(message_metadata) = 'object'");
    expect(sql).toMatch(
      /CASE[\s\S]*jsonb_typeof\(message_metadata -> 'referencedMessages'\) = 'array'[\s\S]*THEN[\s\S]*jsonb_array_elements/
    );
    expect(sql).toContain('WITH ORDINALITY');
    expect(sql).toContain('ORDER BY e.ord');
    expect(sql).toContain("NOT COALESCE((e.elem ->> 'authorDiscordId') =");
    expect(sql).toContain("ch.message_metadata - 'referencedMessages'");
    expect(sql).toContain("jsonb_set(ch.message_metadata, '{referencedMessages}', f.remaining)");
    expect(sql).toContain('updated_at = NOW()');
    expect(boundRowIds).toEqual([ROW_ID]);
    expect(boundMatchAuthor).toBe('900000000000000071');
    expect(boundFilterAuthor).toBe('900000000000000071');
  });

  it('propagates database errors', async () => {
    executeRaw.mockRejectedValue(new Error('update failed'));

    await expect(removeStoredQuotesByAuthor(tx, [ROW_ID], '900000000000000071')).rejects.toThrow(
      'update failed'
    );
  });
});

describe('clearForwardedOriginByAuthor', () => {
  let executeRaw: ReturnType<typeof vi.fn>;
  let tx: Pick<PrismaClient, '$executeRaw'>;

  beforeEach(() => {
    executeRaw = vi.fn().mockResolvedValue(0);
    tx = { $executeRaw: executeRaw } as unknown as Pick<PrismaClient, '$executeRaw'>;
  });

  it('returns 0 without querying when rowIds or authorDiscordId is empty', async () => {
    expect(await clearForwardedOriginByAuthor(tx, [], '900000000000000071')).toBe(0);
    expect(await clearForwardedOriginByAuthor(tx, [ROW_ID], '')).toBe(0);
    expect(executeRaw).not.toHaveBeenCalled();
  });

  it('drops forwardedFrom guarded by object checks and bumps updated_at', async () => {
    executeRaw.mockResolvedValue(1);

    const changed = await clearForwardedOriginByAuthor(tx, [ROW_ID], '900000000000000071');

    expect(changed).toBe(1);
    const [strings, boundRowIds, boundAuthorId] = executeRaw.mock.calls[0] as [
      string[],
      string[],
      string,
    ];
    const sql = strings.join('');
    expect(sql).toContain("message_metadata - 'forwardedFrom'");
    expect(sql).toContain("jsonb_typeof(message_metadata) = 'object'");
    expect(sql).toContain("jsonb_typeof(message_metadata -> 'forwardedFrom') = 'object'");
    expect(sql).toContain("(message_metadata -> 'forwardedFrom' ->> 'authorId') =");
    expect(sql).toContain('updated_at = NOW()');
    expect(boundRowIds).toEqual([ROW_ID]);
    expect(boundAuthorId).toBe('900000000000000071');
  });

  it('propagates database errors', async () => {
    executeRaw.mockRejectedValue(new Error('clear forward failed'));

    await expect(clearForwardedOriginByAuthor(tx, [ROW_ID], '900000000000000071')).rejects.toThrow(
      'clear forward failed'
    );
  });
});

describe('clearProxyRepostDeferrals', () => {
  let executeRaw: ReturnType<typeof vi.fn>;
  let tx: Pick<PrismaClient, '$executeRaw'>;

  beforeEach(() => {
    executeRaw = vi.fn().mockResolvedValue(0);
    tx = { $executeRaw: executeRaw } as unknown as Pick<PrismaClient, '$executeRaw'>;
  });

  it('returns 0 without querying when rowIds is empty', async () => {
    expect(await clearProxyRepostDeferrals(tx, [])).toBe(0);
    expect(executeRaw).not.toHaveBeenCalled();
  });

  it('removes proxyRepostDeferral guarded by object check and bumps updated_at', async () => {
    executeRaw.mockResolvedValue(2);

    const changed = await clearProxyRepostDeferrals(tx, [ROW_ID]);

    expect(changed).toBe(2);
    const [strings, boundRowIds] = executeRaw.mock.calls[0] as [string[], string[]];
    const sql = strings.join('');
    expect(sql).toContain("message_metadata - 'proxyRepostDeferral'");
    expect(sql).toContain("jsonb_typeof(message_metadata) = 'object'");
    expect(sql).toContain("message_metadata ? 'proxyRepostDeferral'");
    expect(sql).toContain('updated_at = NOW()');
    expect(boundRowIds).toEqual([ROW_ID]);
  });

  it('propagates database errors', async () => {
    executeRaw.mockRejectedValue(new Error('clear failed'));

    await expect(clearProxyRepostDeferrals(tx, [ROW_ID])).rejects.toThrow('clear failed');
  });
});

describe('findDeferredRepostRows', () => {
  let queryRaw: ReturnType<typeof vi.fn>;
  let prisma: Pick<PrismaClient, '$queryRaw'>;

  beforeEach(() => {
    queryRaw = vi.fn().mockResolvedValue([]);
    prisma = { $queryRaw: queryRaw } as unknown as Pick<PrismaClient, '$queryRaw'>;
  });

  it('returns empty without querying when limit is non-positive', async () => {
    expect(await findDeferredRepostRows(prisma, 0)).toEqual([]);
    expect(await findDeferredRepostRows(prisma, -1)).toEqual([]);
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('queries live user rows matching the partial index predicate ordered least-recently-checked then oldest deferredAt first and maps columns', async () => {
    const createdAt = new Date('2026-06-01T10:00:00.000Z');
    const createdAtIso = '2026-06-01T11:00:00.000Z';
    queryRaw.mockResolvedValue([
      {
        id: ROW_ID,
        channel_id: '123456789012345678',
        discord_message_id: ['999999999999999999'],
        message_metadata: {
          proxyRepostDeferral: {
            deferredAt: '2026-06-01T10:01:00.000Z',
            candidateCopyIds: [],
            copyMayFollow: true,
          },
        },
        created_at: createdAt,
      },
      {
        id: 'a3f1c2d4-0000-4000-8000-000000000002',
        channel_id: '123456789012345678',
        discord_message_id: ['999999999999999998'],
        message_metadata: { proxyRepostDeferral: { deferredAt: '2026-06-01T11:01:00.000Z' } },
        created_at: createdAtIso,
      },
    ]);

    const rows = await findDeferredRepostRows(prisma, 100);

    expect(rows).toEqual([
      {
        id: ROW_ID,
        channelId: '123456789012345678',
        discordMessageId: ['999999999999999999'],
        messageMetadata: {
          proxyRepostDeferral: {
            deferredAt: '2026-06-01T10:01:00.000Z',
            candidateCopyIds: [],
            copyMayFollow: true,
          },
        },
        createdAt,
      },
      {
        id: 'a3f1c2d4-0000-4000-8000-000000000002',
        channelId: '123456789012345678',
        discordMessageId: ['999999999999999998'],
        messageMetadata: { proxyRepostDeferral: { deferredAt: '2026-06-01T11:01:00.000Z' } },
        createdAt: new Date(createdAtIso),
      },
    ]);
    const [strings, boundLimit] = queryRaw.mock.calls[0] as [string[], number];
    const sql = strings.join('');
    expect(sql).toContain('deleted_at IS NULL');
    expect(sql).toContain("role = 'user'");
    expect(sql).toContain("jsonb_typeof(message_metadata) = 'object'");
    expect(sql).toContain("message_metadata ? 'proxyRepostDeferral'");
    expect(sql).toContain(
      "COALESCE(message_metadata->'proxyRepostDeferral'->>'lastCheckedAt', '') ASC"
    );
    expect(sql).toContain(
      "(message_metadata->'proxyRepostDeferral'->>'deferredAt') ASC NULLS LAST"
    );
    expect(sql).toContain('id ASC');
    expect(sql).not.toContain('CASE');
    expect(boundLimit).toBe(100);
  });
});
