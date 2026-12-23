/**
 * Component test: POST /api/user/memory/incognito/forget over real PGLite.
 *
 * The unit suite mocks Prisma, `markHistoryWindowIncognito`, and
 * `propagateDeletionToFacts`, so the real transaction (soft-deleting memories
 * via `updateManyAndReturn`, marking window `conversation_history` rows as
 * session-incognito via JSONB merge, dropping affected
 * `persona_personality_digests`, excluding forgotten turns from real digest
 * selection SQL, and retiring facts whose `source_memory_ids` overlap the
 * deleted memories) is verified against real Postgres SQL semantics here.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import type { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import { loadDigestPairForDryRun } from '@tzurot/common-types/services/recentDaysDigestSelection';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import type { ProvisionedRequest } from '../../types.js';

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  };
});

import { handleIncognitoForget } from './memoryIncognito.js';

const USER = '6b2d0f66-0000-4000-8000-00000000f001';
const PERSONA = '6b2d0f66-0000-4000-8000-00000000f002';
const SIBLING_PERSONA = '6b2d0f66-0000-4000-8000-00000000f006';
const OTHER_USER = '6b2d0f66-0000-4000-8000-00000000f007';
const OTHER_PERSONA = '6b2d0f66-0000-4000-8000-00000000f008';
const MEM_SIBLING_A = '6b2d0f66-0000-4000-8000-00000000f105';
const MEM_OTHER_A = '6b2d0f66-0000-4000-8000-00000000f106';
const HIST_SIBLING_A = '6b2d0f66-0000-4000-8000-00000000f406';
const HIST_OTHER_A = '6b2d0f66-0000-4000-8000-00000000f407';
const PERSONALITY_A = '6b2d0f66-0000-4000-8000-00000000f003';
const PERSONALITY_B = '6b2d0f66-0000-4000-8000-00000000f004';
const SYSTEM_PROMPT = '6b2d0f66-0000-4000-8000-00000000f005';

const MEM_RECENT_A = '6b2d0f66-0000-4000-8000-00000000f101';
const MEM_LOCKED_A = '6b2d0f66-0000-4000-8000-00000000f102';
const MEM_OLD_A = '6b2d0f66-0000-4000-8000-00000000f103';
const MEM_RECENT_B = '6b2d0f66-0000-4000-8000-00000000f104';

const FACT_FROM_RECENT = '6b2d0f66-0000-4000-8000-00000000f201';
const FACT_LOCKED = '6b2d0f66-0000-4000-8000-00000000f202';
const FACT_CORRECTED = '6b2d0f66-0000-4000-8000-00000000f203';
const FACT_FROM_OLD = '6b2d0f66-0000-4000-8000-00000000f204';

const DIGEST_A = '6b2d0f66-0000-4000-8000-00000000f301';
const DIGEST_B = '6b2d0f66-0000-4000-8000-00000000f302';

const HIST_RECENT_USER_A = '6b2d0f66-0000-4000-8000-00000000f401';
const HIST_RECENT_ASST_A = '6b2d0f66-0000-4000-8000-00000000f402';
const HIST_RECENT_SUMMON_A = '6b2d0f66-0000-4000-8000-00000000f403';
const HIST_OLD_A = '6b2d0f66-0000-4000-8000-00000000f404';
const HIST_RECENT_B = '6b2d0f66-0000-4000-8000-00000000f405';

describe('handleIncognitoForget (component, PGLite)', () => {
  let pglite: PGlite;
  let prisma: PrismaClient;

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;

    await seedUserWithPersona(prisma, {
      userId: USER,
      personaId: PERSONA,
      discordId: '900000000000000091',
      username: 'forgetuser',
      personaName: 'Forget Persona',
      personaPreferredName: 'Forgetter',
      personaContent: 'The forget test persona',
    });

    await prisma.$executeRaw`
      INSERT INTO system_prompts (id, name, content, updated_at)
      VALUES (${SYSTEM_PROMPT}::uuid, 'Forget Prompt', 'You are a test bot.', NOW())
    `;
    await prisma.$executeRaw`
      INSERT INTO personalities (id, name, display_name, slug, system_prompt_id, character_info, personality_traits, owner_id, updated_at)
      VALUES
        (${PERSONALITY_A}::uuid, 'Alpha', 'Alpha', 'alpha', ${SYSTEM_PROMPT}::uuid, 'Alpha info', 'Kind', ${USER}::uuid, NOW()),
        (${PERSONALITY_B}::uuid, 'Beta', 'Beta', 'beta', ${SYSTEM_PROMPT}::uuid, 'Beta info', 'Calm', ${USER}::uuid, NOW())
    `;

    // A second persona owned by the same user, and a persona owned by another user.
    await prisma.$executeRaw`
      INSERT INTO personas (id, name, preferred_name, description, content, owner_id, updated_at)
      VALUES (${SIBLING_PERSONA}::uuid, 'Sibling Persona', 'Sibling', 'Second persona', '', ${USER}::uuid, NOW())
    `;
    await seedUserWithPersona(prisma, {
      userId: OTHER_USER,
      personaId: OTHER_PERSONA,
      discordId: '900000000000000092',
      username: 'otherforgetuser',
      personaName: 'Other Persona',
    });
  }, 60_000);

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  });

  beforeEach(async () => {
    await prisma.$executeRaw`DELETE FROM memory_facts`;
    await prisma.$executeRaw`DELETE FROM persona_personality_digests`;
    await prisma.$executeRaw`DELETE FROM conversation_history`;
    await prisma.$executeRaw`DELETE FROM memories`;
  });

  function reqRes(body: Record<string, unknown>) {
    const req = {
      userId: '900000000000000091',
      provisionedUserId: USER,
      body,
      query: {},
      params: {},
    } as unknown as ProvisionedRequest;
    const json = vi.fn().mockReturnThis();
    const res = { status: vi.fn().mockReturnThis(), json } as unknown as Response;
    return { req, res, json };
  }

  async function seedMemory(opts: {
    id: string;
    personalityId: string;
    createdAt: Date;
    isLocked?: boolean;
    visibility?: string;
  }): Promise<void> {
    await prisma.$executeRaw`
      INSERT INTO memories
        (id, personality_id, persona_id, content, message_ids, senders, is_locked, visibility, created_at, updated_at)
      VALUES
        (${opts.id}::uuid, ${opts.personalityId}::uuid, ${PERSONA}::uuid, 'recent turn',
         '{}'::text[], '{}'::text[], ${opts.isLocked ?? false}, ${opts.visibility ?? 'normal'},
         ${opts.createdAt}, ${opts.createdAt})
    `;
  }

  async function seedFact(opts: {
    id: string;
    personalityId: string;
    sourceMemoryIds: string[];
    isLocked?: boolean;
    tier?: string;
  }): Promise<void> {
    await prisma.$executeRaw`
      INSERT INTO memory_facts
        (id, personality_id, persona_id, statement, salience, valid_from,
         superseded_at, forgotten, visibility, is_locked, tier, source_memory_ids,
         created_at, updated_at)
      VALUES
        (${opts.id}::uuid, ${opts.personalityId}::uuid, ${PERSONA}::uuid, 'derived statement', 0.6,
         NOW(), NULL, false, 'normal', ${opts.isLocked ?? false}, ${opts.tier ?? 'observed'},
         ${opts.sourceMemoryIds}::text[], NOW(), NOW())
    `;
  }

  async function seedDigest(id: string, personalityId: string): Promise<void> {
    await prisma.$executeRaw`
      INSERT INTO persona_personality_digests
        (id, persona_id, personality_id, digest_text, digest_status, source_row_ids, created_at, updated_at)
      VALUES
        (${id}::uuid, ${PERSONA}::uuid, ${personalityId}::uuid, 'Recent summary text.', 'done', '{}'::text[], NOW(), NOW())
    `;
  }

  async function seedHistoryRow(opts: {
    id: string;
    personalityId: string;
    role: 'user' | 'assistant';
    createdAt: Date;
    messageMetadata?: Record<string, unknown> | null;
  }): Promise<void> {
    const metaJson =
      opts.messageMetadata === undefined || opts.messageMetadata === null
        ? null
        : JSON.stringify(opts.messageMetadata);
    await prisma.$executeRaw`
      INSERT INTO conversation_history
        (id, channel_id, personality_id, persona_id, role, content, message_metadata, created_at, updated_at)
      VALUES
        (${opts.id}::uuid, '100', ${opts.personalityId}::uuid, ${PERSONA}::uuid,
         ${opts.role}, 'turn text', ${metaJson}::jsonb, ${opts.createdAt}, ${opts.createdAt})
    `;
  }

  it('soft-deletes recent unlocked memories, marks window history incognito, clears the affected digest, and retires derived facts', async () => {
    const now = Date.now();
    const fiveMinAgo = new Date(now - 5 * 60_000);
    const twoHoursAgo = new Date(now - 2 * 60 * 60_000);

    await seedMemory({ id: MEM_RECENT_A, personalityId: PERSONALITY_A, createdAt: fiveMinAgo });
    await seedMemory({
      id: MEM_LOCKED_A,
      personalityId: PERSONALITY_A,
      createdAt: fiveMinAgo,
      isLocked: true,
    });
    await seedMemory({ id: MEM_OLD_A, personalityId: PERSONALITY_A, createdAt: twoHoursAgo });
    await seedMemory({ id: MEM_RECENT_B, personalityId: PERSONALITY_B, createdAt: fiveMinAgo });

    await seedHistoryRow({
      id: HIST_RECENT_USER_A,
      personalityId: PERSONALITY_A,
      role: 'user',
      createdAt: fiveMinAgo,
      messageMetadata: { embedsXml: ['<keep/>'] },
    });
    await seedHistoryRow({
      id: HIST_RECENT_ASST_A,
      personalityId: PERSONALITY_A,
      role: 'assistant',
      createdAt: fiveMinAgo,
      messageMetadata: null,
    });
    await seedHistoryRow({
      id: HIST_RECENT_SUMMON_A,
      personalityId: PERSONALITY_A,
      role: 'assistant',
      createdAt: fiveMinAgo,
      messageMetadata: { incognito: true, incognitoKind: 'summon' },
    });
    await seedHistoryRow({
      id: HIST_OLD_A,
      personalityId: PERSONALITY_A,
      role: 'user',
      createdAt: twoHoursAgo,
      messageMetadata: {},
    });
    await seedHistoryRow({
      id: HIST_RECENT_B,
      personalityId: PERSONALITY_B,
      role: 'user',
      createdAt: fiveMinAgo,
      messageMetadata: {},
    });

    await seedFact({
      id: FACT_FROM_RECENT,
      personalityId: PERSONALITY_A,
      sourceMemoryIds: [MEM_RECENT_A],
    });
    await seedFact({
      id: FACT_LOCKED,
      personalityId: PERSONALITY_A,
      sourceMemoryIds: [MEM_RECENT_A],
      isLocked: true,
    });
    await seedFact({
      id: FACT_CORRECTED,
      personalityId: PERSONALITY_A,
      sourceMemoryIds: [MEM_RECENT_A],
      tier: 'corrected',
    });
    await seedFact({
      id: FACT_FROM_OLD,
      personalityId: PERSONALITY_A,
      sourceMemoryIds: [MEM_OLD_A],
    });

    await seedDigest(DIGEST_A, PERSONALITY_A);
    await seedDigest(DIGEST_B, PERSONALITY_B);

    const handler = handleIncognitoForget({ prisma });
    const { req, res, json } = reqRes({ personalityId: PERSONALITY_A, timeframe: '15m' });

    await handler(req as unknown as Request, res, vi.fn());

    expect(res.status).toHaveBeenCalledWith(200);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        deletedCount: 1,
        personalities: ['Alpha'],
      })
    );

    // Memory visibility: only the recent unlocked Alpha memory is soft-deleted.
    const memories = await prisma.memory.findMany({
      where: { personaId: PERSONA },
      select: { id: true, visibility: true },
      take: 10,
    });
    const byId = new Map(memories.map(m => [m.id, m.visibility]));
    expect(byId.get(MEM_RECENT_A)).toBe('deleted');
    expect(byId.get(MEM_LOCKED_A)).toBe('normal');
    expect(byId.get(MEM_OLD_A)).toBe('normal');
    expect(byId.get(MEM_RECENT_B)).toBe('normal');

    // Conversation history: recent Alpha non-incognito rows marked session-incognito
    // (preserving sibling metadata keys); summon, old, and Beta rows untouched.
    const historyRows = await prisma.conversationHistory.findMany({
      where: { personaId: PERSONA },
      select: { id: true, messageMetadata: true },
      take: 10,
    });
    const metaById = new Map(historyRows.map(h => [h.id, h.messageMetadata]));
    expect(metaById.get(HIST_RECENT_USER_A)).toEqual({
      embedsXml: ['<keep/>'],
      incognito: true,
      incognitoKind: 'session',
    });
    expect(metaById.get(HIST_RECENT_ASST_A)).toEqual({
      incognito: true,
      incognitoKind: 'session',
    });
    expect(metaById.get(HIST_RECENT_SUMMON_A)).toEqual({
      incognito: true,
      incognitoKind: 'summon',
    });
    expect(metaById.get(HIST_OLD_A)).toEqual({});
    expect(metaById.get(HIST_RECENT_B)).toEqual({});

    // Real digest selection SQL excludes the forgotten recent turns: only the
    // 2h-old Alpha turn remains eligible if the digest regenerates.
    const nextDigestCandidate = await loadDigestPairForDryRun(prisma, {
      personaId: PERSONA,
      personalitySlug: 'alpha',
    });
    expect(nextDigestCandidate?.windowRowCount).toBe(1);

    // Facts: observed fact from forgotten memory retired; locked, corrected,
    // and old-memory facts remain active.
    const facts = await prisma.memoryFact.findMany({
      where: { personaId: PERSONA },
      select: { id: true, visibility: true },
      take: 10,
    });
    const factById = new Map(facts.map(f => [f.id, f.visibility]));
    expect(factById.get(FACT_FROM_RECENT)).toBe('deleted');
    expect(factById.get(FACT_LOCKED)).toBe('normal');
    expect(factById.get(FACT_CORRECTED)).toBe('normal');
    expect(factById.get(FACT_FROM_OLD)).toBe('normal');

    // Digests: Alpha's digest is deleted; Beta's untouched.
    expect(
      await prisma.personaPersonalityDigest.findUnique({ where: { id: DIGEST_A } })
    ).toBeNull();
    expect(
      await prisma.personaPersonalityDigest.findUnique({ where: { id: DIGEST_B } })
    ).not.toBeNull();
  });

  it("forgets across every owned persona and never touches another user's persona", async () => {
    const fiveMinAgo = new Date(Date.now() - 5 * 60_000);
    const seedFor = async (personaId: string, memId: string, histId: string): Promise<void> => {
      await prisma.$executeRaw`
        INSERT INTO memories
          (id, personality_id, persona_id, content, message_ids, senders, is_locked, visibility, created_at, updated_at)
        VALUES
          (${memId}::uuid, ${PERSONALITY_A}::uuid, ${personaId}::uuid, 'recent turn',
           '{}'::text[], '{}'::text[], false, 'normal', ${fiveMinAgo}, ${fiveMinAgo})
      `;
      await prisma.$executeRaw`
        INSERT INTO conversation_history
          (id, channel_id, personality_id, persona_id, role, content, message_metadata, created_at, updated_at)
        VALUES
          (${histId}::uuid, '100', ${PERSONALITY_A}::uuid, ${personaId}::uuid,
           'user', 'turn text', '{}'::jsonb, ${fiveMinAgo}, ${fiveMinAgo})
      `;
    };
    await seedMemory({ id: MEM_RECENT_A, personalityId: PERSONALITY_A, createdAt: fiveMinAgo });
    await seedFor(SIBLING_PERSONA, MEM_SIBLING_A, HIST_SIBLING_A);
    await seedFor(OTHER_PERSONA, MEM_OTHER_A, HIST_OTHER_A);

    const handler = handleIncognitoForget({ prisma });
    const { req, res, json } = reqRes({ personalityId: PERSONALITY_A, timeframe: '15m' });

    await handler(req as unknown as Request, res, vi.fn());

    expect(res.status).toHaveBeenCalledWith(200);
    expect(json).toHaveBeenCalledWith(expect.objectContaining({ deletedCount: 2 }));
    const visibility = async (id: string): Promise<string | undefined> =>
      (await prisma.memory.findUnique({ where: { id }, select: { visibility: true } }))?.visibility;
    expect(await visibility(MEM_RECENT_A)).toBe('deleted');
    expect(await visibility(MEM_SIBLING_A)).toBe('deleted');
    expect(await visibility(MEM_OTHER_A)).toBe('normal');

    const meta = async (id: string): Promise<unknown> =>
      (
        await prisma.conversationHistory.findUnique({
          where: { id },
          select: { messageMetadata: true },
        })
      )?.messageMetadata;
    expect(await meta(HIST_SIBLING_A)).toEqual({ incognito: true, incognitoKind: 'session' });
    expect(await meta(HIST_OTHER_A)).toEqual({});
  });

  it('marks window history incognito and clears digest even when no memories were extracted yet', async () => {
    const fiveMinAgo = new Date(Date.now() - 5 * 60_000);
    await seedHistoryRow({
      id: HIST_RECENT_USER_A,
      personalityId: PERSONALITY_A,
      role: 'user',
      createdAt: fiveMinAgo,
      messageMetadata: {},
    });
    await seedDigest(DIGEST_A, PERSONALITY_A);

    const handler = handleIncognitoForget({ prisma });
    const { req, res, json } = reqRes({ personalityId: PERSONALITY_A, timeframe: '15m' });

    await handler(req as unknown as Request, res, vi.fn());

    expect(res.status).toHaveBeenCalledWith(200);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        deletedCount: 0,
        personalities: [],
      })
    );
    expect(
      await prisma.personaPersonalityDigest.findUnique({ where: { id: DIGEST_A } })
    ).toBeNull();
    // With the only in-window turn marked incognito, the digest sweep will NOT
    // re-materialize a digest from the forgotten turn.
    expect(
      await loadDigestPairForDryRun(prisma, { personaId: PERSONA, personalitySlug: 'alpha' })
    ).toBeNull();
  });

  it('clears digests only for personalities with forgotten memories when personalityId is "all"', async () => {
    const now = Date.now();
    await seedMemory({
      id: MEM_RECENT_A,
      personalityId: PERSONALITY_A,
      createdAt: new Date(now - 5 * 60_000),
    });
    await seedMemory({
      id: MEM_RECENT_B,
      personalityId: PERSONALITY_B,
      createdAt: new Date(now - 2 * 60 * 60_000),
    });
    await seedDigest(DIGEST_A, PERSONALITY_A);
    await seedDigest(DIGEST_B, PERSONALITY_B);

    const handler = handleIncognitoForget({ prisma });
    const { req, res, json } = reqRes({ personalityId: 'all', timeframe: '15m' });

    await handler(req as unknown as Request, res, vi.fn());

    expect(res.status).toHaveBeenCalledWith(200);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        deletedCount: 1,
        personalities: ['Alpha'],
      })
    );
    expect(
      await prisma.personaPersonalityDigest.findUnique({ where: { id: DIGEST_A } })
    ).toBeNull();
    expect(
      await prisma.personaPersonalityDigest.findUnique({ where: { id: DIGEST_B } })
    ).not.toBeNull();
  });

  it('leaves digests and facts untouched when no memories match the timeframe', async () => {
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
    await seedMemory({ id: MEM_OLD_A, personalityId: PERSONALITY_A, createdAt: twoHoursAgo });
    await seedFact({
      id: FACT_FROM_OLD,
      personalityId: PERSONALITY_A,
      sourceMemoryIds: [MEM_OLD_A],
    });
    await seedDigest(DIGEST_A, PERSONALITY_A);

    const handler = handleIncognitoForget({ prisma });
    const { req, res, json } = reqRes({ personalityId: PERSONALITY_A, timeframe: '15m' });

    await handler(req as unknown as Request, res, vi.fn());

    expect(res.status).toHaveBeenCalledWith(200);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        deletedCount: 0,
        personalities: [],
      })
    );
    expect(
      await prisma.personaPersonalityDigest.findUnique({ where: { id: DIGEST_A } })
    ).not.toBeNull();
    const fact = await prisma.memoryFact.findUnique({
      where: { id: FACT_FROM_OLD },
      select: { visibility: true },
    });
    expect(fact?.visibility).toBe('normal');
  });

  it('deletes memories still waiting for a retry, inside the window and scope only', async () => {
    const recent = new Date(Date.now() - 5 * 60_000);
    const old = new Date(Date.now() - 2 * 60 * 60_000);
    await prisma.pendingMemory.deleteMany();
    await prisma.pendingMemory.createMany({
      data: [
        { text: 'in window', personaId: PERSONA, personalityId: PERSONALITY_A, createdAt: recent },
        { text: 'too old', personaId: PERSONA, personalityId: PERSONALITY_A, createdAt: old },
        {
          text: 'other user',
          personaId: OTHER_PERSONA,
          personalityId: PERSONALITY_A,
          createdAt: recent,
        },
        {
          text: 'other character',
          personaId: PERSONA,
          personalityId: PERSONALITY_B,
          createdAt: recent,
        },
      ].map(row => ({ ...row, id: randomUUID(), metadata: {} })),
    });

    const { req, res } = reqRes({ personalityId: PERSONALITY_A, timeframe: '15m' });
    await handleIncognitoForget({ prisma })(req as unknown as Request, res, vi.fn());

    expect(res.status).toHaveBeenCalledWith(200);
    const left = await prisma.pendingMemory.findMany({ select: { text: true }, take: 100 });
    expect(left.map(row => row.text).sort()).toEqual(['other character', 'other user', 'too old']);
  });

  describe('chunk groups', () => {
    async function seedChunk(opts: {
      id: string;
      chunkGroupId: string;
      createdAt: Date;
      isLocked?: boolean;
    }): Promise<void> {
      await prisma.$executeRaw`
        INSERT INTO memories
          (id, personality_id, persona_id, content, message_ids, senders, is_locked, visibility, chunk_group_id, created_at, updated_at)
        VALUES
          (${opts.id}::uuid, ${PERSONALITY_A}::uuid, ${PERSONA}::uuid, 'chunk text',
           '{}'::text[], '{}'::text[], ${opts.isLocked ?? false}, 'normal',
           ${opts.chunkGroupId}::uuid, ${opts.createdAt}, ${opts.createdAt})
      `;
    }

    async function visibilityOf(ids: string[]): Promise<Record<string, string>> {
      const rows = await prisma.memory.findMany({
        where: { id: { in: ids } },
        select: { id: true, visibility: true },
      });
      return Object.fromEntries(rows.map(row => [row.id, row.visibility]));
    }

    const GROUP_LOCKED_IN_WINDOW = '6b2d0f66-0000-4000-8000-00000000f501';
    const GROUP_UNLOCKED = '6b2d0f66-0000-4000-8000-00000000f502';
    const GROUP_LOCKED_OUTSIDE_WINDOW = '6b2d0f66-0000-4000-8000-00000000f503';
    const CHUNKS_LOCKED_IN_WINDOW = [
      '6b2d0f66-0000-4000-8000-00000000f511',
      '6b2d0f66-0000-4000-8000-00000000f512',
      '6b2d0f66-0000-4000-8000-00000000f513',
    ];
    const CHUNKS_UNLOCKED = [
      '6b2d0f66-0000-4000-8000-00000000f521',
      '6b2d0f66-0000-4000-8000-00000000f522',
      '6b2d0f66-0000-4000-8000-00000000f523',
    ];
    const CHUNKS_OUTSIDE_LOCK = [
      '6b2d0f66-0000-4000-8000-00000000f531',
      '6b2d0f66-0000-4000-8000-00000000f532',
      '6b2d0f66-0000-4000-8000-00000000f533',
    ];

    it('keeps all three chunks of a memory when one of them is locked', async () => {
      const fiveMinAgo = new Date(Date.now() - 5 * 60_000);
      await seedChunk({
        id: CHUNKS_LOCKED_IN_WINDOW[0],
        chunkGroupId: GROUP_LOCKED_IN_WINDOW,
        createdAt: fiveMinAgo,
      });
      await seedChunk({
        id: CHUNKS_LOCKED_IN_WINDOW[1],
        chunkGroupId: GROUP_LOCKED_IN_WINDOW,
        createdAt: fiveMinAgo,
        isLocked: true,
      });
      await seedChunk({
        id: CHUNKS_LOCKED_IN_WINDOW[2],
        chunkGroupId: GROUP_LOCKED_IN_WINDOW,
        createdAt: fiveMinAgo,
      });

      const { req, res } = reqRes({ personalityId: PERSONALITY_A, timeframe: '15m' });
      await handleIncognitoForget({ prisma })(req as unknown as Request, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(200);
      const visibility = await visibilityOf(CHUNKS_LOCKED_IN_WINDOW);
      expect(Object.values(visibility)).toEqual(['normal', 'normal', 'normal']);
    });

    it('deletes every chunk of a memory when none of them is locked', async () => {
      const fiveMinAgo = new Date(Date.now() - 5 * 60_000);
      for (const id of CHUNKS_UNLOCKED) {
        await seedChunk({ id, chunkGroupId: GROUP_UNLOCKED, createdAt: fiveMinAgo });
      }

      const { req, res } = reqRes({ personalityId: PERSONALITY_A, timeframe: '15m' });
      await handleIncognitoForget({ prisma })(req as unknown as Request, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(200);
      const visibility = await visibilityOf(CHUNKS_UNLOCKED);
      expect(Object.values(visibility)).toEqual(['deleted', 'deleted', 'deleted']);
    });

    it('keeps in-window siblings of a locked chunk that sits outside the window', async () => {
      const fiveMinAgo = new Date(Date.now() - 5 * 60_000);
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
      await seedChunk({
        id: CHUNKS_OUTSIDE_LOCK[0],
        chunkGroupId: GROUP_LOCKED_OUTSIDE_WINDOW,
        createdAt: fiveMinAgo,
      });
      await seedChunk({
        id: CHUNKS_OUTSIDE_LOCK[1],
        chunkGroupId: GROUP_LOCKED_OUTSIDE_WINDOW,
        createdAt: fiveMinAgo,
      });
      await seedChunk({
        id: CHUNKS_OUTSIDE_LOCK[2],
        chunkGroupId: GROUP_LOCKED_OUTSIDE_WINDOW,
        createdAt: twoHoursAgo,
        isLocked: true,
      });

      const { req, res } = reqRes({ personalityId: PERSONALITY_A, timeframe: '15m' });
      await handleIncognitoForget({ prisma })(req as unknown as Request, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(200);
      const visibility = await visibilityOf(CHUNKS_OUTSIDE_LOCK);
      expect(visibility[CHUNKS_OUTSIDE_LOCK[0]]).toBe('normal');
      expect(visibility[CHUNKS_OUTSIDE_LOCK[1]]).toBe('normal');
      expect(visibility[CHUNKS_OUTSIDE_LOCK[2]]).toBe('normal');
    });
  });
});
