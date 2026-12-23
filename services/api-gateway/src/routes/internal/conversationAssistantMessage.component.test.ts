/**
 * Component test (PGLite) for POST /internal/conversation/assistant-message:
 * verifies that persisting an incognito session assistant turn marks the
 * triggering user row(s) without clobbering existing metadata, and that
 * neither the user row nor the assistant row appears in cross-channel history
 * or recent-days digest selection.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import { selectDigestCandidatePairs } from '@tzurot/common-types/services/recentDaysDigestSelection';
import { ConversationHistoryService } from '@tzurot/conversation-history';
import { resolveStoredTurnMode } from '@tzurot/common-types/utils/storedTurnMode';
import type { PGlite } from '@electric-sql/pglite';
import { handlePersistUserMessage } from './conversationUserMessage.js';
import { handlePersistAssistantMessage } from './conversationAssistantMessage.js';
import { stubRouteResolvers } from '../../test/shared-route-test-utils.js';

let pglite: PGlite;
let prisma: PrismaClient;
let app: express.Express;

const OWNER_ID = '6a1b0f66-1111-4000-8000-000000000001';
const PERSONA_ID = '6a1b0f66-1111-4000-8000-000000000002';
const PERSONALITY_ID = '6a1b0f66-1111-4000-8000-000000000003';
const PERSONALITY_SLUG = 'incog-char';
const CHANNEL_ID = '900000000000000001';
const OTHER_CHANNEL_ID = '900000000000000002';
const GUILD_ID = '800000000000000001';
const NOW = new Date('2026-09-18T12:00:00.000Z');

beforeAll(async () => {
  pglite = createTestPGlite();
  await pglite.exec(loadPGliteSchema());
  prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) });
  await seedUserWithPersona(prisma, {
    userId: OWNER_ID,
    personaId: PERSONA_ID,
    discordId: '200000000000000042',
  });
  await prisma.$executeRaw`
    INSERT INTO personalities
      (id, name, slug, character_info, personality_traits, owner_id, updated_at)
    VALUES (${PERSONALITY_ID}::uuid, 'IncogChar', ${PERSONALITY_SLUG}, 'info', 'traits',
            ${OWNER_ID}::uuid, NOW())
  `;

  app = express();
  app.use(express.json());
  const deps = { ...stubRouteResolvers(), prisma };
  app.post('/internal/conversation/user-message', handlePersistUserMessage(deps));
  app.post('/internal/conversation/assistant-message', handlePersistAssistantMessage(deps));
});

afterAll(async () => {
  await prisma.$disconnect();
  await pglite.close();
});

beforeEach(async () => {
  await prisma.$executeRaw`DELETE FROM conversation_history`;
});

describe('POST /internal/conversation/assistant-message (PGLite incognito trigger marking)', () => {
  it('marks triggering user row(s) on incognito session result and keeps both rows out of cross-channel history and digest', async () => {
    const userTime1 = new Date(NOW.getTime() - 20_000);
    const userTime2 = new Date(NOW.getTime() - 10_000);
    const assistantAnchorTime = new Date(NOW.getTime() - 5_000);

    // 1. Persist two triggering user rows (e.g. coalesced turn) BEFORE the session
    //    result arrives — carrying pre-existing metadata (isForwarded) that must survive.
    const u1 = await request(app)
      .post('/internal/conversation/user-message')
      .send({
        channelId: CHANNEL_ID,
        guildId: GUILD_ID,
        personalityId: PERSONALITY_ID,
        personaId: PERSONA_ID,
        content: 'Private note part 1',
        discordMessageId: '100000000000000001',
        messageMetadata: { isForwarded: true },
        messageTime: userTime1.toISOString(),
      });
    expect(u1.status).toBe(200);

    const u2 = await request(app).post('/internal/conversation/user-message').send({
      channelId: CHANNEL_ID,
      guildId: GUILD_ID,
      personalityId: PERSONALITY_ID,
      personaId: PERSONA_ID,
      content: 'Private note part 2',
      discordMessageId: '100000000000000002',
      messageTime: userTime2.toISOString(),
    });
    expect(u2.status).toBe(200);

    // 2. Persist the incognito session assistant reply with triggerMessageIds.
    const a1 = await request(app)
      .post('/internal/conversation/assistant-message')
      .send({
        channelId: CHANNEL_ID,
        guildId: GUILD_ID,
        personalityId: PERSONALITY_ID,
        personaId: PERSONA_ID,
        content: 'Understood, keeping this off the record.',
        chunkMessageIds: ['100000000000000003'],
        userMessageTime: assistantAnchorTime.toISOString(),
        incognito: true,
        incognitoKind: 'session',
        triggerMessageIds: ['100000000000000002', '100000000000000001'],
      });
    expect(a1.status).toBe(200);

    // 3. Verify both user rows received incognito metadata without losing existing fields.
    const rows = await prisma.conversationHistory.findMany({
      where: { channelId: CHANNEL_ID, personalityId: PERSONALITY_ID, personaId: PERSONA_ID },
      orderBy: { createdAt: 'asc' },
    });
    expect(rows).toHaveLength(3);
    expect(rows[0].messageMetadata).toEqual({
      isForwarded: true,
      incognito: true,
      incognitoKind: 'session',
    });
    expect(rows[1].messageMetadata).toEqual({
      incognito: true,
      incognitoKind: 'session',
    });
    expect(rows[2].messageMetadata).toEqual({
      incognito: true,
      incognitoKind: 'session',
    });

    // 4. Verify neither user rows nor assistant row appear in cross-channel history.
    const historyService = new ConversationHistoryService(prisma);
    const crossChannel = await historyService.getCrossChannelHistory(
      PERSONA_ID,
      PERSONALITY_ID,
      OTHER_CHANNEL_ID,
      50
    );
    expect(crossChannel).toEqual([]);

    // 5. Verify neither user rows nor assistant row trigger digest candidate selection.
    const digestCandidates = await selectDigestCandidatePairs(prisma, {
      personalitySlugs: [PERSONALITY_SLUG],
      everyone: false,
      onIds: [],
      offIds: [],
      promptVersion: 1,
      limit: 10,
      now: NOW,
    });
    expect(digestCandidates).toEqual([]);
  });

  it.each([
    { name: 'all on', usesPast: true },
    { name: 'without past only', usesPast: false },
  ])('turns a trigger row stored $name into no trace, keeping usesPast', async ({ usesPast }) => {
    const u1 = await request(app)
      .post('/internal/conversation/user-message')
      .send({
        channelId: CHANNEL_ID,
        guildId: GUILD_ID,
        personalityId: PERSONALITY_ID,
        personaId: PERSONA_ID,
        content: 'Recorded before the session began',
        discordMessageId: '100000000000000011',
        messageTime: new Date(NOW.getTime() - 10_000).toISOString(),
      });
    expect(u1.status).toBe(200);
    const stored = JSON.stringify({
      turnMode: { usesPast, leavesTrace: true, knowsYou: true },
      incognito: false,
    });
    await prisma.$executeRaw`UPDATE conversation_history SET message_metadata = ${stored}::jsonb`;

    const a1 = await request(app)
      .post('/internal/conversation/assistant-message')
      .send({
        channelId: CHANNEL_ID,
        guildId: GUILD_ID,
        personalityId: PERSONALITY_ID,
        personaId: PERSONA_ID,
        content: 'Off the record.',
        chunkMessageIds: ['100000000000000013'],
        userMessageTime: new Date(NOW.getTime() - 5_000).toISOString(),
        incognito: true,
        incognitoKind: 'session',
        triggerMessageIds: ['100000000000000011'],
      });
    expect(a1.status).toBe(200);

    const row = await prisma.conversationHistory.findFirstOrThrow({
      where: { role: 'user' },
      select: { messageMetadata: true },
    });
    expect(resolveStoredTurnMode(row.messageMetadata)).toEqual({
      usesPast,
      leavesTrace: false,
      knowsYou: true,
    });
  });
});
