/**
 * Component test: account-export assembly over REAL PGLite.
 *
 * The assembler is pure DB reads, so the meaningful failure modes are
 * schema-level: a renamed column, a missed section, secret material leaking
 * into the payload, or the cursor sweep clipping rows. This test seeds a
 * two-user graph and asserts section contents, cross-user isolation, and —
 * critically — that the serialized payload never contains seeded secret
 * values.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { type PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import { ADMIN_SETTINGS_SINGLETON_ID } from '@tzurot/common-types/schemas/api/adminSettings';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { assembleAccountExport } from './AccountExportAssembler.js';
import { buildAccountExportFiles } from './AccountExportFiles.js';

const USER_A = 'ac0e0000-0000-4000-8000-0000000000a1';
const PERSONA_A = 'ac0e0000-0000-4000-8000-0000000000a2';
const PERSONA_A2 = 'ac0e0000-0000-4000-8000-0000000000a3';
const USER_B = 'ac0e0000-0000-4000-8000-0000000000b1';
const PERSONA_B = 'ac0e0000-0000-4000-8000-0000000000b2';
const SYSTEM_PROMPT = 'ac0e0000-0000-4000-8000-0000000000c1';
const PERSONALITY_X = 'ac0e0000-0000-4000-8000-0000000000c2';
const PERSONALITY_Y = 'ac0e0000-0000-4000-8000-0000000000c3';
const PERSONALITY_Z = 'ac0e0000-0000-4000-8000-0000000000c4';
const SECRET_VALUE = 'super-secret-encrypted-blob-DO-NOT-EXPORT';
const PENDING_RETRY_ERROR = 'internal-retry-error-DO-NOT-EXPORT';

let seq = 0;
const nextId = (): string =>
  `ac0e0000-0000-4000-8000-0000000001${(seq++).toString().padStart(2, '0')}`;

describe('assembleAccountExport (component, PGLite)', () => {
  let pglite: PGlite;
  let prisma: PrismaClient;

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;

    await seedUserWithPersona(prisma, {
      userId: USER_A,
      personaId: PERSONA_A,
      discordId: '900000000000000061',
      username: 'exportalice',
      personaName: 'Alice Persona',
      personaPreferredName: 'Alice',
      personaContent: 'Persona A content',
    });
    await seedUserWithPersona(prisma, {
      userId: USER_B,
      personaId: PERSONA_B,
      discordId: '900000000000000062',
      username: 'exportbob',
      personaName: 'Bob Persona',
      personaPreferredName: 'Bob',
      personaContent: 'Persona B content',
    });

    await prisma.$executeRaw`
      INSERT INTO system_prompts (id, name, content, updated_at)
      VALUES (${SYSTEM_PROMPT}::uuid, 'X Prompt', 'You are X.', NOW())
    `;
    await prisma.$executeRaw`
      INSERT INTO personalities (id, name, display_name, slug, system_prompt_id, character_info, personality_traits, owner_id, updated_at)
      VALUES (${PERSONALITY_X}::uuid, 'XBot', 'X Bot', 'xbot', ${SYSTEM_PROMPT}::uuid, 'X character', 'Curious', ${USER_A}::uuid, NOW())
    `;
    await prisma.personalityOwner.create({
      data: { personalityId: PERSONALITY_X, userId: USER_A },
    });

    // A character OWNED BY B that A merely conversed with — the personality
    // directory must cover it even though A's characters section won't.
    await prisma.$executeRaw`
      INSERT INTO personalities (id, name, slug, character_info, personality_traits, owner_id, updated_at)
      VALUES (${PERSONALITY_Y}::uuid, 'YBot', 'ybot', 'Y character', 'Reserved', ${USER_B}::uuid, NOW())
    `;
    // A third character OWNED BY B that A never conversed with, referenced only
    // by A's personal alias — verifies personalityDirectory covers aliased characters.
    await prisma.$executeRaw`
      INSERT INTO personalities (id, name, slug, character_info, personality_traits, owner_id, updated_at)
      VALUES (${PERSONALITY_Z}::uuid, 'ZBot', 'zbot', 'Z character', 'Quiet', ${USER_B}::uuid, NOW())
    `;
    await prisma.conversationHistory.create({
      data: {
        id: nextId(),
        personaId: PERSONA_A,
        personalityId: PERSONALITY_Y,
        channelId: 'chan-2',
        role: 'user',
        content: 'alice-line talks to a character she does not own',
      },
    });

    // Conversation history + memories + facts for BOTH users' personas.
    for (const [personaId, marker] of [
      [PERSONA_A, 'alice-line'],
      [PERSONA_B, 'bob-line'],
    ] as const) {
      await prisma.conversationHistory.create({
        data: {
          id: nextId(),
          personaId,
          personalityId: PERSONALITY_X,
          channelId: 'chan-1',
          role: 'user',
          content: `${marker} says hello`,
        },
      });
      await prisma.memory.create({
        data: {
          id: nextId(),
          personaId,
          personalityId: PERSONALITY_X,
          content: `${marker} memory content`,
          senders: [marker],
        },
      });
      await prisma.memoryFact.create({
        data: {
          id: nextId(),
          personaId,
          personalityId: PERSONALITY_X,
          statement: `${marker} fact statement`,
          entityTags: [`user:${marker}`],
        },
      });
    }

    // Secret-bearing rows for A: BYOK key + credential.
    await prisma.userApiKey.create({
      data: {
        id: nextId(),
        userId: USER_A,
        provider: 'openrouter',
        iv: 'test-iv',
        content: SECRET_VALUE,
        tag: 'test-tag',
      },
    });
    await prisma.userCredential.create({
      data: {
        id: nextId(),
        userId: USER_A,
        service: 'shapes_inc',
        credentialType: 'session_cookie',
        iv: 'cred-iv',
        content: SECRET_VALUE,
        tag: 'cred-tag',
      },
    });

    await prisma.usageLog.create({
      data: {
        id: nextId(),
        userId: USER_A,
        provider: 'openrouter',
        model: 'test/model',
        tokensIn: 10,
        tokensOut: 20,
        requestType: 'chat',
      },
    });
    await prisma.userFeedback.create({
      data: { id: nextId(), userId: USER_A, content: 'love the bot', contentHash: 'fb-hash-1' },
    });

    // Server details (user_guild_infos) for both users — cross-user isolation.
    await prisma.userGuildInfo.create({
      data: {
        userId: USER_A,
        guildId: '700000000000000001',
        roles: ['Moderator'],
        displayColor: '#336699',
        joinedAt: new Date('2026-01-01T00:00:00.000Z'),
      },
    });
    await prisma.userGuildInfo.create({
      data: {
        userId: USER_B,
        guildId: '700000000000000002',
        roles: ['bob-line-role'],
        displayColor: null,
        joinedAt: null,
      },
    });

    // Personality aliases: A's personal alias pointing to un-chatted PERSONALITY_Z,
    // a global alias (userId: null, excluded), and B's personal alias (isolated).
    await prisma.personalityAlias.create({
      data: {
        id: nextId(),
        alias: 'myz',
        personalityId: PERSONALITY_Z,
        userId: USER_A,
      },
    });
    await prisma.personalityAlias.create({
      data: {
        id: nextId(),
        alias: 'globalz',
        personalityId: PERSONALITY_Z,
        userId: null,
      },
    });
    await prisma.personalityAlias.create({
      data: {
        id: nextId(),
        alias: 'bob-line-alias',
        personalityId: PERSONALITY_X,
        userId: USER_B,
      },
    });

    // Pending memories for both personas — verifies isolation and omitted retry bookkeeping.
    await prisma.pendingMemory.create({
      data: {
        id: nextId(),
        personaId: PERSONA_A,
        personalityId: PERSONALITY_X,
        text: 'alice-line pending memory',
        metadata: { source: 'test' },
        attempts: 2,
        lastAttemptAt: new Date(),
        error: PENDING_RETRY_ERROR,
      },
    });
    await prisma.pendingMemory.create({
      data: {
        id: nextId(),
        personaId: PERSONA_B,
        personalityId: PERSONALITY_X,
        text: 'bob-line pending memory',
        metadata: { source: 'test' },
        attempts: 1,
      },
    });

    // A second persona for A with no digest row — asserts the "no digest" half
    // (digests: []) alongside the pair that has one.
    await prisma.$executeRaw`
      INSERT INTO personas (id, name, preferred_name, description, content, owner_id, updated_at)
      VALUES (${PERSONA_A2}::uuid, 'Alice Persona Two', 'Alice Two', 'Default persona', '', ${USER_A}::uuid, NOW())
    `;

    // Recent-days digest rows: a `done` row with text for A×X, a `pending`
    // row with no text for A×Y (must not appear in the export), and a `done`
    // row with text for B×X (cross-user isolation).
    await prisma.$executeRaw`
      INSERT INTO persona_personality_digests
        (id, persona_id, personality_id, digest_status, digest_text, generated_at, window_start, created_at, updated_at)
      VALUES (
        ${nextId()}::uuid, ${PERSONA_A}::uuid, ${PERSONALITY_X}::uuid, 'done',
        'alice-line digest of the last few days',
        NOW(), NOW() - INTERVAL '7 days', NOW(), NOW()
      )
    `;
    await prisma.$executeRaw`
      INSERT INTO persona_personality_digests
        (id, persona_id, personality_id, digest_status, digest_text, created_at, updated_at)
      VALUES (${nextId()}::uuid, ${PERSONA_A}::uuid, ${PERSONALITY_Y}::uuid, 'pending', NULL, NOW(), NOW())
    `;
    await prisma.$executeRaw`
      INSERT INTO persona_personality_digests
        (id, persona_id, personality_id, digest_status, digest_text, generated_at, window_start, created_at, updated_at)
      VALUES (
        ${nextId()}::uuid, ${PERSONA_B}::uuid, ${PERSONALITY_X}::uuid, 'done',
        'bob-line digest must never reach alice',
        NOW(), NOW() - INTERVAL '7 days', NOW(), NOW()
      )
    `;
    // A `dead` row still carrying stale text from a since-failed regeneration
    // — the export must never ship it, even though digest_text is non-null.
    await prisma.$executeRaw`
      INSERT INTO persona_personality_digests
        (id, persona_id, personality_id, digest_status, digest_text, generated_at, window_start, created_at, updated_at)
      VALUES (
        ${nextId()}::uuid, ${PERSONA_A2}::uuid, ${PERSONALITY_X}::uuid, 'dead',
        'dead-line stale text must not export',
        NOW() - INTERVAL '2 days', NOW() - INTERVAL '7 days', NOW(), NOW()
      )
    `;
  });

  it('assembles every section for the user, isolated from other users', async () => {
    const payload = await assembleAccountExport(prisma, USER_A);

    expect(payload.profile).toEqual(expect.objectContaining({ username: 'exportalice' }));
    // Two personas for A: PERSONA_A (has a digest) and PERSONA_A2 (does not).
    expect(payload.personas).toHaveLength(2);
    expect(payload.characters.map(c => c.id)).toEqual([PERSONALITY_X]);
    expect(payload.conversationHistory).toHaveLength(2);
    expect(payload.memories).toHaveLength(1);
    expect(payload.facts).toHaveLength(1);
    expect(payload.feedback).toHaveLength(1);
    expect(payload.apiKeyMetadata).toEqual([expect.objectContaining({ provider: 'openrouter' })]);
    expect(payload.usageSummary).toEqual([
      expect.objectContaining({
        provider: 'openrouter',
        model: 'test/model',
        _sum: expect.objectContaining({ tokensIn: 10, tokensOut: 20 }),
      }),
    ]);

    // Cross-user isolation: nothing of Bob's rides along.
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain('bob-line');
    expect(serialized).not.toContain('exportbob');
  });

  it('exports server details, personal aliases (excluding global and other users), and pending memories without retry bookkeeping', async () => {
    const payload = await assembleAccountExport(prisma, USER_A);

    expect(payload.guildInfos).toHaveLength(1);
    expect(payload.guildInfos[0]).toEqual(
      expect.objectContaining({
        userId: USER_A,
        guildId: '700000000000000001',
        roles: ['Moderator'],
        displayColor: '#336699',
      })
    );

    expect(payload.personalAliases).toHaveLength(1);
    expect(payload.personalAliases[0]).toEqual(
      expect.objectContaining({
        alias: 'myz',
        personalityId: PERSONALITY_Z,
        userId: USER_A,
      })
    );
    expect(payload.personalityDirectory).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: PERSONALITY_Z, name: 'ZBot', slug: 'zbot' }),
      ])
    );

    expect(payload.pendingMemories).toHaveLength(1);
    const pendingRow = payload.pendingMemories[0] as Record<string, unknown>;
    expect(pendingRow.text).toBe('alice-line pending memory');
    expect(pendingRow).not.toHaveProperty('attempts');
    expect(pendingRow).not.toHaveProperty('lastAttemptAt');
    expect(pendingRow).not.toHaveProperty('error');

    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain('globalz');
    expect(serialized).not.toContain(PENDING_RETRY_ERROR);

    const files = buildAccountExportFiles(payload);
    const everything = Object.values(files).join('\n');
    expect(files['account/server-details.json']).toContain('700000000000000001');
    expect(files['configs/aliases.json']).toContain('"alias": "myz"');
    expect(files['pending-memories.json']).toContain('alice-line pending memory');
    expect(files['pending-memories.md']).toContain('alice-line pending memory');
    expect(everything).not.toContain(PENDING_RETRY_ERROR);
    expect(everything).not.toContain('globalz');
  });

  it('exports recent-days digests under their persona, excluding text-less rows and other users', async () => {
    const payload = await assembleAccountExport(prisma, USER_A);

    const personaA = payload.personas.find(p => p.id === PERSONA_A);
    expect(personaA?.digests).toHaveLength(1);
    const digest = personaA?.digests[0];
    expect(digest?.personalitySlug).toBe('xbot');
    expect(digest?.personalityName).toBe('XBot');
    expect(digest?.digestText).toContain('alice-line digest');
    expect(digest?.generatedAt).toBeInstanceOf(Date);
    expect(digest?.windowStart).toBeInstanceOf(Date);

    // The pending, text-less A×Y row never appears.
    expect(digest?.personalityId).not.toBe(PERSONALITY_Y);
    expect(personaA?.digests.some(d => d.personalityId === PERSONALITY_Y)).toBe(false);

    // A persona with only a `dead` row (stale text, no longer renderable) gets [].
    const personaA2 = payload.personas.find(p => p.id === PERSONA_A2);
    expect(personaA2?.digests).toEqual([]);

    const files = buildAccountExportFiles(payload);
    const everything = Object.values(files).join('\n');
    // The `dead` row's stale text must never ship, in the payload or the files.
    expect(JSON.stringify(payload)).not.toContain('dead-line');
    expect(everything).not.toContain('dead-line');
    const personaAFile = Object.entries(files).find(
      ([path, content]) =>
        path.startsWith('personas/') &&
        path.endsWith('.md') &&
        content.includes('alice-line digest')
    );
    expect(personaAFile?.[1]).toContain('## Recent-days digests');
  });

  it('directory covers unowned characters; the file map folders their content by slug', async () => {
    const payload = await assembleAccountExport(prisma, USER_A);

    // A owns X; Y belongs to B but A conversed with it.
    expect(payload.characters.map(c => c.id)).toEqual([PERSONALITY_X]);
    expect(payload.personalityDirectory).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: PERSONALITY_X, slug: 'xbot' }),
        expect.objectContaining({ id: PERSONALITY_Y, slug: 'ybot' }),
      ])
    );

    const files = buildAccountExportFiles(payload);
    expect(files['conversations/ybot.md']).toContain('does not own');
    // The unowned character gets NO definition files — only foldered content.
    expect(files['characters/ybot.json']).toBeUndefined();
    expect(files['characters/xbot.json']).toBeDefined();
  });

  it('never includes secret material anywhere in the built export files', async () => {
    const payload = await assembleAccountExport(prisma, USER_A);
    const files = buildAccountExportFiles(payload);
    const everything = Object.values(files).join('\n');

    expect(everything).not.toContain(SECRET_VALUE);
    expect(everything).not.toContain('test-iv');
    expect(everything).not.toContain('cred-iv');
    // The README discloses the exclusions.
    expect(files['README.md']).toContain('secret material is never exported');
  });

  it('exports the user config-defaults, filters dead anchor rows, and gates admin settings on superuser', async () => {
    // A user-tier config default + a GENUINELY partial override (configOverrides
    // set, no FK dependency) + a dead all-null anchor.
    await prisma.user.update({ where: { id: USER_A }, data: { configDefaults: { maxImages: 4 } } });
    const liveId = nextId();
    await prisma.userPersonalityConfig.create({
      data: {
        id: liveId,
        userId: USER_A,
        personalityId: PERSONALITY_X,
        configOverrides: { crossChannelHistoryEnabled: true },
      },
    });
    const deadId = nextId();
    await prisma.userPersonalityConfig.create({
      data: { id: deadId, userId: USER_A, personalityId: PERSONALITY_Y },
    });

    const asNormalUser = await assembleAccountExport(prisma, USER_A);
    expect((asNormalUser.profile as { configDefaults: unknown }).configDefaults).toEqual({
      maxImages: 4,
    });
    const configIds = asNormalUser.personalityConfigs.map(r => (r as { id: string }).id);
    // The genuinely-partial row survives; the all-null anchor is filtered.
    expect(configIds).toContain(liveId);
    expect(configIds).not.toContain(deadId);
    // Non-superuser: no admin settings.
    expect(asNormalUser.adminSettings).toBeNull();

    // Promote A to superuser + seed the global admin-settings singleton row.
    await prisma.user.update({ where: { id: USER_A }, data: { isSuperuser: true } });
    await prisma.$executeRaw`
      INSERT INTO admin_settings (id, system_settings, updated_at)
      VALUES (${ADMIN_SETTINGS_SINGLETON_ID}::uuid, '{"fallbackModel":"gpt"}'::jsonb, NOW())
    `;

    const asAdmin = await assembleAccountExport(prisma, USER_A);
    expect(asAdmin.adminSettings).toEqual(
      expect.objectContaining({ systemSettings: { fallbackModel: 'gpt' } })
    );
    expect(buildAccountExportFiles(asAdmin)['account/admin-settings.json']).toBeDefined();
  });

  it('exports only live messages, memories and facts, plus a superseded fact with normal visibility', async () => {
    // Own user + persona, so the counts pinned by the USER_A tests stay put.
    const userC = 'ac0e0000-0000-4000-8000-0000000000d1';
    const personaC = 'ac0e0000-0000-4000-8000-0000000000d2';
    await seedUserWithPersona(prisma, {
      userId: userC,
      personaId: personaC,
      discordId: '900000000000000063',
      username: 'exportcarol',
      personaName: 'Carol Persona',
      personaPreferredName: 'Carol',
      personaContent: 'Persona C content',
    });

    await prisma.conversationHistory.create({
      data: {
        id: nextId(),
        personaId: personaC,
        personalityId: PERSONALITY_X,
        channelId: 'chan-c',
        role: 'user',
        content: 'live-message kept',
      },
    });
    await prisma.conversationHistory.create({
      data: {
        id: nextId(),
        personaId: personaC,
        personalityId: PERSONALITY_X,
        channelId: 'chan-c',
        role: 'user',
        content: 'DELETED-MESSAGE-MARKER',
        deletedAt: new Date(),
      },
    });
    await prisma.memory.create({
      data: {
        id: nextId(),
        personaId: personaC,
        personalityId: PERSONALITY_X,
        content: 'live-memory kept',
        senders: ['carol'],
      },
    });
    await prisma.memory.create({
      data: {
        id: nextId(),
        personaId: personaC,
        personalityId: PERSONALITY_X,
        content: 'DELETED-MEMORY-MARKER',
        senders: ['carol'],
        visibility: 'deleted',
      },
    });
    await prisma.memoryFact.create({
      data: {
        id: nextId(),
        personaId: personaC,
        personalityId: PERSONALITY_X,
        statement: 'live-fact kept',
        entityTags: ['user:carol'],
      },
    });
    await prisma.memoryFact.create({
      data: {
        id: nextId(),
        personaId: personaC,
        personalityId: PERSONALITY_X,
        statement: 'superseded-fact kept',
        entityTags: ['user:carol'],
        supersededAt: new Date(),
      },
    });
    await prisma.memoryFact.create({
      data: {
        id: nextId(),
        personaId: personaC,
        personalityId: PERSONALITY_X,
        statement: 'DELETED-FACT-MARKER',
        entityTags: ['user:carol'],
        visibility: 'deleted',
      },
    });
    await prisma.memoryFact.create({
      data: {
        id: nextId(),
        personaId: personaC,
        personalityId: PERSONALITY_X,
        statement: 'FORGOTTEN-FACT-MARKER',
        entityTags: ['user:carol'],
        forgotten: true,
        supersededAt: new Date(),
      },
    });

    const payload = await assembleAccountExport(prisma, userC);

    expect(payload.conversationHistory.map(r => r.content)).toEqual(['live-message kept']);
    expect(payload.memories.map(r => r.content)).toEqual(['live-memory kept']);
    expect(payload.facts.map(r => r.statement).sort()).toEqual([
      'live-fact kept',
      'superseded-fact kept',
    ]);
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain('DELETED-');
    expect(serialized).not.toContain('FORGOTTEN-FACT-MARKER');
    expect(Object.values(buildAccountExportFiles(payload)).join('\n')).not.toContain('DELETED-');
    expect(Object.values(buildAccountExportFiles(payload)).join('\n')).not.toContain(
      'FORGOTTEN-FACT-MARKER'
    );
  });
});
