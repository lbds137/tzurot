/**
 * Component test: POST /api/user/memory/purge persona scoping over real PGLite.
 *
 * The unit suite mocks Prisma, so the `personaId: { in: personaIds }` scope of
 * the purge `updateMany` is never run against real SQL. Here the real token
 * issue -> purge handshake runs (ActionTokenService over an in-process Redis
 * double) and the assertions read DB state: a token bound to one persona purges
 * only that persona, an unbound token purges every persona the caller owns, and
 * another user's persona is never touched.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import type { Redis } from 'ioredis';
import type { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import type { ProvisionedRequest } from '../../types.js';
import type { RouteDeps } from '../routeDeps.js';

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  };
});

import { handleIssuePurgeToken, handlePurge } from './memoryBatch.js';
import { executeBatchDelete } from './memoryBatchHelpers.js';
import { handleGetStats } from './memory.js';

const USER_A = '7c3e1a77-0000-4000-8000-00000000a001';
const P1 = '7c3e1a77-0000-4000-8000-00000000a002'; // A's default persona
const P2 = '7c3e1a77-0000-4000-8000-00000000a003'; // A's second persona
const USER_B = '7c3e1a77-0000-4000-8000-00000000a004';
const P3 = '7c3e1a77-0000-4000-8000-00000000a005'; // B's persona
const PERSONALITY = '7c3e1a77-0000-4000-8000-00000000a006';
const SYSTEM_PROMPT = '7c3e1a77-0000-4000-8000-00000000a007';
const MEM_P1 = '7c3e1a77-0000-4000-8000-00000000a101';
const MEM_P2 = '7c3e1a77-0000-4000-8000-00000000a102';
const MEM_P3 = '7c3e1a77-0000-4000-8000-00000000a103';
const MEM_P1_EXTRA = '7c3e1a77-0000-4000-8000-00000000a104';
const DISCORD_A = '900000000000000191';

/** In-process Redis double covering the three commands ActionTokenService uses. */
function createRedisDouble(): Redis {
  const store = new Map<string, string>();
  return {
    setex: async (key: string, _ttl: number, value: string) => {
      store.set(key, value);
      return 'OK';
    },
    get: async (key: string) => store.get(key) ?? null,
    getdel: async (key: string) => {
      const value = store.get(key) ?? null;
      store.delete(key);
      return value;
    },
  } as unknown as Redis;
}

describe('handlePurge persona scoping (component, PGLite)', () => {
  let pglite: PGlite;
  let prisma: PrismaClient;

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;

    await seedUserWithPersona(prisma, {
      userId: USER_A,
      personaId: P1,
      discordId: DISCORD_A,
      username: 'purgeusera',
      personaName: 'Purge Persona One',
    });
    await seedUserWithPersona(prisma, {
      userId: USER_B,
      personaId: P3,
      discordId: '900000000000000192',
      username: 'purgeuserb',
      personaName: 'Purge Persona Three',
    });
    await prisma.$executeRaw`
      INSERT INTO personas (id, name, preferred_name, description, content, owner_id, updated_at)
      VALUES (${P2}::uuid, 'Purge Persona Two', 'Two', 'Second persona', '', ${USER_A}::uuid, NOW())
    `;
    await prisma.$executeRaw`
      INSERT INTO system_prompts (id, name, content, updated_at)
      VALUES (${SYSTEM_PROMPT}::uuid, 'Purge Prompt', 'You are a test bot.', NOW())
    `;
    await prisma.$executeRaw`
      INSERT INTO personalities (id, name, display_name, slug, system_prompt_id, character_info, personality_traits, owner_id, updated_at)
      VALUES (${PERSONALITY}::uuid, 'Alpha', 'Alpha', 'alpha', ${SYSTEM_PROMPT}::uuid, 'Alpha info', 'Kind', ${USER_A}::uuid, NOW())
    `;
  }, 60_000);

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  });

  beforeEach(async () => {
    await prisma.$executeRaw`DELETE FROM memory_facts`;
    await prisma.$executeRaw`DELETE FROM memories`;
    for (const [id, personaId] of [
      [MEM_P1, P1],
      [MEM_P2, P2],
      [MEM_P3, P3],
    ]) {
      await prisma.$executeRaw`
        INSERT INTO memories
          (id, personality_id, persona_id, content, message_ids, senders, is_locked, visibility, created_at, updated_at)
        VALUES
          (${id}::uuid, ${PERSONALITY}::uuid, ${personaId}::uuid, 'a memory',
           '{}'::text[], '{}'::text[], false, 'normal', NOW(), NOW())
      `;
    }
  });

  function makeReq(body: Record<string, unknown>): ProvisionedRequest {
    return {
      userId: DISCORD_A,
      provisionedUserId: USER_A,
      body,
      query: {},
      params: {},
    } as unknown as ProvisionedRequest;
  }

  function makeRes(): { res: Response; json: ReturnType<typeof vi.fn> } {
    const json = vi.fn().mockReturnThis();
    const res = { status: vi.fn().mockReturnThis(), json } as unknown as Response;
    return { res, json };
  }

  /** Issue a purge token (optionally persona-bound) then run the real purge. */
  async function issueAndPurge(personaId?: string): Promise<void> {
    const deps = { prisma, redis: createRedisDouble() } as unknown as RouteDeps;
    const issue = makeRes();
    await handleIssuePurgeToken(deps)(
      makeReq({
        personalityId: PERSONALITY,
        confirmationPhrase: 'DELETE ALPHA MEMORIES',
        ...(personaId !== undefined ? { personaId } : {}),
      }) as unknown as Request,
      issue.res,
      vi.fn()
    );
    // sendCustomSuccess sends the payload as the body: { purgeToken, personalityId, personalityName }.
    const issued = issue.json.mock.calls[0]?.[0] as { purgeToken?: string } | undefined;
    const purgeToken = issued?.purgeToken;
    expect(purgeToken).toBeTypeOf('string');

    const purge = makeRes();
    await handlePurge(deps)(makeReq({ purgeToken }) as unknown as Request, purge.res, vi.fn());
    expect(purge.res.status).toHaveBeenCalledWith(200);
  }

  const visibility = async (id: string): Promise<string | undefined> =>
    (await prisma.memory.findUnique({ where: { id }, select: { visibility: true } }))?.visibility;

  it("purges only the bound persona's memories when the token binds one persona", async () => {
    await issueAndPurge(P2);

    expect(await visibility(MEM_P2)).toBe('deleted');
    expect(await visibility(MEM_P1)).toBe('normal');
    expect(await visibility(MEM_P3)).toBe('normal');
  });

  it('stats lists per-persona counts that sum to the total, with locked rows split across personas', async () => {
    await prisma.$executeRaw`UPDATE memories SET is_locked = true WHERE id IN (${MEM_P1}::uuid, ${MEM_P2}::uuid)`;
    await prisma.$executeRaw`
      INSERT INTO memories
        (id, personality_id, persona_id, content, message_ids, senders, is_locked, visibility, created_at, updated_at)
      VALUES
        (${MEM_P1_EXTRA}::uuid, ${PERSONALITY}::uuid, ${P1}::uuid, 'another memory',
         '{}'::text[], '{}'::text[], false, 'normal', NOW(), NOW())
    `;

    const { res, json } = makeRes();
    await handleGetStats({ prisma } as unknown as RouteDeps)(
      { ...makeReq({}), query: { personalityId: PERSONALITY } } as unknown as Request,
      res,
      vi.fn()
    );

    const body = json.mock.calls[0]?.[0] as {
      totalCount: number;
      lockedCount: number;
      personas: { personaId: string; name: string; totalCount: number; lockedCount: number }[];
    };
    expect(body.personas).toEqual([
      { personaId: P1, name: 'Purge Persona One', totalCount: 2, lockedCount: 1 },
      { personaId: P2, name: 'Purge Persona Two', totalCount: 1, lockedCount: 1 },
    ]);
    expect(body.personas.reduce((sum, p) => sum + p.totalCount, 0)).toBe(body.totalCount);
    expect(body.personas.reduce((sum, p) => sum + p.lockedCount, 0)).toBe(body.lockedCount);
  });

  it("purges every owned persona when unbound, and never another user's persona", async () => {
    await issueAndPurge();

    expect(await visibility(MEM_P1)).toBe('deleted');
    expect(await visibility(MEM_P2)).toBe('deleted');
    expect(await visibility(MEM_P3)).toBe('normal');
  });

  describe('memories still waiting for a retry, with nothing stored', () => {
    const HOUR_MS = 60 * 60_000;

    beforeEach(async () => {
      await prisma.$executeRaw`DELETE FROM memories`;
      await prisma.pendingMemory.deleteMany();
    });

    async function seedPending(text: string, personaId: string, ageMs = 0): Promise<void> {
      await prisma.pendingMemory.create({
        data: {
          id: randomUUID(),
          text,
          personaId,
          personalityId: PERSONALITY,
          metadata: {},
          createdAt: new Date(Date.now() - ageMs),
        },
      });
    }

    const remaining = async (): Promise<string[]> =>
      (await prisma.pendingMemory.findMany({ select: { text: true }, take: 100 }))
        .map(row => row.text)
        .sort();

    const batchDelete = async (timeframe: string | undefined): Promise<void> => {
      await executeBatchDelete({
        prisma,
        res: makeRes().res,
        discordUserId: DISCORD_A,
        personalityId: PERSONALITY,
        personalityName: 'Alpha',
        personaIds: [P1, P2],
        timeframe,
      });
    };

    it('purge deletes them', async () => {
      await seedPending('mine', P1);
      await seedPending('theirs', P3);

      await issueAndPurge();

      expect(await remaining()).toEqual(['theirs']);
    });

    it('batch delete deletes them', async () => {
      await seedPending('mine', P1);
      await seedPending('theirs', P3);

      await batchDelete(undefined);

      expect(await remaining()).toEqual(['theirs']);
    });

    it('batch delete with a timeframe keeps the ones older than the window', async () => {
      await seedPending('recent', P1);
      await seedPending('old', P1, 2 * HOUR_MS);

      await batchDelete('1h');

      expect(await remaining()).toEqual(['old']);
    });
  });
});
