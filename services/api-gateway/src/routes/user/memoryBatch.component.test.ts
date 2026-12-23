/**
 * Component test: batch delete (preview then execute) and purge over real
 * PGLite. The unit suite mocks Prisma and the token service; here the real
 * SQL runs, with the Redis-backed ActionTokenService replaced by an in-memory
 * store so the preview token round-trips through the real handlers.
 *
 * Fixture (personality Alpha, persona owned by the test user):
 *   G1: three chunks, the middle one locked                 -> all kept
 *   G2: three unlocked chunks                               -> all deleted
 *   G3: two unlocked chunks in the window and a locked chunk
 *       outside it                                          -> the two kept
 * plus a Beta memory and another user's memory, both untouched.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { Response } from 'express';
import type { Redis } from 'ioredis';
import type { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import type { ProvisionedRequest } from '../../types.js';
import type { RouteDeps } from '../routeDeps.js';
import { stubRouteResolvers } from '../../test/shared-route-test-utils.js';

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  };
});

// In-memory stand-in for the Redis-backed token service. Tokens are opaque
// strings; each maps to the payload it was issued with.
const { fakeTokenStore } = vi.hoisted(() => {
  const store = new Map<string, unknown>();
  let seq = 0;
  const next = (prefix: string, payload: unknown): string => {
    seq += 1;
    // The schema wants `<prefix>_` and 16 to 64 token characters.
    const token = `${prefix}_${String(seq).padStart(16, '0')}`;
    store.set(token, payload);
    return token;
  };
  const take = (token: string): unknown => {
    const payload = store.get(token) ?? null;
    store.delete(token);
    return payload;
  };
  const peek = (token: string): unknown => store.get(token) ?? null;
  return {
    fakeTokenStore: {
      issuePreviewToken: async (_userId: string, filter: unknown) => next('preview', filter),
      peekPreviewToken: async (_userId: string, token: string) => peek(token),
      consumePreviewToken: async (_userId: string, token: string) => take(token),
      issuePurgeToken: async (_userId: string, personalityId: string, personaId?: string) =>
        next('purge', { personalityId, personaId }),
      peekPurgeToken: async (_userId: string, token: string) => peek(token),
      consumePurgeToken: async (_userId: string, token: string) => take(token),
    },
  };
});

vi.mock('../../services/ActionTokenService.js', () => ({
  ActionTokenService: vi.fn().mockImplementation(function () {
    return fakeTokenStore;
  }),
}));

import {
  handleBatchDelete,
  handleBatchDeletePreview,
  handleIssuePurgeToken,
  handlePurge,
} from './memoryBatch.js';

const USER = '6b2d0f66-0000-4000-8000-00000000c001';
const PERSONA = '6b2d0f66-0000-4000-8000-00000000c002';
const OTHER_USER = '6b2d0f66-0000-4000-8000-00000000c003';
const OTHER_PERSONA = '6b2d0f66-0000-4000-8000-00000000c004';
const PERSONALITY_A = '6b2d0f66-0000-4000-8000-00000000c005';
const PERSONALITY_B = '6b2d0f66-0000-4000-8000-00000000c006';
const SYSTEM_PROMPT = '6b2d0f66-0000-4000-8000-00000000c007';
const DISCORD_USER = '900000000000000101';
const DISCORD_OTHER_USER = '900000000000000102';

const G1 = '6b2d0f66-0000-4000-8000-00000000c101';
const G2 = '6b2d0f66-0000-4000-8000-00000000c102';
const G3 = '6b2d0f66-0000-4000-8000-00000000c103';
const G1_CHUNKS = ['c201', 'c202', 'c203'].map(s => `6b2d0f66-0000-4000-8000-00000000${s}`);
const G2_CHUNKS = ['c211', 'c212', 'c213'].map(s => `6b2d0f66-0000-4000-8000-00000000${s}`);
const G3_WINDOW_CHUNKS = ['c221', 'c222'].map(s => `6b2d0f66-0000-4000-8000-00000000${s}`);
const G3_OLD_LOCKED = '6b2d0f66-0000-4000-8000-00000000c223';
const BETA_MEMORY = '6b2d0f66-0000-4000-8000-00000000c231';
const OTHER_USER_MEMORY = '6b2d0f66-0000-4000-8000-00000000c232';

describe('memoryBatch (component, PGLite)', () => {
  let pglite: PGlite;
  let prisma: PrismaClient;
  let deps: RouteDeps;

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;
    deps = { ...stubRouteResolvers(), prisma, redis: {} as Redis };

    await seedUserWithPersona(prisma, {
      userId: USER,
      personaId: PERSONA,
      discordId: DISCORD_USER,
      username: 'batchuser',
      personaName: 'Batch Persona',
    });
    await seedUserWithPersona(prisma, {
      userId: OTHER_USER,
      personaId: OTHER_PERSONA,
      discordId: DISCORD_OTHER_USER,
      username: 'otherbatchuser',
      personaName: 'Other Persona',
    });
    await prisma.$executeRaw`
      INSERT INTO system_prompts (id, name, content, updated_at)
      VALUES (${SYSTEM_PROMPT}::uuid, 'Batch Prompt', 'You are a test bot.', NOW())
    `;
    await prisma.$executeRaw`
      INSERT INTO personalities (id, name, display_name, slug, system_prompt_id, character_info, personality_traits, owner_id, updated_at)
      VALUES
        (${PERSONALITY_A}::uuid, 'Alpha', 'Alpha', 'alpha-batch', ${SYSTEM_PROMPT}::uuid, 'Alpha info', 'Kind', ${USER}::uuid, NOW()),
        (${PERSONALITY_B}::uuid, 'Beta', 'Beta', 'beta-batch', ${SYSTEM_PROMPT}::uuid, 'Beta info', 'Calm', ${USER}::uuid, NOW())
    `;
  }, 60_000);

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  });

  async function seedMemory(opts: {
    id: string;
    personalityId: string;
    personaId: string;
    createdAt: Date;
    chunkGroupId?: string;
    isLocked?: boolean;
  }): Promise<void> {
    await prisma.$executeRaw`
      INSERT INTO memories
        (id, personality_id, persona_id, content, message_ids, senders, is_locked, visibility, chunk_group_id, created_at, updated_at)
      VALUES
        (${opts.id}::uuid, ${opts.personalityId}::uuid, ${opts.personaId}::uuid, 'memory text',
         '{}'::text[], '{}'::text[], ${opts.isLocked ?? false}, 'normal',
         ${opts.chunkGroupId ?? null}::uuid, ${opts.createdAt}, ${opts.createdAt})
    `;
  }

  /** The fixture above. Every memory is written fresh per test. */
  async function seedFixture(): Promise<void> {
    const fiveMinAgo = new Date(Date.now() - 5 * 60_000);
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
    for (const id of G1_CHUNKS) {
      await seedMemory({
        id,
        personalityId: PERSONALITY_A,
        personaId: PERSONA,
        createdAt: fiveMinAgo,
        chunkGroupId: G1,
        isLocked: id === G1_CHUNKS[1],
      });
    }
    for (const id of G2_CHUNKS) {
      await seedMemory({
        id,
        personalityId: PERSONALITY_A,
        personaId: PERSONA,
        createdAt: fiveMinAgo,
        chunkGroupId: G2,
      });
    }
    for (const id of G3_WINDOW_CHUNKS) {
      await seedMemory({
        id,
        personalityId: PERSONALITY_A,
        personaId: PERSONA,
        createdAt: fiveMinAgo,
        chunkGroupId: G3,
      });
    }
    await seedMemory({
      id: G3_OLD_LOCKED,
      personalityId: PERSONALITY_A,
      personaId: PERSONA,
      createdAt: twoHoursAgo,
      chunkGroupId: G3,
      isLocked: true,
    });
    await seedMemory({
      id: BETA_MEMORY,
      personalityId: PERSONALITY_B,
      personaId: PERSONA,
      createdAt: fiveMinAgo,
    });
    await seedMemory({
      id: OTHER_USER_MEMORY,
      personalityId: PERSONALITY_A,
      personaId: OTHER_PERSONA,
      createdAt: fiveMinAgo,
    });
  }

  beforeEach(async () => {
    await prisma.$executeRaw`DELETE FROM memory_facts`;
    await prisma.$executeRaw`DELETE FROM pending_memories`;
    await prisma.$executeRaw`DELETE FROM memories`;
    await seedFixture();
  });

  function reqRes(discordId: string, body: Record<string, unknown>) {
    const req = {
      userId: discordId,
      provisionedUserId: USER,
      body,
      query: {},
      params: {},
    } as unknown as ProvisionedRequest;
    const json = vi.fn().mockReturnThis();
    const res = { status: vi.fn().mockReturnThis(), json } as unknown as Response;
    return { req, res, json };
  }

  async function visibilityOf(ids: string[]): Promise<Record<string, string>> {
    const rows = await prisma.memory.findMany({
      where: { id: { in: ids } },
      select: { id: true, visibility: true },
    });
    return Object.fromEntries(rows.map(row => [row.id, row.visibility]));
  }

  function lastJson(json: ReturnType<typeof vi.fn>): Record<string, unknown> {
    return json.mock.calls[json.mock.calls.length - 1][0] as Record<string, unknown>;
  }

  it('batch delete with a timeframe keeps every chunk of a pinned group, and preview counts match execute', async () => {
    const preview = reqRes(DISCORD_USER, { personalityId: PERSONALITY_A, timeframe: '15m' });
    await handleBatchDeletePreview(deps)(preview.req, preview.res, vi.fn());
    const previewBody = lastJson(preview.json);
    const previewCounts = {
      wouldDelete: previewBody.wouldDelete,
      lockedWouldSkip: previewBody.lockedWouldSkip,
    };

    const exec = reqRes(DISCORD_USER, { previewToken: previewBody.previewToken });
    await handleBatchDelete(deps)(exec.req, exec.res, vi.fn());
    const execBody = lastJson(exec.json);

    // G2 is the only unlocked group in the window. G1 and G3 are pinned, and
    // G3's locked chunk sits outside the window, yet it still pins G3.
    expect(previewCounts).toEqual({ wouldDelete: 3, lockedWouldSkip: 5 });
    expect(execBody).toMatchObject({ deletedCount: 3, skippedLocked: 5 });
    expect(execBody.deletedCount).toBe(previewCounts.wouldDelete);
    expect(execBody.skippedLocked).toBe(previewCounts.lockedWouldSkip);

    expect(Object.values(await visibilityOf(G2_CHUNKS))).toEqual(['deleted', 'deleted', 'deleted']);
    expect(Object.values(await visibilityOf(G1_CHUNKS))).toEqual(['normal', 'normal', 'normal']);
    expect(Object.values(await visibilityOf([...G3_WINDOW_CHUNKS, G3_OLD_LOCKED]))).toEqual([
      'normal',
      'normal',
      'normal',
    ]);
  });

  it('purge without a timeframe keeps every chunk of a pinned group', async () => {
    const issue = reqRes(DISCORD_USER, {
      personalityId: PERSONALITY_A,
      confirmationPhrase: 'DELETE ALPHA MEMORIES',
    });
    await handleIssuePurgeToken(deps)(issue.req, issue.res, vi.fn());
    const { purgeToken } = lastJson(issue.json) as { purgeToken: string };

    const purge = reqRes(DISCORD_USER, { purgeToken });
    await handlePurge(deps)(purge.req, purge.res, vi.fn());

    // Scope is all of Alpha's live memories: 9. G2 is the only unpinned group.
    // G1 and G3 (pinned by the old locked chunk) are kept whole: 6.
    expect(lastJson(purge.json)).toMatchObject({ deletedCount: 3, lockedPreserved: 6 });
    expect(Object.values(await visibilityOf(G2_CHUNKS))).toEqual(['deleted', 'deleted', 'deleted']);
    expect(Object.values(await visibilityOf([...G1_CHUNKS, ...G3_WINDOW_CHUNKS]))).toEqual([
      'normal',
      'normal',
      'normal',
      'normal',
      'normal',
    ]);
  });

  it('leaves another character and another user untouched', async () => {
    const issue = reqRes(DISCORD_USER, {
      personalityId: PERSONALITY_A,
      confirmationPhrase: 'DELETE ALPHA MEMORIES',
    });
    await handleIssuePurgeToken(deps)(issue.req, issue.res, vi.fn());
    const { purgeToken } = lastJson(issue.json) as { purgeToken: string };

    const purge = reqRes(DISCORD_USER, { purgeToken });
    await handlePurge(deps)(purge.req, purge.res, vi.fn());

    expect(await visibilityOf([BETA_MEMORY, OTHER_USER_MEMORY])).toEqual({
      [BETA_MEMORY]: 'normal',
      [OTHER_USER_MEMORY]: 'normal',
    });
  });
});
