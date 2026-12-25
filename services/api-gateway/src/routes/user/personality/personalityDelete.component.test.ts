/**
 * Component test: single-character delete preview & delete over REAL PGLite.
 *
 * Pins the full runtime behavior across real Prisma queries and FK cascades:
 * - Shared character delete: re-homes to Orphaned Characters sentinel with
 *   `originalOwnerDiscordId: null, closedToNewUsers: true`, wipes only the
 *   former owner's own data, preserves other users' data, and closes access
 *   for new users + former owner while keeping access for existing data-holders.
 * - Unused character delete: hard-deletes the character and returns `retained: false`.
 * - Bot owner deleting a held (sentinel-owned) character: hard-deletes despite
 *   other users having data (`willRetain: false`, `retained: false`).
 * - TOCTOU race: a user gaining data between preview and delete is protected
 *   by the in-transaction reach re-check.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import type { Response } from 'express';
import { type PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { resetConfig } from '@tzurot/common-types/config/config';
import { ORPHAN_SENTINEL_DISCORD_ID } from '@tzurot/common-types/constants/persona';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import { generateUserUuid } from '@tzurot/common-types/utils/deterministicUuid';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import type { ProvisionedRequest } from '../../../types.js';
import { asRouteHandler, stubRouteResolvers } from '../../../test/shared-route-test-utils.js';
import type { RouteDeps } from '../../routeDeps.js';
import { handleDeletePersonality, handleGetPersonalityDeletePreview } from './delete.js';
import { handleGetPersonality } from './get.js';
import { buildUserVisiblePersonalityWhere, canUserViewPersonality } from './helpers.js';
import { handleListPersonalities } from './list.js';

const OWNER_ID = 'd31e0000-0000-4000-8000-000000000001';
const OWNER_PERSONA_ID = 'd31e0000-0000-4000-8000-0000000000a1';
const OWNER_DISCORD_ID = '910000000000000001';

const OTHER_ID = 'd31e0000-0000-4000-8000-000000000002';
const OTHER_PERSONA_ID = 'd31e0000-0000-4000-8000-0000000000a2';
const OTHER_DISCORD_ID = '910000000000000002';

const NEWCOMER_ID = 'd31e0000-0000-4000-8000-000000000003';
const NEWCOMER_PERSONA_ID = 'd31e0000-0000-4000-8000-0000000000a3';
const NEWCOMER_DISCORD_ID = '910000000000000003';

const BOT_OWNER_ID = 'd31e0000-0000-4000-8000-000000000004';
const BOT_OWNER_PERSONA_ID = 'd31e0000-0000-4000-8000-0000000000a4';
const BOT_OWNER_DISCORD_ID = '910000000000000099';

const SENTINEL_ID = generateUserUuid(ORPHAN_SENTINEL_DISCORD_ID);

let seq = 0;
const nextId = (): string =>
  `d31e0000-0000-4000-8000-0000000010${(seq++).toString().padStart(2, '0')}`;

function makeReqRes(
  user: { userId: string; discordId: string; personaId: string },
  params: Record<string, string> = {}
) {
  const req = {
    body: {},
    params,
    query: {},
    userId: user.discordId,
    provisionedUserId: user.userId,
    provisionedDefaultPersonaId: user.personaId,
  } as unknown as ProvisionedRequest;

  let statusCode = 200;
  let body: unknown;
  const res = {
    status: vi.fn((code: number) => {
      statusCode = code;
      return res;
    }),
    json: vi.fn((payload: unknown) => {
      body = payload;
      return res;
    }),
  } as unknown as Response;

  return {
    req,
    res,
    getStatus: () => statusCode,
    getBody: () => body,
  };
}

describe('Single-character delete retention (component, PGLite)', () => {
  let pglite: PGlite;
  let prisma: PrismaClient;
  let deps: RouteDeps;

  const owner = { userId: OWNER_ID, discordId: OWNER_DISCORD_ID, personaId: OWNER_PERSONA_ID };
  const other = { userId: OTHER_ID, discordId: OTHER_DISCORD_ID, personaId: OTHER_PERSONA_ID };
  const newcomer = {
    userId: NEWCOMER_ID,
    discordId: NEWCOMER_DISCORD_ID,
    personaId: NEWCOMER_PERSONA_ID,
  };
  const botOwner = {
    userId: BOT_OWNER_ID,
    discordId: BOT_OWNER_DISCORD_ID,
    personaId: BOT_OWNER_PERSONA_ID,
  };

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;
    deps = {
      ...stubRouteResolvers(),
      prisma,
    };

    await seedUserWithPersona(prisma, {
      userId: OWNER_ID,
      personaId: OWNER_PERSONA_ID,
      discordId: OWNER_DISCORD_ID,
      username: 'charowner',
      personaName: 'OwnerPersona',
    });
    await seedUserWithPersona(prisma, {
      userId: OTHER_ID,
      personaId: OTHER_PERSONA_ID,
      discordId: OTHER_DISCORD_ID,
      username: 'otherplayer',
      personaName: 'OtherPersona',
    });
    await seedUserWithPersona(prisma, {
      userId: NEWCOMER_ID,
      personaId: NEWCOMER_PERSONA_ID,
      discordId: NEWCOMER_DISCORD_ID,
      username: 'newcomer',
      personaName: 'NewcomerPersona',
    });
    await seedUserWithPersona(prisma, {
      userId: BOT_OWNER_ID,
      personaId: BOT_OWNER_PERSONA_ID,
      discordId: BOT_OWNER_DISCORD_ID,
      username: 'botadmin',
      personaName: 'AdminPersona',
    });
  }, 30000);

  afterEach(() => {
    vi.unstubAllEnvs();
    resetConfig();
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  }, 30000);

  it('retains a shared character closed to new users, wipes only former owner data, and enforces closed access', async () => {
    const sharedId = nextId();
    await prisma.personality.create({
      data: {
        id: sharedId,
        name: 'SharedHero',
        slug: 'shared-hero',
        characterInfo: 'Hero info',
        personalityTraits: 'Brave',
        isPublic: true,
        ownerId: OWNER_ID,
      },
    });
    await prisma.personalityOwner.create({
      data: { personalityId: sharedId, userId: OWNER_ID },
    });

    // Owner's own data on SharedHero (all must be wiped)
    await prisma.conversationHistory.create({
      data: {
        id: nextId(),
        personaId: OWNER_PERSONA_ID,
        personalityId: sharedId,
        channelId: 'ch-1',
        role: 'user',
        content: 'owner history',
      },
    });
    await prisma.memory.create({
      data: {
        id: nextId(),
        personaId: OWNER_PERSONA_ID,
        personalityId: sharedId,
        content: 'owner memory',
        senders: ['charowner'],
      },
    });
    await prisma.memoryFact.create({
      data: {
        id: nextId(),
        personaId: OWNER_PERSONA_ID,
        personalityId: sharedId,
        statement: 'owner fact',
        entityTags: ['user:charowner'],
      },
    });
    await prisma.personaPersonalityDigest.create({
      data: {
        id: nextId(),
        personaId: OWNER_PERSONA_ID,
        personalityId: sharedId,
        digestText: 'owner digest',
        digestStatus: 'done',
      },
    });
    await prisma.pendingMemory.create({
      data: {
        id: nextId(),
        personaId: OWNER_PERSONA_ID,
        personalityId: sharedId,
        text: 'owner pending',
        metadata: {},
      },
    });
    await prisma.userPersonalityConfig.create({
      data: { id: nextId(), userId: OWNER_ID, personalityId: sharedId },
    });
    await prisma.userPersonaHistoryConfig.create({
      data: {
        id: nextId(),
        userId: OWNER_ID,
        personalityId: sharedId,
        personaId: OWNER_PERSONA_ID,
      },
    });
    await prisma.personalityAlias.create({
      data: { id: nextId(), personalityId: sharedId, userId: OWNER_ID, alias: 'my-hero' },
    });

    // Other user's data on SharedHero (all must SURVIVE intact)
    await prisma.conversationHistory.create({
      data: {
        id: nextId(),
        personaId: OTHER_PERSONA_ID,
        personalityId: sharedId,
        channelId: 'ch-2',
        role: 'user',
        content: 'other history',
      },
    });
    await prisma.memory.create({
      data: {
        id: nextId(),
        personaId: OTHER_PERSONA_ID,
        personalityId: sharedId,
        content: 'other memory',
        senders: ['otherplayer'],
      },
    });
    await prisma.memoryFact.create({
      data: {
        id: nextId(),
        personaId: OTHER_PERSONA_ID,
        personalityId: sharedId,
        statement: 'other fact',
        entityTags: ['user:otherplayer'],
      },
    });
    await prisma.pendingMemory.create({
      data: {
        id: nextId(),
        personaId: OTHER_PERSONA_ID,
        personalityId: sharedId,
        text: 'other pending',
        metadata: {},
      },
    });
    await prisma.personalityAlias.create({
      data: { id: nextId(), personalityId: sharedId, userId: OTHER_ID, alias: 'other-hero' },
    });

    // 1. Preview reports willRetain: true with 1 other user
    const previewCall = makeReqRes(owner, { slug: 'shared-hero' });
    await asRouteHandler(handleGetPersonalityDeletePreview(deps))(previewCall.req, previewCall.res);
    expect(previewCall.getStatus()).toBe(200);
    expect(previewCall.getBody()).toEqual({
      slug: 'shared-hero',
      name: 'SharedHero',
      otherUsersWithData: 1,
      willRetain: true,
    });

    // 2. Delete retains the character on sentinel and wipes owner's own data
    const deleteCall = makeReqRes(owner, { slug: 'shared-hero' });
    await asRouteHandler(handleDeletePersonality(deps))(deleteCall.req, deleteCall.res);
    expect(deleteCall.getStatus()).toBe(200);
    expect(deleteCall.getBody()).toEqual({
      success: true,
      deletedSlug: 'shared-hero',
      deletedName: 'SharedHero',
      retained: true,
      deletedCounts: {
        conversationHistory: 1,
        memories: 1,
        pendingMemories: 1,
        channelSettings: 0,
        aliases: 1,
      },
    });

    // Character survives under sentinel with closedToNewUsers=true and no Discord ID provenance
    const retainedRow = await prisma.personality.findUnique({ where: { id: sharedId } });
    expect(retainedRow).not.toBeNull();
    expect(retainedRow?.ownerId).toBe(SENTINEL_ID);
    expect(retainedRow?.originalOwnerDiscordId).toBeNull();
    expect(retainedRow?.closedToNewUsers).toBe(true);

    // Owner's data is completely wiped
    expect(
      await prisma.conversationHistory.count({
        where: { personalityId: sharedId, personaId: OWNER_PERSONA_ID },
      })
    ).toBe(0);
    expect(
      await prisma.memory.count({
        where: { personalityId: sharedId, personaId: OWNER_PERSONA_ID },
      })
    ).toBe(0);
    expect(
      await prisma.memoryFact.count({
        where: { personalityId: sharedId, personaId: OWNER_PERSONA_ID },
      })
    ).toBe(0);
    expect(
      await prisma.personaPersonalityDigest.count({
        where: { personalityId: sharedId, personaId: OWNER_PERSONA_ID },
      })
    ).toBe(0);
    expect(
      await prisma.pendingMemory.count({
        where: { personalityId: sharedId, personaId: OWNER_PERSONA_ID },
      })
    ).toBe(0);
    expect(
      await prisma.userPersonalityConfig.count({
        where: { personalityId: sharedId, userId: OWNER_ID },
      })
    ).toBe(0);
    expect(
      await prisma.userPersonaHistoryConfig.count({
        where: { personalityId: sharedId, userId: OWNER_ID },
      })
    ).toBe(0);
    expect(
      await prisma.personalityAlias.count({
        where: { personalityId: sharedId, userId: OWNER_ID },
      })
    ).toBe(0);
    expect(
      await prisma.personalityOwner.count({
        where: { personalityId: sharedId, userId: OWNER_ID },
      })
    ).toBe(0);

    // Other user's data is completely intact
    expect(
      await prisma.conversationHistory.count({
        where: { personalityId: sharedId, personaId: OTHER_PERSONA_ID },
      })
    ).toBe(1);
    expect(
      await prisma.memory.count({
        where: { personalityId: sharedId, personaId: OTHER_PERSONA_ID },
      })
    ).toBe(1);
    expect(
      await prisma.memoryFact.count({
        where: { personalityId: sharedId, personaId: OTHER_PERSONA_ID },
      })
    ).toBe(1);
    expect(
      await prisma.pendingMemory.count({
        where: { personalityId: sharedId, personaId: OTHER_PERSONA_ID },
      })
    ).toBe(1);
    expect(
      await prisma.personalityAlias.count({
        where: { personalityId: sharedId, userId: OTHER_ID },
      })
    ).toBe(1);

    // 3. Closed access checks on GET and LIST:
    // Other user (has data) CAN still GET and LIST SharedHero
    const otherGet = makeReqRes(other, { slug: 'shared-hero' });
    await asRouteHandler(handleGetPersonality(deps))(otherGet.req, otherGet.res);
    expect(otherGet.getStatus()).toBe(200);

    const otherList = makeReqRes(other);
    await asRouteHandler(handleListPersonalities(deps))(otherList.req, otherList.res);
    expect(
      (otherList.getBody() as { personalities: { slug: string }[] }).personalities.map(p => p.slug)
    ).toContain('shared-hero');

    // Newcomer (no data) is BLOCKED from GET (403) and LIST
    const newcomerGet = makeReqRes(newcomer, { slug: 'shared-hero' });
    await asRouteHandler(handleGetPersonality(deps))(newcomerGet.req, newcomerGet.res);
    expect(newcomerGet.getStatus()).toBe(403);

    const newcomerList = makeReqRes(newcomer);
    await asRouteHandler(handleListPersonalities(deps))(newcomerList.req, newcomerList.res);
    expect(
      (newcomerList.getBody() as { personalities: { slug: string }[] }).personalities.map(
        p => p.slug
      )
    ).not.toContain('shared-hero');

    // Former owner (data was wiped) is also BLOCKED from GET (403) and LIST
    const ownerGet = makeReqRes(owner, { slug: 'shared-hero' });
    await asRouteHandler(handleGetPersonality(deps))(ownerGet.req, ownerGet.res);
    expect(ownerGet.getStatus()).toBe(403);

    const ownerList = makeReqRes(owner);
    await asRouteHandler(handleListPersonalities(deps))(ownerList.req, ownerList.res);
    expect(
      (ownerList.getBody() as { personalities: { slug: string }[] }).personalities.map(p => p.slug)
    ).not.toContain('shared-hero');

    // 4. Bot owner deleting the held (sentinel-owned) character hard-deletes it
    vi.stubEnv('BOT_OWNER_ID', BOT_OWNER_DISCORD_ID);
    resetConfig();

    const adminPreview = makeReqRes(botOwner, { slug: 'shared-hero' });
    await asRouteHandler(handleGetPersonalityDeletePreview(deps))(
      adminPreview.req,
      adminPreview.res
    );
    expect(adminPreview.getStatus()).toBe(200);
    expect(adminPreview.getBody()).toEqual({
      slug: 'shared-hero',
      name: 'SharedHero',
      otherUsersWithData: 1,
      willRetain: false,
    });

    const adminDelete = makeReqRes(botOwner, { slug: 'shared-hero' });
    await asRouteHandler(handleDeletePersonality(deps))(adminDelete.req, adminDelete.res);
    expect(adminDelete.getStatus()).toBe(200);
    expect(adminDelete.getBody()).toEqual(
      expect.objectContaining({
        success: true,
        deletedSlug: 'shared-hero',
        retained: false,
      })
    );
    expect(await prisma.personality.findUnique({ where: { id: sharedId } })).toBeNull();
  });

  it('hard-deletes an unused character completely', async () => {
    const unusedId = nextId();
    await prisma.personality.create({
      data: {
        id: unusedId,
        name: 'UnusedSolo',
        slug: 'unused-solo',
        characterInfo: 'Solo info',
        personalityTraits: 'Quiet',
        isPublic: true,
        ownerId: OWNER_ID,
      },
    });

    const previewCall = makeReqRes(owner, { slug: 'unused-solo' });
    await asRouteHandler(handleGetPersonalityDeletePreview(deps))(previewCall.req, previewCall.res);
    expect(previewCall.getBody()).toEqual({
      slug: 'unused-solo',
      name: 'UnusedSolo',
      otherUsersWithData: 0,
      willRetain: false,
    });

    const deleteCall = makeReqRes(owner, { slug: 'unused-solo' });
    await asRouteHandler(handleDeletePersonality(deps))(deleteCall.req, deleteCall.res);
    expect(deleteCall.getStatus()).toBe(200);
    expect(deleteCall.getBody()).toEqual(
      expect.objectContaining({
        success: true,
        deletedSlug: 'unused-solo',
        retained: false,
      })
    );
    expect(await prisma.personality.findUnique({ where: { id: unusedId } })).toBeNull();
  });

  it('protects a user who arrives between preview and delete confirmation (TOCTOU race)', async () => {
    const raceId = nextId();
    await prisma.personality.create({
      data: {
        id: raceId,
        name: 'RaceChar',
        slug: 'race-char',
        characterInfo: 'Race info',
        personalityTraits: 'Quick',
        isPublic: true,
        ownerId: OWNER_ID,
      },
    });

    // Preview sees 0 other users -> willRetain: false
    const previewCall = makeReqRes(owner, { slug: 'race-char' });
    await asRouteHandler(handleGetPersonalityDeletePreview(deps))(previewCall.req, previewCall.res);
    expect(previewCall.getBody()).toEqual(
      expect.objectContaining({ otherUsersWithData: 0, willRetain: false })
    );

    // Another user chats with RaceChar BEFORE owner clicks confirm
    await prisma.conversationHistory.create({
      data: {
        id: nextId(),
        personaId: OTHER_PERSONA_ID,
        personalityId: raceId,
        channelId: 'ch-race',
        role: 'user',
        content: 'just arrived!',
      },
    });

    // Delete re-checks reach inside the transaction and retains instead of hard-deleting
    const deleteCall = makeReqRes(owner, { slug: 'race-char' });
    await asRouteHandler(handleDeletePersonality(deps))(deleteCall.req, deleteCall.res);
    expect(deleteCall.getStatus()).toBe(200);
    expect(deleteCall.getBody()).toEqual(
      expect.objectContaining({
        success: true,
        deletedSlug: 'race-char',
        retained: true,
      })
    );

    const row = await prisma.personality.findUnique({ where: { id: raceId } });
    expect(row).not.toBeNull();
    expect(row?.ownerId).toBe(SENTINEL_ID);
    expect(row?.originalOwnerDiscordId).toBeNull();
    expect(row?.closedToNewUsers).toBe(true);
    expect(
      await prisma.conversationHistory.count({
        where: { personalityId: raceId, personaId: OTHER_PERSONA_ID },
      })
    ).toBe(1);
  });

  it('bot owner moderation delete hard-deletes another user shared character and cascades all users data', async () => {
    const modCharId = nextId();
    await prisma.personality.create({
      data: {
        id: modCharId,
        name: 'ModShared',
        slug: 'mod-shared',
        characterInfo: 'Moderation target',
        personalityTraits: 'Loud',
        isPublic: true,
        ownerId: OWNER_ID,
      },
    });
    await prisma.conversationHistory.createMany({
      data: [
        {
          id: nextId(),
          personaId: OWNER_PERSONA_ID,
          personalityId: modCharId,
          channelId: 'ch-mod-a',
          role: 'user',
          content: 'owner msg',
        },
        {
          id: nextId(),
          personaId: OTHER_PERSONA_ID,
          personalityId: modCharId,
          channelId: 'ch-mod-b',
          role: 'user',
          content: 'other msg',
        },
      ],
    });

    vi.stubEnv('BOT_OWNER_ID', BOT_OWNER_DISCORD_ID);
    resetConfig();

    const previewCall = makeReqRes(botOwner, { slug: 'mod-shared' });
    await asRouteHandler(handleGetPersonalityDeletePreview(deps))(previewCall.req, previewCall.res);
    expect(previewCall.getStatus()).toBe(200);
    expect(previewCall.getBody()).toEqual({
      slug: 'mod-shared',
      name: 'ModShared',
      otherUsersWithData: 1,
      willRetain: false,
    });

    const deleteCall = makeReqRes(botOwner, { slug: 'mod-shared' });
    await asRouteHandler(handleDeletePersonality(deps))(deleteCall.req, deleteCall.res);
    expect(deleteCall.getStatus()).toBe(200);
    expect(deleteCall.getBody()).toEqual(
      expect.objectContaining({
        success: true,
        deletedSlug: 'mod-shared',
        retained: false,
      })
    );

    // Hard-deleted (NOT re-homed) and both users' history cascaded
    expect(await prisma.personality.findUnique({ where: { id: modCharId } })).toBeNull();
    expect(await prisma.conversationHistory.count({ where: { personalityId: modCharId } })).toBe(0);
  });

  it('denies a co-owner (PersonalityOwner row, not ownerId) with 403 on both preview and delete', async () => {
    const coOwnedId = nextId();
    await prisma.personality.create({
      data: {
        id: coOwnedId,
        name: 'CoOwnedChar',
        slug: 'co-owned-char',
        characterInfo: 'Co-owned info',
        personalityTraits: 'Collaborative',
        isPublic: true,
        ownerId: OWNER_ID,
      },
    });
    await prisma.personalityOwner.create({
      data: { personalityId: coOwnedId, userId: OTHER_ID },
    });

    const previewCall = makeReqRes(other, { slug: 'co-owned-char' });
    await asRouteHandler(handleGetPersonalityDeletePreview(deps))(previewCall.req, previewCall.res);
    expect(previewCall.getStatus()).toBe(403);

    const deleteCall = makeReqRes(other, { slug: 'co-owned-char' });
    await asRouteHandler(handleDeletePersonality(deps))(deleteCall.req, deleteCall.res);
    expect(deleteCall.getStatus()).toBe(403);

    // Character remains untouched under primary owner A
    const row = await prisma.personality.findUnique({ where: { id: coOwnedId } });
    expect(row).not.toBeNull();
    expect(row?.ownerId).toBe(OWNER_ID);
    expect(row?.closedToNewUsers).toBe(false);
  });

  it('clears former owner channel activation on retain while leaving another user activation active', async () => {
    const actCharId = nextId();
    await prisma.personality.create({
      data: {
        id: actCharId,
        name: 'ActivatedShared',
        slug: 'activated-shared',
        characterInfo: 'Channel active',
        personalityTraits: 'Responsive',
        isPublic: true,
        ownerId: OWNER_ID,
      },
    });
    await prisma.memory.create({
      data: {
        id: nextId(),
        personaId: OTHER_PERSONA_ID,
        personalityId: actCharId,
        content: 'other user memory',
        senders: ['otherplayer'],
      },
    });
    await prisma.channelSettings.createMany({
      data: [
        {
          id: nextId(),
          channelId: 'ch-retain-owner',
          activatedPersonalityId: actCharId,
          createdBy: OWNER_ID,
        },
        {
          id: nextId(),
          channelId: 'ch-retain-other',
          activatedPersonalityId: actCharId,
          createdBy: OTHER_ID,
        },
      ],
    });

    const deleteCall = makeReqRes(owner, { slug: 'activated-shared' });
    await asRouteHandler(handleDeletePersonality(deps))(deleteCall.req, deleteCall.res);
    expect(deleteCall.getStatus()).toBe(200);
    expect(deleteCall.getBody()).toEqual(
      expect.objectContaining({
        success: true,
        retained: true,
        deletedCounts: expect.objectContaining({ channelSettings: 1 }),
      })
    );

    const ownerChannel = await prisma.channelSettings.findUnique({
      where: { channelId: 'ch-retain-owner' },
    });
    expect(ownerChannel?.activatedPersonalityId).toBeNull();

    const otherChannel = await prisma.channelSettings.findUnique({
      where: { channelId: 'ch-retain-other' },
    });
    expect(otherChannel?.activatedPersonalityId).toBe(actCharId);
  });

  it('matches buildUserVisiblePersonalityWhere against canUserViewPersonality across open, closed public, and closed private roles', async () => {
    // Seed dedicated users so prior tests' rows do not confound role assertions
    const mkUser = async (tag: string, suffix: string) => {
      const userId = `d31e0000-0000-4000-8000-0000000020${suffix}`;
      const personaId = `d31e0000-0000-4000-8000-0000000021${suffix}`;
      const discordId = `9200000000000000${suffix}`;
      await seedUserWithPersona(prisma, {
        userId,
        personaId,
        discordId,
        username: `parity_${tag}`,
        personaName: `ParityPersona_${tag}`,
      });
      return { userId, personaId, discordId };
    };

    const pOwner = await mkUser('owner', '01');
    const pCoOwner = await mkUser('coowner', '02');
    const pMemHolder = await mkUser('mem', '03');
    const pHistHolder = await mkUser('hist', '04');
    const pFactHolder = await mkUser('fact', '05');
    const pNewcomer = await mkUser('newcomer', '06');

    const openPublicId = nextId();
    const closedPublicId = nextId();
    const closedPrivateId = nextId();

    await prisma.personality.createMany({
      data: [
        {
          id: openPublicId,
          name: 'ParityOpenPublic',
          slug: 'parity-open-public',
          characterInfo: 'info',
          personalityTraits: 'traits',
          isPublic: true,
          closedToNewUsers: false,
          ownerId: pOwner.userId,
        },
        {
          id: closedPublicId,
          name: 'ParityClosedPublic',
          slug: 'parity-closed-public',
          characterInfo: 'info',
          personalityTraits: 'traits',
          isPublic: true,
          closedToNewUsers: true,
          ownerId: pOwner.userId,
        },
        {
          id: closedPrivateId,
          name: 'ParityClosedPrivate',
          slug: 'parity-closed-private',
          characterInfo: 'info',
          personalityTraits: 'traits',
          isPublic: false,
          closedToNewUsers: true,
          ownerId: pOwner.userId,
        },
      ],
    });

    await prisma.personalityOwner.createMany({
      data: [
        { personalityId: closedPublicId, userId: pCoOwner.userId },
        { personalityId: closedPrivateId, userId: pCoOwner.userId },
      ],
    });
    await prisma.memory.createMany({
      data: [
        {
          id: nextId(),
          personaId: pMemHolder.personaId,
          personalityId: closedPublicId,
          content: 'closed public mem',
          senders: ['parity_mem'],
        },
        {
          id: nextId(),
          personaId: pMemHolder.personaId,
          personalityId: closedPrivateId,
          content: 'closed private mem',
          senders: ['parity_mem'],
        },
      ],
    });
    await prisma.conversationHistory.create({
      data: {
        id: nextId(),
        personaId: pHistHolder.personaId,
        personalityId: closedPublicId,
        channelId: 'ch-parity-hist',
        role: 'user',
        content: 'closed public hist',
      },
    });
    await prisma.memoryFact.create({
      data: {
        id: nextId(),
        personaId: pFactHolder.personaId,
        personalityId: closedPublicId,
        statement: 'closed public fact',
        entityTags: ['user:parity_fact'],
      },
    });

    const seededIds = [openPublicId, closedPublicId, closedPrivateId];
    const allRows = await prisma.personality.findMany({
      where: { id: { in: seededIds } },
      select: { id: true, isPublic: true, closedToNewUsers: true, ownerId: true },
      take: 10,
    });

    const users = [pOwner, pCoOwner, pMemHolder, pHistHolder, pFactHolder, pNewcomer];
    for (const u of users) {
      const viaWhere = await prisma.personality.findMany({
        where: {
          AND: [{ id: { in: seededIds } }, buildUserVisiblePersonalityWhere(u.userId)],
        },
        select: { id: true },
        take: 10,
      });
      const whereIds = new Set(viaWhere.map(r => r.id));

      const helperIds = new Set<string>();
      for (const p of allRows) {
        const visible = await canUserViewPersonality({
          prisma,
          userId: u.userId,
          personalityId: p.id,
          isPublic: p.isPublic,
          closedToNewUsers: p.closedToNewUsers,
          ownerId: p.ownerId,
          discordUserId: u.discordId,
        });
        if (visible) {
          helperIds.add(p.id);
        }
      }

      expect([...whereIds].sort()).toEqual([...helperIds].sort());
    }

    // Spot-check key invariants so an empty-set bug cannot pass parity trivially
    const newcomerWhere = await prisma.personality.findMany({
      where: {
        AND: [{ id: { in: seededIds } }, buildUserVisiblePersonalityWhere(pNewcomer.userId)],
      },
      select: { id: true },
      take: 10,
    });
    expect(newcomerWhere.map(r => r.id)).toEqual([openPublicId]);

    const memHolderWhere = await prisma.personality.findMany({
      where: {
        AND: [{ id: { in: seededIds } }, buildUserVisiblePersonalityWhere(pMemHolder.userId)],
      },
      select: { id: true },
      take: 10,
    });
    expect(memHolderWhere.map(r => r.id).sort()).toEqual([openPublicId, closedPublicId].sort());
  });
});
