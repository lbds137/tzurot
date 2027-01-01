/**
 * Component test: the zero-residue proof for account deletion over REAL
 * PGLite. Seeds a two-user graph covering every deletion mechanism — FK
 * cascade (personas, owned characters), the case-insensitive entity-tag
 * fact sweep, both pending_memories arms, loose-keyed diagnostic logs, and
 * SetNull audit columns — then asserts the target user leaves NOTHING
 * behind while the survivor's data is untouched.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { type PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { generateUserUuid } from '@tzurot/common-types/utils/deterministicUuid';
import { ORPHAN_SENTINEL_DISCORD_ID } from '@tzurot/common-types/constants/persona';
import type { ConversationSyncEditHooks } from '@tzurot/conversation-history';
import { writeMemoryContentIfUnlocked } from '../routes/user/memorySingle.js';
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

describe('AccountDeletionService namesake fact sweep (component, PGLite)', () => {
  const NS_USER_A = 'de1e0000-0000-4000-8000-0000000003a1';
  const NS_PERSONA_A1 = 'de1e0000-0000-4000-8000-0000000003a2';
  const NS_PERSONA_A2 = 'de1e0000-0000-4000-8000-0000000003a3';
  const NS_USER_B_PREF = 'de1e0000-0000-4000-8000-0000000003b1';
  const NS_PERSONA_B_PREF = 'de1e0000-0000-4000-8000-0000000003b2';
  const NS_USER_B_USERNAME = 'de1e0000-0000-4000-8000-0000000003b3';
  const NS_PERSONA_B_USERNAME = 'de1e0000-0000-4000-8000-0000000003b4';
  const NS_USER_B_SECOND = 'de1e0000-0000-4000-8000-0000000003b5';
  const NS_PERSONA_B_SECOND_HOLDER = 'de1e0000-0000-4000-8000-0000000003b6';
  const NS_PERSONA_B_SECOND_OTHER = 'de1e0000-0000-4000-8000-0000000003b7';
  const NS_USER_C = 'de1e0000-0000-4000-8000-0000000003c1';
  const NS_PERSONA_C = 'de1e0000-0000-4000-8000-0000000003c2';
  const NS_PERSONALITY_C = 'de1e0000-0000-4000-8000-0000000003c3';

  const NS_DISCORD_A = '900000000000000301';
  const NS_DISCORD_B_PREF = '900000000000000302';
  const NS_DISCORD_B_USERNAME = '900000000000000303';
  const NS_DISCORD_B_SECOND = '900000000000000304';
  const NS_DISCORD_C = '900000000000000305';

  let nsSeq = 0;
  const nsId = (): string =>
    `de1e0000-0000-4000-8000-00000003${(nsSeq++).toString(16).padStart(4, '0')}`;

  interface NamesakeCase {
    label: string;
    statement: string;
    personaId: string | null;
    entityTags: string[];
    expected: 'stays' | 'goes';
  }

  const cases: NamesakeCase[] = [
    {
      label: 'B persona, shared preferred name -> stays',
      statement: 'ns-b-pref-stays',
      personaId: NS_PERSONA_B_PREF,
      entityTags: ['user:alexpref'],
      expected: 'stays',
    },
    {
      label: 'B persona, mixed-case tag matching mixed-case stored preferred name -> stays',
      statement: 'ns-b-mixed-case-stays',
      personaId: NS_PERSONA_B_PREF,
      entityTags: ['User:aLeXpReF'],
      expected: 'stays',
    },
    {
      label: 'B persona, shared username -> stays',
      statement: 'ns-b-username-stays',
      personaId: NS_PERSONA_B_USERNAME,
      entityTags: ['user:samhandle'],
      expected: 'stays',
    },
    {
      label: 'B persona, name shared via a second persona owned by B -> stays',
      statement: 'ns-b-second-persona-stays',
      personaId: NS_PERSONA_B_SECOND_HOLDER,
      entityTags: ['user:jordanalt'],
      expected: 'stays',
    },
    {
      label: 'B persona, tag only A goes by -> goes',
      statement: 'ns-b-a-only-goes',
      personaId: NS_PERSONA_B_PREF,
      entityTags: ['user:alphaonly'],
      expected: 'goes',
    },
    {
      label: 'B persona, shared tag plus A-only tag on one fact -> goes',
      statement: 'ns-b-both-tags-goes',
      personaId: NS_PERSONA_B_PREF,
      entityTags: ['user:alexpref', 'user:alphaonly'],
      expected: 'goes',
    },
    {
      label: 'C persona (does not share name), shared tag -> goes',
      statement: 'ns-c-shared-goes',
      personaId: NS_PERSONA_C,
      entityTags: ['user:alexpref'],
      expected: 'goes',
    },
    {
      label: 'no persona, shared tag -> goes',
      statement: 'ns-null-persona-goes',
      personaId: null,
      entityTags: ['user:alexpref'],
      expected: 'goes',
    },
    {
      label: 'A persona, shared tag -> goes',
      statement: 'ns-a-persona-goes',
      personaId: NS_PERSONA_A1,
      entityTags: ['user:alexpref'],
      expected: 'goes',
    },
  ];

  let pglite: PGlite;
  let prisma: PrismaClient;
  let summary: Awaited<ReturnType<AccountDeletionService['deleteAccount']>>;

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;
    const service = new AccountDeletionService(prisma);

    // User A (deleted): goes by 'alphaonly' (A-only), 'SamHandle', 'AlexPref', 'JordanAlt'.
    await seedUserWithPersona(prisma, {
      userId: NS_USER_A,
      personaId: NS_PERSONA_A1,
      discordId: NS_DISCORD_A,
      username: 'alphaonly',
      personaName: 'SamHandle',
      personaPreferredName: 'AlexPref',
      personaContent: 'A primary persona',
    });
    await prisma.persona.create({
      data: {
        id: NS_PERSONA_A2,
        name: 'JordanAlt',
        content: 'A second persona',
        ownerId: NS_USER_A,
      },
    });

    // B_PREF shares 'AlexPref' via mixed-case preferredName.
    await seedUserWithPersona(prisma, {
      userId: NS_USER_B_PREF,
      personaId: NS_PERSONA_B_PREF,
      discordId: NS_DISCORD_B_PREF,
      username: 'bprefuser',
      personaName: 'BPrefPersona',
      personaPreferredName: 'AlExPrEf',
      personaContent: 'B pref persona',
    });

    // B_USERNAME shares 'SamHandle' via username.
    await seedUserWithPersona(prisma, {
      userId: NS_USER_B_USERNAME,
      personaId: NS_PERSONA_B_USERNAME,
      discordId: NS_DISCORD_B_USERNAME,
      username: 'SamHandle',
      personaName: 'BUsernamePersona',
      personaPreferredName: 'BUserNick',
      personaContent: 'B username persona',
    });

    // B_SECOND holds facts on HolderPersona and shares 'JordanAlt' on a SECOND persona.
    await seedUserWithPersona(prisma, {
      userId: NS_USER_B_SECOND,
      personaId: NS_PERSONA_B_SECOND_HOLDER,
      discordId: NS_DISCORD_B_SECOND,
      username: 'bseconduser',
      personaName: 'HolderPersona',
      personaPreferredName: 'HolderNick',
      personaContent: 'B holder persona',
    });
    await prisma.persona.create({
      data: {
        id: NS_PERSONA_B_SECOND_OTHER,
        name: 'JordanAlt',
        content: 'B second persona',
        ownerId: NS_USER_B_SECOND,
      },
    });

    // User C does not share any of A's names, and owns the character holding all facts.
    await seedUserWithPersona(prisma, {
      userId: NS_USER_C,
      personaId: NS_PERSONA_C,
      discordId: NS_DISCORD_C,
      username: 'charlieuser',
      personaName: 'CharliePersona',
      personaPreferredName: 'Chuck',
      personaContent: 'C persona',
    });
    await prisma.personality.create({
      data: {
        id: NS_PERSONALITY_C,
        name: 'NamesakeBot',
        slug: 'namesake-bot',
        ownerId: NS_USER_C,
        characterInfo: 'Test character owned by C',
        personalityTraits: 'Observant',
      },
    });

    await prisma.memoryFact.createMany({
      data: cases.map(row => ({
        id: nsId(),
        personalityId: NS_PERSONALITY_C,
        personaId: row.personaId,
        statement: row.statement,
        entityTags: row.entityTags,
      })),
    });

    summary = await service.deleteAccount(NS_USER_A, NS_DISCORD_A, 'self-serve');
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  });

  it.each(cases)('$label', async ({ statement, expected }) => {
    const fact = await prisma.memoryFact.findFirst({ where: { statement } });
    expect(fact === null ? 'goes' : 'stays').toBe(expected);
  });

  it('counts every swept fact, including the one under the deleted persona', () => {
    expect(summary.factsSweptByTag).toBe(cases.filter(c => c.expected === 'goes').length);
  });
});

describe('AccountDeletionService per-table residue coverage (component, PGLite)', () => {
  const ERASED = [
    'users',
    'personas',
    'usage_logs',
    'user_api_keys',
    'user_credentials',
    'llm_configs',
    'tts_configs',
    'preset_change_notices',
    'personality_default_configs',
    'personality_vision_default_configs',
    'personality_default_tts_configs',
    'personalities',
    'personality_owners',
    'personality_aliases',
    'user_personality_configs',
    'user_persona_history_configs',
    'persona_personality_digests',
    'conversation_history',
    'pending_memories',
    'channel_settings',
    'admin_settings',
    'memories',
    'memory_facts',
    'shapes_persona_mappings',
    'job_results',
    'llm_diagnostic_logs',
    'command_events',
    'import_jobs',
    'export_jobs',
    'release_delivery_log',
    'user_feedback',
    'user_guild_infos',
  ] as const;

  type ErasedTable = (typeof ERASED)[number];

  const NOT_ERASED = {
    system_prompts: 'written by the operator, no owner',
    release_announcements: 'public notes',
    secret_rotations: 'key names and dates',
    sync_tombstones:
      'row ids only, so the other environment deletes the row too; pruned on a schedule',
    denylisted_entities: 'a block outlives the account it blocks',
    erased_entity_suppressions:
      'temporary 90-day salted, pseudonymous name hashes (testable against a guessed name; no account ID) plus surviving talked-to character IDs, used to suppress late fact extraction of pre-deletion episodes',
    retention_purge_log:
      'the record that an inactive account was removed; not written by self-serve deletion',
    discord_asset_descriptions:
      'vision descriptions of shared Discord assets — no owner column, the asset outlives any account',
  } as const satisfies Record<string, string>;

  type NotErasedTable = keyof typeof NOT_ERASED;
  type KnownTable = ErasedTable | NotErasedTable;

  interface ResidueAccount {
    userId: string;
    personaId: string;
    personalityId: string;
    discordId: string;
    channelId: string;
    guildId: string;
    marker: string;
    releaseId: string;
  }

  const RELEASE_ID = 'de1e0000-0000-4000-8000-000000000400';

  const ACCOUNT_A: ResidueAccount = {
    userId: 'de1e0000-0000-4000-8000-0000000004a1',
    personaId: 'de1e0000-0000-4000-8000-0000000004a2',
    personalityId: 'de1e0000-0000-4000-8000-0000000004a3',
    discordId: '900000000000000401',
    channelId: '910000000000000401',
    guildId: '920000000000000401',
    marker: 'residue-alpha',
    releaseId: RELEASE_ID,
  };

  const ACCOUNT_B: ResidueAccount = {
    userId: 'de1e0000-0000-4000-8000-0000000004b1',
    personaId: 'de1e0000-0000-4000-8000-0000000004b2',
    personalityId: 'de1e0000-0000-4000-8000-0000000004b3',
    discordId: '900000000000000402',
    channelId: '910000000000000402',
    guildId: '920000000000000402',
    marker: 'residue-beta',
    releaseId: RELEASE_ID,
  };

  let resSeq = 0;
  const resId = (): string =>
    `de1e0000-0000-4000-8000-00000004${(resSeq++).toString(16).padStart(4, '0')}`;

  function accountNeedles(who: ResidueAccount): readonly string[] {
    return [who.userId, who.discordId, who.personaId, who.personalityId, who.marker];
  }

  async function seedAccount(db: PrismaClient, who: ResidueAccount): Promise<void> {
    await seedUserWithPersona(db, {
      userId: who.userId,
      personaId: who.personaId,
      discordId: who.discordId,
      username: who.marker,
      personaName: `${who.marker}-persona`,
      personaPreferredName: `${who.marker}-pref`,
      personaDescription: `${who.marker} desc`,
      personaContent: `${who.marker} bio`,
    });

    const llmConfigId = resId();
    await db.llmConfig.create({
      data: {
        id: llmConfigId,
        name: `${who.marker}-llm`,
        description: `${who.marker} llm desc`,
        ownerId: who.userId,
        model: 'test/model',
      },
    });

    const ttsConfigId = resId();
    await db.ttsConfig.create({
      data: {
        id: ttsConfigId,
        name: `${who.marker}-tts`,
        description: `${who.marker} tts desc`,
        ownerId: who.userId,
        provider: 'self-hosted',
      },
    });

    await db.personality.create({
      data: {
        id: who.personalityId,
        name: `${who.marker}-char`,
        slug: `${who.marker}-slug`,
        ownerId: who.userId,
        characterInfo: `${who.marker} info`,
        personalityTraits: `${who.marker} traits`,
      },
    });

    await db.personalityOwner.create({
      data: { personalityId: who.personalityId, userId: who.userId },
    });

    await db.personalityAlias.create({
      data: {
        id: resId(),
        alias: `${who.marker}-alias`,
        personalityId: who.personalityId,
        userId: who.userId,
      },
    });

    await db.personalityDefaultConfig.create({
      data: { personalityId: who.personalityId, llmConfigId },
    });

    await db.personalityVisionDefaultConfig.create({
      data: { personalityId: who.personalityId, llmConfigId },
    });

    await db.personalityDefaultTtsConfig.create({
      data: { personalityId: who.personalityId, ttsConfigId },
    });

    await db.presetChangeNotice.create({
      data: {
        userId: who.userId,
        llmConfigId,
        presetName: `${who.marker}-preset`,
        changeKind: 'updated',
      },
    });

    await db.userPersonalityConfig.create({
      data: {
        id: resId(),
        userId: who.userId,
        personalityId: who.personalityId,
        personaId: who.personaId,
        llmConfigId,
        visionConfigId: llmConfigId,
        ttsConfigId,
      },
    });

    await db.userPersonaHistoryConfig.create({
      data: {
        id: resId(),
        userId: who.userId,
        personalityId: who.personalityId,
        personaId: who.personaId,
      },
    });

    await db.personaPersonalityDigest.create({
      data: {
        id: resId(),
        personaId: who.personaId,
        personalityId: who.personalityId,
        digestText: `${who.marker} digest`,
        digestStatus: 'done',
      },
    });

    await db.conversationHistory.create({
      data: {
        id: resId(),
        channelId: who.channelId,
        personalityId: who.personalityId,
        personaId: who.personaId,
        role: 'user',
        content: `${who.marker} message`,
      },
    });

    await db.pendingMemory.create({
      data: {
        id: resId(),
        personaId: who.personaId,
        personalityId: who.personalityId,
        text: `${who.marker} pending`,
        metadata: { note: who.marker },
      },
    });

    // channel_settings and admin_settings keep their row and lose their FK
    // references (ON DELETE SET NULL), so only the FK columns carry who's ids.
    await db.channelSettings.create({
      data: {
        id: resId(),
        channelId: who.channelId,
        createdBy: who.userId,
        activatedPersonalityId: who.personalityId,
      },
    });

    await db.adminSettings.create({
      data: {
        id: resId(),
        updatedBy: who.userId,
      },
    });

    await db.memory.create({
      data: {
        id: resId(),
        personaId: who.personaId,
        personalityId: who.personalityId,
        content: `${who.marker} memory`,
        senders: [who.marker],
      },
    });

    await db.memoryFact.create({
      data: {
        id: resId(),
        personaId: who.personaId,
        personalityId: who.personalityId,
        statement: `${who.marker} fact`,
        entityTags: [`user:${who.marker}`],
      },
    });

    await db.shapesPersonaMapping.create({
      data: {
        id: resId(),
        shapesUserId: resId(),
        personaId: who.personaId,
      },
    });

    await db.usageLog.create({
      data: {
        id: resId(),
        userId: who.userId,
        personalityId: who.personalityId,
        provider: 'openrouter',
        model: `test/${who.marker}`,
        tokensIn: 1,
        tokensOut: 2,
        requestType: 'chat',
      },
    });

    await db.userApiKey.create({
      data: {
        id: resId(),
        userId: who.userId,
        provider: 'openrouter',
        iv: 'fake-iv-value',
        content: `enc-${who.marker}`,
        tag: 'fake-tag-value',
      },
    });

    await db.userCredential.create({
      data: {
        id: resId(),
        userId: who.userId,
        service: 'shapes_inc',
        credentialType: 'session_cookie',
        iv: 'fake-iv-value',
        content: `cred-${who.marker}`,
        tag: 'fake-tag-value',
      },
    });

    await db.jobResult.create({
      data: {
        jobId: `job-${who.marker}`,
        requestId: `req-job-${who.marker}`,
        userId: who.userId,
        result: { text: who.marker },
        status: 'PENDING_DELIVERY',
      },
    });

    await db.llmDiagnosticLog.create({
      data: {
        requestId: `req-diag-${who.marker}`,
        userId: who.discordId,
        personalityId: who.personalityId,
        model: 'test/model',
        provider: 'openrouter',
        durationMs: 10,
        data: { note: who.marker },
      },
    });

    await db.commandEvent.create({
      data: {
        userId: who.discordId,
        channelKind: 'dm',
        command: 'chat',
        characterId: who.personalityId,
        outcome: 'ok',
        latencyMs: 5,
      },
    });

    await db.importJob.create({
      data: {
        id: resId(),
        userId: who.userId,
        personalityId: who.personalityId,
        sourceSlug: `${who.marker}-import`,
        sourceService: 'shapes_inc',
      },
    });

    await db.exportJob.create({
      data: {
        id: resId(),
        userId: who.userId,
        sourceSlug: `${who.marker}-export`,
        sourceService: 'account',
        fileContent: `${who.marker} export`,
        downloadToken: who.marker.padEnd(64, '0'),
        expiresAt: new Date(Date.now() + 3600_000),
      },
    });

    await db.releaseDeliveryLog.create({
      data: {
        id: resId(),
        releaseId: who.releaseId,
        userId: who.userId,
      },
    });

    await db.userFeedback.create({
      data: {
        id: resId(),
        userId: who.userId,
        content: `${who.marker} feedback`,
        contentHash: who.marker.padEnd(64, 'f'),
      },
    });

    await db.userGuildInfo.create({
      data: {
        userId: who.userId,
        guildId: who.guildId,
        roles: [`${who.marker}-role`],
      },
    });
  }

  async function scanTable(
    db: PGlite,
    table: KnownTable,
    needles: readonly string[]
  ): Promise<number> {
    const placeholders = needles.map((_, idx) => `$${idx + 1}::text`).join(', ');
    const result = await db.query<{ count: string }>(
      `SELECT count(*)::text AS count
       FROM "${table}" t
       WHERE EXISTS (
         SELECT 1 FROM unnest(ARRAY[${placeholders}]) AS n(needle)
         WHERE strpos(lower(t::text), lower(n.needle)) > 0
       )`,
      [...needles]
    );
    return Number(result.rows[0]?.count ?? -1);
  }

  async function scanAllErased(
    db: PGlite,
    needles: readonly string[]
  ): Promise<Record<ErasedTable, number>> {
    const entries = await Promise.all(
      ERASED.map(async table => [table, await scanTable(db, table, needles)] as const)
    );
    return Object.fromEntries(entries) as Record<ErasedTable, number>;
  }

  let pglite: PGlite;
  let prisma: PrismaClient;
  let beforeA: Record<ErasedTable, number>;
  let afterA: Record<ErasedTable, number>;
  let beforeB: Record<ErasedTable, number>;
  let afterB: Record<ErasedTable, number>;

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;
    const service = new AccountDeletionService(prisma);

    await prisma.releaseAnnouncement.create({
      data: {
        id: RELEASE_ID,
        version: 'v0.0.0-residue',
        level: 'patch',
        githubReleaseId: '999',
        body: 'public release notes',
      },
    });

    await seedAccount(prisma, ACCOUNT_A);
    await seedAccount(prisma, ACCOUNT_B);

    await prisma.denylistedEntity.create({
      data: {
        type: 'USER',
        discordId: ACCOUNT_A.discordId,
        reason: 'block must outlive deleted account',
        addedBy: '900000000000000001',
      },
    });

    const needlesA = accountNeedles(ACCOUNT_A);
    const needlesB = accountNeedles(ACCOUNT_B);

    beforeA = await scanAllErased(pglite, needlesA);
    beforeB = await scanAllErased(pglite, needlesB);

    await service.deleteAccount(ACCOUNT_A.userId, ACCOUNT_A.discordId, 'self-serve');

    afterA = await scanAllErased(pglite, needlesA);
    afterB = await scanAllErased(pglite, needlesB);
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  });

  it('classifies every public base table into ERASED or NOT_ERASED', async () => {
    // If this fails after a schema addition: classify the new table into
    // ERASED (and seed it in seedAccount if it holds personal content) or
    // NOT_ERASED (with the reason it stays).
    const result = await pglite.query<{ table_name: string }>(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_type = 'BASE TABLE'
       ORDER BY table_name`
    );
    const actualTables = result.rows.map(row => row.table_name).sort();
    const classifiedTables = [...ERASED, ...Object.keys(NOT_ERASED)].sort();

    expect(
      classifiedTables,
      'Classify any new public base table in ERASED (and seed it in seedAccount) or NOT_ERASED'
    ).toEqual(actualTables);
  });

  it.each(ERASED)('%s leaves zero residue for A and keeps B intact', table => {
    expect(beforeA[table]).toBeGreaterThan(0);
    expect(afterA[table]).toBe(0);
    expect(beforeB[table]).toBeGreaterThan(0);
    expect(afterB[table]).toBe(beforeB[table]);
  });

  it('preserves denylisted_entities for A after account deletion', async () => {
    const denylistRow = await prisma.denylistedEntity.findFirst({
      where: { type: 'USER', discordId: ACCOUNT_A.discordId },
    });
    expect(denylistRow).not.toBeNull();
  });

  it('writes an erased_entity_suppressions row with zero plaintext needles or deleted character ids', async () => {
    expect(await prisma.erasedEntitySuppression.count()).toBe(1);
    expect(await scanTable(pglite, 'erased_entity_suppressions', accountNeedles(ACCOUNT_A))).toBe(
      0
    );
  });
});

describe('AccountDeletionService person: sweep and erasure suppression (component, PGLite)', () => {
  const P_USER_A = 'de1e0000-0000-4000-8000-0000000006a1';
  const P_PERSONA_A = 'de1e0000-0000-4000-8000-0000000006a2';
  const P_DISCORD_A = '900000000000000601';
  const P_CHAR_UNUSED = 'de1e0000-0000-4000-8000-0000000006a3';

  const P_USER_B = 'de1e0000-0000-4000-8000-0000000006b1';
  const P_PERSONA_B = 'de1e0000-0000-4000-8000-0000000006b2';
  const P_DISCORD_B = '900000000000000602';

  const P_USER_C = 'de1e0000-0000-4000-8000-0000000006c1';
  const P_PERSONA_C = 'de1e0000-0000-4000-8000-0000000006c2';
  const P_DISCORD_C = '900000000000000603';

  const P_CHAR_MEM = 'de1e0000-0000-4000-8000-0000000006d1';
  const P_CHAR_HIST = 'de1e0000-0000-4000-8000-0000000006d2';
  const P_CHAR_FACT = 'de1e0000-0000-4000-8000-0000000006d3';
  const P_CHAR_UNTOUCHED = 'de1e0000-0000-4000-8000-0000000006d4';

  let pSeq = 0;
  const pId = (): string =>
    `de1e0000-0000-4000-8000-0000000006${(pSeq++).toString(16).padStart(2, '0')}`;

  const cases: {
    label: string;
    personalityId: string;
    personaId: string;
    statement: string;
    entityTags: string[];
    expected: 'goes' | 'stays';
  }[] = [
    {
      label: 'sweeps person: tag on character talked to via memories',
      personalityId: P_CHAR_MEM,
      personaId: P_PERSONA_B,
      statement: 'person via memories',
      entityTags: ['Person:PersonAlice'],
      expected: 'goes',
    },
    {
      label: 'sweeps person: tag on character talked to via conversation_history',
      personalityId: P_CHAR_HIST,
      personaId: P_PERSONA_B,
      statement: 'person via history',
      entityTags: ['person:personpref'],
      expected: 'goes',
    },
    {
      label: 'sweeps person: tag on character talked to via memory_facts',
      personalityId: P_CHAR_FACT,
      personaId: P_PERSONA_B,
      statement: 'person via fact',
      entityTags: ['person:puseralice'],
      expected: 'goes',
    },
    {
      label: 'spares person: tag on character the deleted user never talked to',
      personalityId: P_CHAR_UNTOUCHED,
      personaId: P_PERSONA_B,
      statement: 'person untouched char',
      entityTags: ['person:personalice'],
      expected: 'stays',
    },
    {
      label: 'still sweeps user: tag on character the deleted user never talked to',
      personalityId: P_CHAR_UNTOUCHED,
      personaId: P_PERSONA_B,
      statement: 'user untouched char',
      entityTags: ['user:personalice'],
      expected: 'goes',
    },
    {
      label: 'spares person: tag under a namesake owner on a talked-to character',
      personalityId: P_CHAR_MEM,
      personaId: P_PERSONA_C,
      statement: 'person namesake holder',
      entityTags: ['person:personalice'],
      expected: 'stays',
    },
    {
      label: 'spares character: and friend: tags even on a talked-to character',
      personalityId: P_CHAR_MEM,
      personaId: P_PERSONA_B,
      statement: 'non-person tags',
      entityTags: ['character:personalice', 'friend:personalice'],
      expected: 'stays',
    },
  ];

  let pglite: PGlite;
  let prisma: PrismaClient;

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;

    await seedUserWithPersona(prisma, {
      userId: P_USER_A,
      personaId: P_PERSONA_A,
      discordId: P_DISCORD_A,
      username: 'puseralice',
      personaName: 'PersonAlice',
      personaPreferredName: 'PersonPref',
      personaContent: 'A persona',
    });
    await seedUserWithPersona(prisma, {
      userId: P_USER_B,
      personaId: P_PERSONA_B,
      discordId: P_DISCORD_B,
      username: 'puserbob',
      personaName: 'PersonBob',
      personaPreferredName: 'BobPref',
      personaContent: 'B persona',
    });
    await seedUserWithPersona(prisma, {
      userId: P_USER_C,
      personaId: P_PERSONA_C,
      discordId: P_DISCORD_C,
      username: 'personalice',
      personaName: 'OtherCharlie',
      personaContent: 'C namesake persona',
    });

    await prisma.personality.createMany({
      data: [
        {
          id: P_CHAR_UNUSED,
          name: 'UnusedOwned',
          slug: 'unused-owned',
          ownerId: P_USER_A,
          characterInfo: 'unused',
          personalityTraits: 'unused',
        },
        {
          id: P_CHAR_MEM,
          name: 'CharMem',
          slug: 'char-mem',
          ownerId: P_USER_B,
          characterInfo: 'mem',
          personalityTraits: 'mem',
        },
        {
          id: P_CHAR_HIST,
          name: 'CharHist',
          slug: 'char-hist',
          ownerId: P_USER_B,
          characterInfo: 'hist',
          personalityTraits: 'hist',
        },
        {
          id: P_CHAR_FACT,
          name: 'CharFact',
          slug: 'char-fact',
          ownerId: P_USER_B,
          characterInfo: 'fact',
          personalityTraits: 'fact',
        },
        {
          id: P_CHAR_UNTOUCHED,
          name: 'CharUntouched',
          slug: 'char-untouched',
          ownerId: P_USER_B,
          characterInfo: 'untouched',
          personalityTraits: 'untouched',
        },
      ],
    });

    // Establish A's talked-to relationship across all three activity tables plus an unused owned char.
    await prisma.memory.create({
      data: {
        id: pId(),
        personaId: P_PERSONA_A,
        personalityId: P_CHAR_MEM,
        content: 'talked mem',
        senders: ['puseralice'],
      },
    });
    await prisma.memory.create({
      data: {
        id: pId(),
        personaId: P_PERSONA_A,
        personalityId: P_CHAR_UNUSED,
        content: 'unused own char mem',
        senders: ['puseralice'],
      },
    });
    await prisma.conversationHistory.create({
      data: {
        id: pId(),
        channelId: 'ch-hist',
        personalityId: P_CHAR_HIST,
        personaId: P_PERSONA_A,
        role: 'user',
        content: 'talked hist',
      },
    });
    await prisma.memoryFact.create({
      data: {
        id: pId(),
        personalityId: P_CHAR_FACT,
        personaId: P_PERSONA_A,
        statement: 'talked fact',
        entityTags: ['topic:tea'],
      },
    });

    await prisma.memoryFact.createMany({
      data: cases.map(row => ({
        id: pId(),
        personalityId: row.personalityId,
        personaId: row.personaId,
        statement: row.statement,
        entityTags: row.entityTags,
      })),
    });

    await new AccountDeletionService(prisma).deleteAccount(P_USER_A, P_DISCORD_A, 'self-serve');
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  });

  it.each(cases)('$label', async ({ statement, expected }) => {
    const fact = await prisma.memoryFact.findFirst({ where: { statement } });
    expect(fact === null ? 'goes' : 'stays').toBe(expected);
  });

  it('stores only surviving talked-to character IDs in erased_entity_suppressions', async () => {
    const rows = await prisma.erasedEntitySuppression.findMany();
    expect(rows).toHaveLength(1);
    expect([...rows[0].talkedPersonalityIds].sort()).toEqual(
      [P_CHAR_FACT, P_CHAR_HIST, P_CHAR_MEM].sort()
    );
    expect(rows[0].nameHashes).toHaveLength(3);
  });
});

/**
 * Component proof for TASK-1990 over REAL PGLite:
 * Deleting an account removes stored quotes authored by the departing user and
 * clears matching `forwardedFrom` origins from surviving other-user
 * `conversation_history` rows, cuts matched quoted text out of surviving
 * other-user unlocked memories and `pending_memories`, retires unlocked
 * non-corrected derived facts, enqueues fact re-extraction, and resets affected
 * `persona_personality_digests` rows to `pending`. Also proves rollback leaves
 * surviving quotes and `forwardedFrom` untouched.
 */
describe('AccountDeletionService author quote and forwarded-origin stripping (component, PGLite)', () => {
  const Q_USER_A = 'de1e0000-0000-4000-8000-0000000004a1';
  const Q_PERSONA_A = 'de1e0000-0000-4000-8000-0000000004a2';
  const Q_USER_B = 'de1e0000-0000-4000-8000-0000000004b1';
  const Q_PERSONA_B = 'de1e0000-0000-4000-8000-0000000004b2';
  const Q_USER_C = 'de1e0000-0000-4000-8000-0000000004c1';
  const Q_PERSONA_C = 'de1e0000-0000-4000-8000-0000000004c2';
  const Q_PERSONALITY = 'de1e0000-0000-4000-8000-0000000004d1';

  const Q_DISCORD_A = '900000000000000091';
  const Q_DISCORD_B = '900000000000000092';
  const Q_DISCORD_C = '900000000000000093';

  const ROW_MIXED_QUOTES = 'de1e0000-0000-4000-8000-0000000004e1';
  const ROW_ONLY_ALICE_QUOTE = 'de1e0000-0000-4000-8000-0000000004e2';
  const ROW_FORWARDED_ALICE = 'de1e0000-0000-4000-8000-0000000004e3';
  const ROW_FORWARDED_CHARLIE = 'de1e0000-0000-4000-8000-0000000004e4';
  const MEM_UNLOCKED = 'de1e0000-0000-4000-8000-0000000004f1';
  const MEM_LOCKED = 'de1e0000-0000-4000-8000-0000000004f2';
  const MEM_CHUNKED = 'de1e0000-0000-4000-8000-0000000004f3';
  const CHUNK_GROUP = 'de1e0000-0000-4000-8000-0000000004f4';
  const PENDING_ID = 'de1e0000-0000-4000-8000-0000000004f5';
  const FACT_DERIVED = 'de1e0000-0000-4000-8000-0000000004f6';
  const DIGEST_ID = 'de1e0000-0000-4000-8000-0000000004f7';

  const CHANNEL_ID = '987654321098765432';
  const ALICE_QUOTED_TEXT = 'Alice secret trail note about the misty ridge';
  const ALICE_ENRICHMENT_DESC = 'Photo of Alice sketching maps by lantern light';
  const CHARLIE_QUOTED_TEXT = 'Charlie surviving trail note from camp';

  let pglite: PGlite;
  let prisma: PrismaClient;
  const enqueueFactExtraction = vi.fn().mockResolvedValue(undefined);

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;

    await seedUserWithPersona(prisma, {
      userId: Q_USER_A,
      personaId: Q_PERSONA_A,
      discordId: Q_DISCORD_A,
      username: 'zeroresalice',
      personaName: 'Alice Persona',
      personaPreferredName: 'Allie',
      personaContent: 'Persona A',
    });
    await seedUserWithPersona(prisma, {
      userId: Q_USER_B,
      personaId: Q_PERSONA_B,
      discordId: Q_DISCORD_B,
      username: 'zeroresbob',
      personaName: 'Bob Persona',
      personaContent: 'Persona B',
    });
    await seedUserWithPersona(prisma, {
      userId: Q_USER_C,
      personaId: Q_PERSONA_C,
      discordId: Q_DISCORD_C,
      username: 'zerorescharlie',
      personaName: 'Charlie Persona',
      personaContent: 'Persona C',
    });

    await prisma.personality.create({
      data: {
        id: Q_PERSONALITY,
        name: 'TrailBot',
        slug: 'trailbot',
        ownerId: Q_USER_B,
        characterInfo: 'trail character',
        personalityTraits: 'observant',
      },
    });

    // Surviving B history row quoting both Alice (to remove) and Charlie (to keep).
    await prisma.conversationHistory.createMany({
      data: [
        {
          id: ROW_MIXED_QUOTES,
          personaId: Q_PERSONA_B,
          personalityId: Q_PERSONALITY,
          channelId: CHANNEL_ID,
          role: 'user',
          content: 'Bob replies to both quotes',
          discordMessageId: ['500000000000000001'],
          messageMetadata: {
            referencedMessages: [
              {
                discordMessageId: '400000000000000001',
                authorDiscordId: Q_DISCORD_A,
                authorUsername: 'zeroresalice',
                authorDisplayName: 'Alice Display',
                content: ALICE_QUOTED_TEXT,
                embeds: 'Alice embed text',
                timestamp: '2026-06-01T11:00:00.000Z',
                locationContext: '#general',
                attachments: [
                  {
                    url: 'https://cdn.example/alice.png',
                    filename: 'alice.png',
                    contentType: 'image/png',
                    size: 1234,
                  },
                ],
                attachmentEnrichment: [
                  {
                    url: 'https://cdn.example/alice.png',
                    kind: 'image',
                    description: ALICE_ENRICHMENT_DESC,
                  },
                ],
              },
              {
                discordMessageId: '400000000000000002',
                authorDiscordId: Q_DISCORD_C,
                authorUsername: 'zerorescharlie',
                authorDisplayName: 'Charlie Display',
                content: CHARLIE_QUOTED_TEXT,
                timestamp: '2026-06-01T11:05:00.000Z',
                locationContext: '#general',
              },
            ],
          },
        },
        // Surviving B history row whose ONLY quote is from Alice + sibling metadata key.
        {
          id: ROW_ONLY_ALICE_QUOTE,
          personaId: Q_PERSONA_B,
          personalityId: Q_PERSONALITY,
          channelId: CHANNEL_ID,
          role: 'user',
          content: 'Bob replies only to Alice',
          discordMessageId: ['500000000000000002'],
          messageMetadata: {
            embedsXml: ['<keep/>'],
            referencedMessages: [
              {
                discordMessageId: '400000000000000003',
                authorDiscordId: Q_DISCORD_A,
                authorUsername: 'zeroresalice',
                authorDisplayName: 'Alice Display',
                content: ALICE_QUOTED_TEXT,
                timestamp: '2026-06-01T11:10:00.000Z',
                locationContext: '#general',
              },
            ],
          },
        },
        // Surviving B history row forwarded from Alice (forwardedFrom dropped, isForwarded stays).
        {
          id: ROW_FORWARDED_ALICE,
          personaId: Q_PERSONA_B,
          personalityId: Q_PERSONALITY,
          channelId: CHANNEL_ID,
          role: 'user',
          content: '[Forwarded content: trail directions]',
          discordMessageId: ['500000000000000003'],
          messageMetadata: {
            isForwarded: true,
            forwardedFrom: {
              authorId: Q_DISCORD_A,
              authorName: 'zeroresalice',
              channelName: 'general',
              timestamp: '2026-06-01T12:00:00.000Z',
            },
          },
        },
        // Surviving B history row forwarded from Charlie (must remain intact).
        {
          id: ROW_FORWARDED_CHARLIE,
          personaId: Q_PERSONA_B,
          personalityId: Q_PERSONALITY,
          channelId: CHANNEL_ID,
          role: 'user',
          content: '[Forwarded content: camp map]',
          discordMessageId: ['500000000000000004'],
          messageMetadata: {
            isForwarded: true,
            forwardedFrom: {
              authorId: Q_DISCORD_C,
              authorName: 'zerorescharlie',
              channelName: 'general',
              timestamp: '2026-06-01T12:05:00.000Z',
            },
          },
        },
      ],
    });

    const mixedExchange = `{user}: Bob replies to both quotes\n\n[Referenced content: ${ALICE_QUOTED_TEXT}\n${ALICE_ENRICHMENT_DESC}\n\n${CHARLIE_QUOTED_TEXT}]\n{assistant}: Sounds good!`;

    await prisma.memory.createMany({
      data: [
        {
          id: MEM_UNLOCKED,
          personaId: Q_PERSONA_B,
          personalityId: Q_PERSONALITY,
          content: mixedExchange,
          senders: ['zeroresbob'],
          messageIds: ['500000000000000001'],
          isLocked: false,
          factsExtractedAt: new Date('2026-06-01T13:00:00.000Z'),
        },
        {
          id: MEM_LOCKED,
          personaId: Q_PERSONA_B,
          personalityId: Q_PERSONALITY,
          content: mixedExchange,
          senders: ['zeroresbob'],
          messageIds: ['500000000000000001'],
          isLocked: true,
        },
        {
          id: MEM_CHUNKED,
          personaId: Q_PERSONA_B,
          personalityId: Q_PERSONALITY,
          content: mixedExchange,
          senders: ['zeroresbob'],
          messageIds: ['500000000000000001'],
          chunkGroupId: CHUNK_GROUP,
          chunkIndex: 0,
          totalChunks: 2,
          isLocked: false,
        },
      ],
    });

    await prisma.pendingMemory.create({
      data: {
        id: PENDING_ID,
        personaId: Q_PERSONA_B,
        personalityId: Q_PERSONALITY,
        text: mixedExchange,
        metadata: { messageIds: ['500000000000000001'] },
      },
    });

    // Unlocked non-corrected derived fact linked via sourceMemoryIds (not Alice-tagged,
    // so only post-commit quote-cut fact retirement touches it).
    await prisma.memoryFact.create({
      data: {
        id: FACT_DERIVED,
        personaId: Q_PERSONA_B,
        personalityId: Q_PERSONALITY,
        statement: 'Bob discussed the ridge trail',
        entityTags: ['topic:hiking'],
        tier: 'observed',
        isLocked: false,
        visibility: 'normal',
        sourceMemoryIds: [MEM_UNLOCKED],
      },
    });

    await prisma.personaPersonalityDigest.create({
      data: {
        id: DIGEST_ID,
        personaId: Q_PERSONA_B,
        personalityId: Q_PERSONALITY,
        digestStatus: 'done',
        digestText: 'old digest mentioning quoted content',
        sourceRowIds: [ROW_MIXED_QUOTES],
      },
    });
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  });

  it('strips Alice quotes and forwardedFrom, cuts unlocked/pending memories, retires derived facts, and marks digests pending', async () => {
    const editHooks: ConversationSyncEditHooks = {
      writeMemoryContent: (memoryId, content) =>
        writeMemoryContentIfUnlocked(prisma, memoryId, content, { clearFactsExtractedAt: true }),
      enqueueFactExtraction,
    };

    await new AccountDeletionService(prisma, editHooks).deleteAccount(
      Q_USER_A,
      Q_DISCORD_A,
      'self-serve'
    );

    // 1. Mixed-quote row: Alice's entry is gone (id, names, content, enrichment); Charlie's stays.
    const mixedRow = await prisma.conversationHistory.findUniqueOrThrow({
      where: { id: ROW_MIXED_QUOTES },
    });
    const mixedMeta = mixedRow.messageMetadata as Record<string, unknown>;
    const mixedRefs = mixedMeta.referencedMessages as Record<string, unknown>[];
    expect(mixedRefs).toHaveLength(1);
    expect(mixedRefs[0]?.authorDiscordId).toBe(Q_DISCORD_C);
    expect(mixedRefs[0]?.content).toBe(CHARLIE_QUOTED_TEXT);
    const mixedSerialized = JSON.stringify(mixedMeta);
    expect(mixedSerialized).not.toContain(Q_DISCORD_A);
    expect(mixedSerialized).not.toContain('zeroresalice');
    expect(mixedSerialized).not.toContain('Alice Display');
    expect(mixedSerialized).not.toContain(ALICE_QUOTED_TEXT);
    expect(mixedSerialized).not.toContain(ALICE_ENRICHMENT_DESC);

    // 2. Single-Alice-quote row: referencedMessages key is dropped; sibling embedsXml survives.
    const onlyAliceRow = await prisma.conversationHistory.findUniqueOrThrow({
      where: { id: ROW_ONLY_ALICE_QUOTE },
    });
    const onlyAliceMeta = onlyAliceRow.messageMetadata as Record<string, unknown>;
    expect(onlyAliceMeta).not.toHaveProperty('referencedMessages');
    expect(onlyAliceMeta.embedsXml).toEqual(['<keep/>']);

    // 3. Forwarded rows: Alice's forwardedFrom is dropped while isForwarded stays; Charlie's survives.
    const fwdAliceRow = await prisma.conversationHistory.findUniqueOrThrow({
      where: { id: ROW_FORWARDED_ALICE },
    });
    const fwdAliceMeta = fwdAliceRow.messageMetadata as Record<string, unknown>;
    expect(fwdAliceMeta.isForwarded).toBe(true);
    expect(fwdAliceMeta).not.toHaveProperty('forwardedFrom');
    expect(JSON.stringify(fwdAliceMeta)).not.toContain(Q_DISCORD_A);
    expect(JSON.stringify(fwdAliceMeta)).not.toContain('zeroresalice');

    const fwdCharlieRow = await prisma.conversationHistory.findUniqueOrThrow({
      where: { id: ROW_FORWARDED_CHARLIE },
    });
    const fwdCharlieMeta = fwdCharlieRow.messageMetadata as Record<string, unknown>;
    expect(fwdCharlieMeta.isForwarded).toBe(true);
    expect(fwdCharlieMeta.forwardedFrom).toMatchObject({
      authorId: Q_DISCORD_C,
      authorName: 'zerorescharlie',
    });

    // 4. Memories & pending_memories: unlocked & pending cut Alice while keeping Charlie; locked & chunked untouched.
    const unlockedMem = await prisma.memory.findUniqueOrThrow({ where: { id: MEM_UNLOCKED } });
    expect(unlockedMem.content).toBe(
      `{user}: Bob replies to both quotes\n\n[Referenced content: ${CHARLIE_QUOTED_TEXT}]\n{assistant}: Sounds good!`
    );
    expect(unlockedMem.factsExtractedAt).toBeNull();

    const lockedMem = await prisma.memory.findUniqueOrThrow({ where: { id: MEM_LOCKED } });
    expect(lockedMem.content).toContain(ALICE_QUOTED_TEXT);

    const chunkedMem = await prisma.memory.findUniqueOrThrow({ where: { id: MEM_CHUNKED } });
    expect(chunkedMem.content).toContain(ALICE_QUOTED_TEXT);

    const pendingMem = await prisma.pendingMemory.findUniqueOrThrow({ where: { id: PENDING_ID } });
    expect(pendingMem.text).toBe(
      `{user}: Bob replies to both quotes\n\n[Referenced content: ${CHARLIE_QUOTED_TEXT}]\n{assistant}: Sounds good!`
    );

    // 5. Derived fact retired and re-extraction enqueued.
    const derivedFact = await prisma.memoryFact.findUniqueOrThrow({ where: { id: FACT_DERIVED } });
    expect(derivedFact.visibility).toBe('deleted');
    expect(enqueueFactExtraction).toHaveBeenCalledWith({
      channelId: CHANNEL_ID,
      personalityId: Q_PERSONALITY,
      sourceMemoryIds: [MEM_UNLOCKED],
    });

    // 6. Digest referencing the quoting row is reset to pending with null text.
    const digest = await prisma.personaPersonalityDigest.findUniqueOrThrow({
      where: { id: DIGEST_ID },
    });
    expect(digest.digestStatus).toBe('pending');
    expect(digest.digestText).toBeNull();
  });

  it('leaves surviving quotes and forwardedFrom intact when the deletion transaction rolls back', async () => {
    // Charlie is reachable/active, so retention mode throws RetentionIneligibleError
    // inside the transaction and rolls back without modifying surviving rows.
    await expect(
      new AccountDeletionService(prisma).deleteAccount(Q_USER_C, Q_DISCORD_C, 'retention')
    ).rejects.toThrow(RetentionIneligibleError);

    const mixedRow = await prisma.conversationHistory.findUniqueOrThrow({
      where: { id: ROW_MIXED_QUOTES },
    });
    const mixedRefs = (mixedRow.messageMetadata as Record<string, unknown>)
      .referencedMessages as Record<string, unknown>[];
    expect(mixedRefs).toHaveLength(1);
    expect(mixedRefs[0]?.authorDiscordId).toBe(Q_DISCORD_C);

    const fwdCharlieRow = await prisma.conversationHistory.findUniqueOrThrow({
      where: { id: ROW_FORWARDED_CHARLIE },
    });
    const fwdCharlieMeta = fwdCharlieRow.messageMetadata as Record<string, unknown>;
    expect(fwdCharlieMeta.forwardedFrom).toMatchObject({
      authorId: Q_DISCORD_C,
      authorName: 'zerorescharlie',
    });
  });
});
