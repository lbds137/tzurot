/**
 * Component test: the zero-residue proof for account deletion over REAL
 * PGLite. Seeds a two-user graph covering every deletion mechanism — FK
 * cascade (personas, owned characters), the case-insensitive entity-tag
 * fact sweep, both pending_memories arms, loose-keyed diagnostic logs, and
 * SetNull audit columns — then asserts the target user leaves NOTHING
 * behind while the survivor's data is untouched.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { type PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { generateUserUuid } from '@tzurot/common-types/utils/deterministicUuid';
import { ORPHAN_SENTINEL_DISCORD_ID } from '@tzurot/common-types/constants/persona';
import {
  AccountDeletionService,
  RetentionIneligibleError,
  SuperuserDeletionError,
} from './AccountDeletionService.js';

const USER_A = 'de1e0000-0000-4000-8000-0000000000a1';
const PERSONA_A = 'de1e0000-0000-4000-8000-0000000000a2';
const PERSONA_A2 = 'de1e0000-0000-4000-8000-0000000000a3';
const USER_B = 'de1e0000-0000-4000-8000-0000000000b1';
const PERSONA_B = 'de1e0000-0000-4000-8000-0000000000b2';
const PERSONALITY_X = 'de1e0000-0000-4000-8000-0000000000c1'; // owned by A, shared (co-owned + data with B)
const PERSONALITY_Y = 'de1e0000-0000-4000-8000-0000000000c2'; // owned by B
const PERSONALITY_Z = 'de1e0000-0000-4000-8000-0000000000c3'; // owned by A, shared (history-only reach by B)
const PERSONALITY_SOLO = 'de1e0000-0000-4000-8000-0000000000c4'; // owned by A, unused -> hard-deleted
const DISCORD_A = '900000000000000071';
const DISCORD_B = '900000000000000072';
const SELF_SERVE_SENTINEL_ID = generateUserUuid(ORPHAN_SENTINEL_DISCORD_ID);

let seq = 0;
const nextId = (): string =>
  `de1e0000-0000-4000-8000-0000000001${(seq++).toString().padStart(2, '0')}`;

describe('AccountDeletionService (component, PGLite)', () => {
  let pglite: PGlite;
  let prisma: PrismaClient;
  let service: AccountDeletionService;

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;
    service = new AccountDeletionService(prisma);

    await seedUserWithPersona(prisma, {
      userId: USER_A,
      personaId: PERSONA_A,
      discordId: DISCORD_A,
      username: 'zeroresalice',
      personaName: 'Alice Persona',
      personaPreferredName: 'Allie',
      personaContent: 'Persona A content',
    });
    await prisma.persona.create({
      data: {
        id: PERSONA_A2,
        name: 'Second Self',
        content: 'Persona A2 content',
        ownerId: USER_A,
      },
    });
    await seedUserWithPersona(prisma, {
      userId: USER_B,
      personaId: PERSONA_B,
      discordId: DISCORD_B,
      username: 'zeroresbob',
      personaName: 'Bob Persona',
      personaPreferredName: 'Bob',
      personaContent: 'Persona B content',
    });

    // X owned by A (shared with B); Y owned by B; Z owned by A, reached by B
    // ONLY through conversation history; SOLO owned by A with no other users.
    await prisma.$executeRaw`
      INSERT INTO personalities (id, name, slug, character_info, personality_traits, owner_id, updated_at)
      VALUES (${PERSONALITY_X}::uuid, 'XBot', 'xbot', 'X character', 'Curious', ${USER_A}::uuid, NOW()),
             (${PERSONALITY_Y}::uuid, 'YBot', 'ybot', 'Y character', 'Reserved', ${USER_B}::uuid, NOW()),
             (${PERSONALITY_Z}::uuid, 'ZBot', 'zbot', 'Z character', 'Quiet', ${USER_A}::uuid, NOW()),
             (${PERSONALITY_SOLO}::uuid, 'SoloBot', 'solobot', 'Solo character', 'Lonely', ${USER_A}::uuid, NOW())
    `;
    await prisma.personalityOwner.createMany({
      data: [
        { personalityId: PERSONALITY_X, userId: USER_A },
        { personalityId: PERSONALITY_X, userId: USER_B },
      ],
    });
    await prisma.personalityAlias.create({
      data: { id: nextId(), personalityId: PERSONALITY_X, userId: USER_A, alias: 'xb' },
    });
    await prisma.personalityAlias.create({
      data: { id: nextId(), personalityId: PERSONALITY_SOLO, alias: 'sb' },
    });

    // History in three scopes: A×X and A×Y die with A's personas; B×X dies
    // with the X cascade even though it belongs to B's persona.
    await prisma.conversationHistory.createMany({
      data: [
        {
          id: nextId(),
          personaId: PERSONA_A,
          personalityId: PERSONALITY_X,
          channelId: 'chan-1',
          role: 'user',
          content: 'a-with-x',
        },
        {
          id: nextId(),
          personaId: PERSONA_A,
          personalityId: PERSONALITY_Y,
          channelId: 'chan-2',
          role: 'user',
          content: 'a-with-y',
        },
        {
          id: nextId(),
          personaId: PERSONA_B,
          personalityId: PERSONALITY_X,
          channelId: 'chan-3',
          role: 'user',
          content: 'b-with-x',
        },
        // B's ONLY trace on Z — no memory, no fact, no grant. Pins that the
        // preview's reach count sees history (pre-union it reported 0 here
        // while the retention purge would have re-homed Z as shared).
        {
          id: nextId(),
          personaId: PERSONA_B,
          personalityId: PERSONALITY_Z,
          channelId: 'chan-4',
          role: 'user',
          content: 'b-with-z',
        },
      ],
    });

    // Memories: locked + soft-deleted rows must die too (erasure beats
    // protection flags); B's PB×Y memory with A in senders SURVIVES
    // (owner-decided: other users' group memories keep their content).
    await prisma.memory.createMany({
      data: [
        {
          id: nextId(),
          personaId: PERSONA_A,
          personalityId: PERSONALITY_X,
          content: 'a-locked',
          senders: ['alice'],
          isLocked: true,
        },
        {
          id: nextId(),
          personaId: PERSONA_A,
          personalityId: PERSONALITY_X,
          content: 'a-softdel',
          senders: ['alice'],
          visibility: 'deleted',
        },
        {
          id: nextId(),
          personaId: PERSONA_B,
          personalityId: PERSONALITY_X,
          content: 'b-with-x-memory',
          senders: ['bob'],
        },
        {
          id: nextId(),
          personaId: PERSONA_B,
          personalityId: PERSONALITY_Y,
          content: 'group-moment',
          senders: ['bob', 'zeroresalice'],
        },
      ],
    });

    // Facts: PA-scoped (incl. forgotten) die by cascade; A-tagged facts under
    // PB×Y (exact-lower AND case-variant) die by the tag sweep; the
    // NULL-persona A-tagged fact dies by the sweep; B's own fact survives.
    await prisma.memoryFact.createMany({
      data: [
        {
          id: nextId(),
          personaId: PERSONA_A,
          personalityId: PERSONALITY_X,
          statement: 'a fact',
          entityTags: ['user:zeroresalice'],
        },
        {
          id: nextId(),
          personaId: PERSONA_A,
          personalityId: PERSONALITY_X,
          statement: 'a forgotten fact',
          entityTags: [],
          forgotten: true,
        },
        {
          id: nextId(),
          personaId: PERSONA_B,
          personalityId: PERSONALITY_Y,
          statement: 'about alice exact',
          entityTags: ['user:alice persona'],
        },
        {
          id: nextId(),
          personaId: PERSONA_B,
          personalityId: PERSONALITY_Y,
          statement: 'about alice case-variant',
          entityTags: ['User:ALLIE'],
        },
        {
          id: nextId(),
          personaId: PERSONA_B,
          personalityId: PERSONALITY_Y,
          statement: 'about bob only',
          entityTags: ['user:bob persona'],
        },
        {
          id: nextId(),
          personaId: null,
          personalityId: PERSONALITY_Y,
          statement: 'world fact about alice',
          entityTags: ['user:zeroresalice', 'topic:tea'],
        },
      ],
    });

    // pending_memories: PA-scoped (arm 1), X-scoped under B's persona
    // (arm 2 — orphaned against a dead character without it), PB×Y survives.
    await prisma.pendingMemory.createMany({
      data: [
        {
          id: nextId(),
          personaId: PERSONA_A,
          personalityId: PERSONALITY_X,
          text: 'pending-a',
          metadata: {},
        },
        {
          id: nextId(),
          personaId: PERSONA_B,
          personalityId: PERSONALITY_X,
          text: 'pending-b-x',
          metadata: {},
        },
        {
          id: nextId(),
          personaId: PERSONA_B,
          personalityId: PERSONALITY_Y,
          text: 'pending-b-y',
          metadata: {},
        },
      ],
    });

    // Diagnostic logs key on the loose Discord-ID string.
    await prisma.llmDiagnosticLog.createMany({
      data: [
        {
          requestId: 'req-a-1',
          userId: DISCORD_A,
          model: 'm',
          provider: 'p',
          durationMs: 1,
          data: {},
        },
        {
          requestId: 'req-b-1',
          userId: DISCORD_B,
          model: 'm',
          provider: 'p',
          durationMs: 1,
          data: {},
        },
      ],
    });

    // Every user-FK table populated for A.
    await prisma.userApiKey.create({
      data: {
        id: nextId(),
        userId: USER_A,
        provider: 'openrouter',
        iv: 'iv',
        content: 'ct',
        tag: 'tg',
      },
    });
    await prisma.userCredential.create({
      data: {
        id: nextId(),
        userId: USER_A,
        service: 'shapes_inc',
        credentialType: 'session_cookie',
        iv: 'iv',
        content: 'ct',
        tag: 'tg',
      },
    });
    await prisma.exportJob.create({
      data: {
        id: nextId(),
        userId: USER_A,
        sourceSlug: 'account',
        sourceService: 'account',
        downloadToken: 'a'.repeat(64),
        expiresAt: new Date(Date.now() + 3600_000),
      },
    });
    await prisma.importJob.create({
      data: {
        id: nextId(),
        userId: USER_A,
        sourceSlug: 'someshape',
        sourceService: 'shapes_inc',
        personalityId: PERSONALITY_X,
      },
    });
    await prisma.usageLog.create({
      data: {
        id: nextId(),
        userId: USER_A,
        provider: 'openrouter',
        model: 'test/model',
        tokensIn: 1,
        tokensOut: 2,
        requestType: 'chat',
      },
    });
    const releaseId = nextId();
    await prisma.releaseAnnouncement.create({
      data: {
        id: releaseId,
        version: 'v0.0.0-zerores',
        level: 'patch',
        githubReleaseId: '1',
        body: 'notes',
      },
    });
    await prisma.releaseDeliveryLog.create({
      data: { id: nextId(), releaseId, userId: USER_A },
    });
    await prisma.userFeedback.create({
      data: { id: nextId(), userId: USER_A, content: 'bye', contentHash: 'h1' },
    });
    await prisma.llmConfig.create({
      data: { id: nextId(), name: 'a-config', ownerId: USER_A, model: 'test/model' },
    });
    await prisma.ttsConfig.create({
      data: { id: nextId(), name: 'a-tts', ownerId: USER_A, provider: 'self-hosted' },
    });
    await prisma.userPersonalityConfig.create({
      data: { id: nextId(), userId: USER_A, personalityId: PERSONALITY_Y },
    });
    await prisma.shapesPersonaMapping.create({
      data: { id: nextId(), shapesUserId: nextId(), personaId: PERSONA_A },
    });

    // SetNull audit columns: rows survive, attribution nulls out.
    // Self-serve re-home clears A's own activation on re-homed XBot while
    // preserving B's activation on XBot intact.
    await prisma.channelSettings.createMany({
      data: [
        { id: nextId(), channelId: 'chan-set-1', createdBy: USER_A },
        {
          id: nextId(),
          channelId: 'chan-set-a-shared',
          createdBy: USER_A,
          activatedPersonalityId: PERSONALITY_X,
        },
        {
          id: nextId(),
          channelId: 'chan-set-b-shared',
          createdBy: USER_B,
          activatedPersonalityId: PERSONALITY_X,
        },
      ],
    });
    await prisma.adminSettings.create({
      data: { id: nextId(), updatedBy: USER_A },
    });
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  });

  it('preview reports unused-only delete counts, per-character reach, and the fixed phrase', async () => {
    const preview = await service.preview(USER_A);

    expect(preview.confirmationPhrase).toBe('DELETE MY ACCOUNT');
    expect(preview.counts.personas).toBe(2);
    // Only SoloBot is unused and will be deleted; XBot and ZBot have cross-user reach and are kept.
    expect(preview.counts.characters).toBe(1);
    // A×X + A×Y (persona arm only; B×X and B×Z survive on re-homed XBot and ZBot)
    expect(preview.counts.conversationMessages).toBe(2);
    // PA locked + PA soft-deleted (persona arm only; PB×X survives on re-homed XBot)
    expect(preview.counts.memories).toBe(2);
    expect(preview.hasActiveExport).toBe(true);
    expect(preview.ownedCharacters).toEqual([
      expect.objectContaining({ name: 'SoloBot', otherUsersWithData: 0 }),
      // B reaches X three ways (memory, history, co-ownership grant) and must
      // still count as ONE distinct user.
      expect.objectContaining({ name: 'XBot', otherUsersWithData: 1 }),
      // B's only trace on Z is conversation history — must count as 1.
      expect.objectContaining({ name: 'ZBot', otherUsersWithData: 1 }),
    ]);
  });

  it('erases the account with zero residue for A, re-homes shared characters closed to new users, deletes unused characters, and preserves B', async () => {
    // A held reply per status for each account; asserted by jobId, since a row
    // whose user id was merely nulled would pass a count by user id
    await prisma.jobResult.createMany({
      data: [
        {
          jobId: 'a-pending',
          requestId: 'r1',
          userId: USER_A,
          result: {},
          status: 'PENDING_DELIVERY',
        },
        { jobId: 'a-delivered', requestId: 'r2', userId: USER_A, result: {}, status: 'DELIVERED' },
        {
          jobId: 'b-pending',
          requestId: 'r3',
          userId: USER_B,
          result: {},
          status: 'PENDING_DELIVERY',
        },
        { jobId: 'b-delivered', requestId: 'r4', userId: USER_B, result: {}, status: 'DELIVERED' },
      ],
    });

    const summary = await service.deleteAccount(USER_A, DISCORD_A, 'self-serve');

    // --- Summary numbers match the seed (unused deleted, shared re-homed) ---
    expect(summary.personas).toBe(2);
    expect(summary.characters).toBe(1);
    expect(summary.characterNames).toEqual(['SoloBot']);
    expect(summary.characterSlugs).toEqual(['solobot']);
    expect(summary.characterIds).toEqual([PERSONALITY_SOLO]);
    expect(summary.charactersReHomed).toBe(2);
    expect([...summary.keptCharacterNames].sort()).toEqual(['XBot', 'ZBot']);
    expect([...summary.reHomedCharacterIds].sort()).toEqual([PERSONALITY_X, PERSONALITY_Z].sort());
    expect(summary.clearedChannelIds).toEqual(['chan-set-a-shared']);
    expect(summary.conversationMessages).toBe(2);
    expect(summary.memories).toBe(2);
    // Persona-scoped facts: 2 PA
    expect(summary.facts).toBe(2);
    // Tag sweep: exact-lower + case-variant under PB×Y + null-persona world fact
    // + A's own tagged fact (in scope AND tagged; sweep runs first)
    expect(summary.factsSweptByTag).toBe(4);
    // Only A's pending memory is swept; B's pending memory on re-homed XBot survives
    expect(summary.pendingMemories).toBe(1);
    expect(summary.diagnosticLogs).toBe(1);

    // --- Zero residue for A ---
    expect(await prisma.user.findUnique({ where: { id: USER_A } })).toBeNull();
    expect(await prisma.persona.count({ where: { ownerId: USER_A } })).toBe(0);
    // Unused character SoloBot is hard-deleted along with its aliases
    expect(await prisma.personality.findUnique({ where: { id: PERSONALITY_SOLO } })).toBeNull();
    expect(
      await prisma.personalityAlias.count({ where: { personalityId: PERSONALITY_SOLO } })
    ).toBe(0);
    // A's personal alias and co-ownership on shared XBot are gone
    expect(
      await prisma.personalityAlias.count({
        where: { personalityId: PERSONALITY_X, userId: USER_A },
      })
    ).toBe(0);
    expect(
      await prisma.personalityOwner.count({
        where: { personalityId: PERSONALITY_X, userId: USER_A },
      })
    ).toBe(0);
    expect(
      await prisma.conversationHistory.count({
        where: { personaId: { in: [PERSONA_A, PERSONA_A2] } },
      })
    ).toBe(0);
    expect(
      await prisma.memory.count({
        where: { personaId: { in: [PERSONA_A, PERSONA_A2] } },
      })
    ).toBe(0);
    // No A-tagged fact survives ANYWHERE (any scope, any case).
    const remainingFacts = await prisma.memoryFact.findMany({
      select: { statement: true, entityTags: true },
    });
    for (const fact of remainingFacts) {
      const lowered = fact.entityTags.map(tag => tag.toLowerCase());
      expect(lowered).not.toContain('user:zeroresalice');
      expect(lowered).not.toContain('user:alice persona');
      expect(lowered).not.toContain('user:allie');
    }
    expect(
      await prisma.pendingMemory.count({ where: { personaId: { in: [PERSONA_A, PERSONA_A2] } } })
    ).toBe(0);
    expect(await prisma.llmDiagnosticLog.count({ where: { userId: DISCORD_A } })).toBe(0);
    expect(await prisma.userApiKey.count({ where: { userId: USER_A } })).toBe(0);
    expect(await prisma.userCredential.count({ where: { userId: USER_A } })).toBe(0);
    expect(await prisma.exportJob.count({ where: { userId: USER_A } })).toBe(0);
    expect(await prisma.importJob.count({ where: { userId: USER_A } })).toBe(0);
    expect(await prisma.userFeedback.count({ where: { userId: USER_A } })).toBe(0);
    expect(await prisma.userPersonalityConfig.count({ where: { userId: USER_A } })).toBe(0);
    expect(await prisma.usageLog.count({ where: { userId: USER_A } })).toBe(0);
    expect(await prisma.releaseDeliveryLog.count({ where: { userId: USER_A } })).toBe(0);
    expect(await prisma.llmConfig.count({ where: { ownerId: USER_A } })).toBe(0);
    expect(await prisma.ttsConfig.count({ where: { ownerId: USER_A } })).toBe(0);
    expect(await prisma.shapesPersonaMapping.count({ where: { personaId: PERSONA_A } })).toBe(0);

    // --- Shared characters XBot and ZBot SURVIVE under sentinel, closed to new users, no Discord ID ---
    const retainedX = await prisma.personality.findUnique({ where: { id: PERSONALITY_X } });
    expect(retainedX).not.toBeNull();
    expect(retainedX?.ownerId).toBe(SELF_SERVE_SENTINEL_ID);
    expect(retainedX?.originalOwnerDiscordId).toBeNull();
    expect(retainedX?.closedToNewUsers).toBe(true);

    const retainedZ = await prisma.personality.findUnique({ where: { id: PERSONALITY_Z } });
    expect(retainedZ).not.toBeNull();
    expect(retainedZ?.ownerId).toBe(SELF_SERVE_SENTINEL_ID);
    expect(retainedZ?.originalOwnerDiscordId).toBeNull();
    expect(retainedZ?.closedToNewUsers).toBe(true);

    // --- Survivors: B's world (including B's data on re-homed XBot and ZBot) is intact ---
    expect(await prisma.user.findUnique({ where: { id: USER_B } })).not.toBeNull();
    expect(await prisma.personality.findUnique({ where: { id: PERSONALITY_Y } })).not.toBeNull();
    expect(
      await prisma.personalityOwner.count({
        where: { personalityId: PERSONALITY_X, userId: USER_B },
      })
    ).toBe(1);
    expect(
      await prisma.conversationHistory.count({
        where: { personaId: PERSONA_B, personalityId: PERSONALITY_X },
      })
    ).toBe(1);
    expect(
      await prisma.conversationHistory.count({
        where: { personaId: PERSONA_B, personalityId: PERSONALITY_Z },
      })
    ).toBe(1);
    expect(
      await prisma.memory.count({ where: { personaId: PERSONA_B, personalityId: PERSONALITY_X } })
    ).toBe(1);
    expect(
      await prisma.pendingMemory.count({
        where: { personaId: PERSONA_B, personalityId: PERSONALITY_X },
      })
    ).toBe(1);
    const groupMemory = await prisma.memory.findFirst({ where: { content: 'group-moment' } });
    expect(groupMemory).not.toBeNull();
    expect(groupMemory?.senders).toContain('zeroresalice');
    expect(await prisma.memoryFact.count({ where: { statement: 'about bob only' } })).toBe(1);
    expect(
      await prisma.pendingMemory.count({
        where: { personaId: PERSONA_B, personalityId: PERSONALITY_Y },
      })
    ).toBe(1);
    expect(await prisma.llmDiagnosticLog.count({ where: { userId: DISCORD_B } })).toBe(1);

    const heldReplies = await prisma.jobResult.findMany({ take: 10, orderBy: { jobId: 'asc' } });
    expect(heldReplies.map(row => row.jobId)).toEqual(['b-delivered', 'b-pending']);

    // --- SetNull audit columns & channel activation clearing ---
    const channelSetting = await prisma.channelSettings.findUnique({
      where: { channelId: 'chan-set-1' },
    });
    expect(channelSetting).not.toBeNull();
    expect(channelSetting?.createdBy).toBeNull();
    const clearedActivation = await prisma.channelSettings.findUnique({
      where: { channelId: 'chan-set-a-shared' },
    });
    expect(clearedActivation?.activatedPersonalityId).toBeNull();
    expect(clearedActivation?.createdBy).toBeNull();
    const preservedActivation = await prisma.channelSettings.findUnique({
      where: { channelId: 'chan-set-b-shared' },
    });
    expect(preservedActivation?.activatedPersonalityId).toBe(PERSONALITY_X);
    expect(preservedActivation?.createdBy).toBe(USER_B);
    const adminSettings = await prisma.adminSettings.findFirst();
    expect(adminSettings?.updatedBy).toBeNull();
  });

  it('refuses to delete a superuser account inside the transaction', async () => {
    await prisma.user.update({ where: { id: USER_B }, data: { isSuperuser: true } });

    await expect(service.deleteAccount(USER_B, DISCORD_B, 'self-serve')).rejects.toThrow(
      SuperuserDeletionError
    );
    // Nothing was deleted.
    expect(await prisma.user.findUnique({ where: { id: USER_B } })).not.toBeNull();
    expect(await prisma.personality.findUnique({ where: { id: PERSONALITY_Y } })).not.toBeNull();
  });
});

/**
 * Retention-mode proof (Phase 2 D11): a departed user's character that ANOTHER
 * active user uses is re-homed to the Orphaned-Characters sentinel (surviving
 * the cascade, with provenance) rather than deleted, and the other user's data
 * on it is untouched — while a solo character is deleted normally.
 */
describe('AccountDeletionService retention mode (component, PGLite)', () => {
  const USER_D = 'de1e0000-0000-4000-8000-0000000000d1'; // departed (purged)
  const PERSONA_D = 'de1e0000-0000-4000-8000-0000000000d2';
  const USER_E = 'de1e0000-0000-4000-8000-0000000000e1'; // survivor
  const PERSONA_E = 'de1e0000-0000-4000-8000-0000000000e2';
  const PERSONALITY_XR = 'de1e0000-0000-4000-8000-0000000000f1'; // shared → re-home
  const PERSONALITY_ZR = 'de1e0000-0000-4000-8000-0000000000f2'; // solo → delete
  const DISCORD_D = '900000000000000081';
  const DISCORD_E = '900000000000000082';
  const SENTINEL_ID = generateUserUuid(ORPHAN_SENTINEL_DISCORD_ID);

  let rseq = 0;
  const rid = (): string =>
    `de1e0000-0000-4000-8000-0000000002${(rseq++).toString().padStart(2, '0')}`;

  let pglite: PGlite;
  let prisma: PrismaClient;
  let service: AccountDeletionService;

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;
    service = new AccountDeletionService(prisma);

    await seedUserWithPersona(prisma, {
      userId: USER_D,
      personaId: PERSONA_D,
      discordId: DISCORD_D,
      username: 'departeddana',
      personaName: 'Dana Persona',
      personaContent: 'Persona D content',
    });
    await seedUserWithPersona(prisma, {
      userId: USER_E,
      personaId: PERSONA_E,
      discordId: DISCORD_E,
      username: 'survivorevan',
      personaName: 'Evan Persona',
      personaContent: 'Persona E content',
    });

    // Both owned by D. XR is used by E (cross-user reach); ZR by no one else.
    // XR seeded with an OLD updated_at so the re-home's @updatedAt bump is
    // unambiguous (proves the write goes through the Prisma client, not raw SQL —
    // the sync-LWW-safety fix).
    await prisma.$executeRaw`
      INSERT INTO personalities (id, name, slug, character_info, personality_traits, owner_id, updated_at)
      VALUES (${PERSONALITY_XR}::uuid, 'Shared', 'shared-xr', 'shared char', 'Warm', ${USER_D}::uuid, '2020-01-01T00:00:00Z'),
             (${PERSONALITY_ZR}::uuid, 'Solo', 'solo-zr', 'solo char', 'Quiet', ${USER_D}::uuid, NOW())
    `;

    // D must actually BE purge-eligible: retention mode re-checks the predicate
    // inside the transaction (D4), so an unstamped user is refused. Raw SQL for
    // the same reason production uses it — these columns stay off updated_at.
    await prisma.$executeRaw`
      UPDATE users
      SET dm_undeliverable_since = '2020-01-01T00:00:00Z',
          last_active_at = '2020-01-01T00:00:00Z'
      WHERE id = ${USER_D}::uuid
    `;

    await prisma.memory.createMany({
      data: [
        // E's memory on the shared char — must SURVIVE the purge (other user's data).
        {
          id: rid(),
          personaId: PERSONA_E,
          personalityId: PERSONALITY_XR,
          content: 'e-with-xr',
          senders: ['survivorevan'],
        },
        // D's own memory on the shared char — dies with D (persona-arm sweep).
        {
          id: rid(),
          personaId: PERSONA_D,
          personalityId: PERSONALITY_XR,
          content: 'd-with-xr',
          senders: ['departeddana'],
        },
        // D's memory on the solo char — dies with D (the char cascades too).
        {
          id: rid(),
          personaId: PERSONA_D,
          personalityId: PERSONALITY_ZR,
          content: 'd-with-zr',
          senders: ['departeddana'],
        },
      ],
    });
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  });

  it('re-homes the cross-user character, deletes the solo one, and spares the other user', async () => {
    await prisma.jobResult.createMany({
      data: [
        {
          jobId: 'd-pending',
          requestId: 'r1',
          userId: USER_D,
          result: {},
          status: 'PENDING_DELIVERY',
        },
        { jobId: 'd-delivered', requestId: 'r2', userId: USER_D, result: {}, status: 'DELIVERED' },
        {
          jobId: 'e-pending',
          requestId: 'r3',
          userId: USER_E,
          result: {},
          status: 'PENDING_DELIVERY',
        },
        { jobId: 'e-delivered', requestId: 'r4', userId: USER_E, result: {}, status: 'DELIVERED' },
      ],
    });

    const summary = await service.deleteAccount(USER_D, DISCORD_D, 'retention');

    // Only the solo character is reported deleted; the shared one is re-homed.
    expect(summary.characters).toBe(1);
    expect(summary.characterIds).toEqual([PERSONALITY_ZR]);
    expect(summary.characterNames).toEqual(['Solo']);
    expect(summary.keptCharacterNames).toEqual(['Shared']);
    expect(summary.reHomedCharacterIds).toEqual([PERSONALITY_XR]);
    expect(summary.charactersReHomed).toBe(1);

    // Shared character SURVIVES, re-homed to the sentinel with reclamation provenance and stays open.
    const xr = await prisma.personality.findUnique({ where: { id: PERSONALITY_XR } });
    expect(xr).not.toBeNull();
    expect(xr?.ownerId).toBe(SENTINEL_ID);
    expect(xr?.originalOwnerDiscordId).toBe(DISCORD_D);
    expect(xr?.closedToNewUsers).toBe(false);
    // The re-home bumped updated_at (Prisma @updatedAt) past the seeded old value
    // — so the change wins the dev<->prod sync LWW and can't be silently reverted.
    // A raw-SQL re-home would leave the seeded timestamp untouched and fail this.
    expect(xr?.updatedAt.getTime()).toBeGreaterThan(new Date('2020-06-01T00:00:00Z').getTime());

    // Solo character is gone (cascaded with the departed owner).
    expect(await prisma.personality.findUnique({ where: { id: PERSONALITY_ZR } })).toBeNull();

    // The other user's memory on the survivor is intact; the departed user's is gone.
    expect(await prisma.memory.count({ where: { content: 'e-with-xr' } })).toBe(1);
    expect(await prisma.memory.count({ where: { personaId: PERSONA_D } })).toBe(0);

    // The departed user is fully erased.
    expect(await prisma.user.findUnique({ where: { id: USER_D } })).toBeNull();
    expect(await prisma.persona.count({ where: { ownerId: USER_D } })).toBe(0);

    // Held replies: the departed user's are gone, the survivor's stay.
    const heldReplies = await prisma.jobResult.findMany({ take: 10, orderBy: { jobId: 'asc' } });
    expect(heldReplies.map(row => row.jobId)).toEqual(['e-delivered', 'e-pending']);

    // The sentinel exists, is retention-exempt (never re-purged), and is NOT a superuser.
    const sentinel = await prisma.user.findUnique({ where: { id: SENTINEL_ID } });
    expect(sentinel).not.toBeNull();
    expect(sentinel?.retentionExempt).toBe(true);
    expect(sentinel?.isSuperuser).toBe(false);

    // The audit row committed WITH the deletion (D14). It survives the cascade
    // because retention_purge_log has no FK to users — which is the whole point:
    // the ledger has to outlive the row it describes.
    const audit = await prisma.retentionPurgeLog.findMany();
    expect(audit).toHaveLength(1);
    expect(audit[0]?.targetDiscordId).toBe(DISCORD_D);
    expect(audit[0]?.dbOutcome).toBe('success');
    // Only the DELETED character's slug is queued for the off-DB avatar unlink —
    // the re-homed survivor keeps its avatar, so listing it here would delete a
    // live character's image.
    expect(audit[0]?.offDbPending).toEqual({ characterSlugs: ['solo-zr'] });
    expect(summary.auditLogId).toBe(audit[0]?.id);
  });

  it('REFUSES a user who is no longer eligible, leaving them fully intact', async () => {
    // The TOCTOU close (D4): between the preview that selected a cohort and the
    // purge that acts on it, a user can come back. E is reachable and active, so
    // the in-transaction re-check must roll the whole erasure back.
    await expect(service.deleteAccount(USER_E, DISCORD_E, 'retention')).rejects.toThrow(
      RetentionIneligibleError
    );

    expect(await prisma.user.findUnique({ where: { id: USER_E } })).not.toBeNull();
    expect(await prisma.persona.count({ where: { ownerId: USER_E } })).toBe(1);
    expect(await prisma.memory.count({ where: { content: 'e-with-xr' } })).toBe(1);
    // No ledger row either — an aborted purge is not a purge.
    expect(await prisma.retentionPurgeLog.count()).toBe(1);
  });
});
