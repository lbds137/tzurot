/**
 * Component test (PGLite) for POST /api/internal/conversation/messages-deleted
 * sharing one `ConversationSyncService` with POST /api/internal/conversation/sync:
 * verifies live deletion forgets rows & memories, follow-up sync finds nothing
 * more to do, edits are never applied from a delete page, and a partly deleted
 * multi-chunk reply keeps its original text across a follow-up sync.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import type { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { MessageRole } from '@tzurot/common-types/constants/message';
import { PROXY_REPOST } from '@tzurot/common-types/constants/timing';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import { msToSnowflake } from '@tzurot/common-types/utils/snowflakeTime';
import { ConversationHistoryService } from '@tzurot/conversation-history';
import {
  createConversationSyncService,
  handleReportDeletedMessages,
  handleSyncConversation,
} from './conversationSync.js';
import { stubRouteResolvers } from '../../test/shared-route-test-utils.js';

const OWNER_ID = '7a1b0f66-1111-4000-8000-000000000001';
const PERSONA_ID = '7a1b0f66-1111-4000-8000-000000000002';
const PERSONALITY_ID = '7a1b0f66-1111-4000-8000-000000000003';
const MEMORY_ID = '7a1b0f66-1111-4000-8000-000000000004';
const CHANNEL_ID = '920000000000000001';

const BASE_MS = Date.now() - 60 * 60_000;
const at = (seconds: number): Date => new Date(BASE_MS + seconds * 1000);
const idAt = (seconds: number): string => String(msToSnowflake(BASE_MS + seconds * 1000));

describe('POST /api/internal/conversation/messages-deleted (PGLite component)', () => {
  let pglite: PGlite;
  let prisma: PrismaClient;
  let history: ConversationHistoryService;
  let app: express.Express;

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) });
    await seedUserWithPersona(prisma, {
      userId: OWNER_ID,
      personaId: PERSONA_ID,
      discordId: '210000000000000042',
    });
    await prisma.$executeRaw`
      INSERT INTO personalities
        (id, name, slug, character_info, personality_traits, owner_id, updated_at)
      VALUES (${PERSONALITY_ID}::uuid, 'LiveDeleteChar', 'live-delete-char', 'info', 'traits',
              ${OWNER_ID}::uuid, NOW())
    `;
    history = new ConversationHistoryService(prisma);
  }, 30000);

  beforeEach(async () => {
    await prisma.pendingMemory.deleteMany();
    await prisma.memory.deleteMany();
    await prisma.conversationHistory.deleteMany();

    const conversationSync = createConversationSyncService(prisma, undefined, () =>
      Promise.resolve({ kind: 'not-found' })
    );
    const deps = { ...stubRouteResolvers(), prisma, conversationSync };
    app = express();
    app.use(express.json());
    app.post('/api/internal/conversation/messages-deleted', handleReportDeletedMessages(deps));
    app.post('/api/internal/conversation/sync', handleSyncConversation(deps));
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  }, 30000);

  it('T10: forgets row & memory via live delete, leaves nothing for follow-up sync, and preserves partly deleted reply text', async () => {
    const userId = idAt(10);
    const chunk1 = idAt(20);
    const chunk2 = idAt(21);
    const survivingId = idAt(30);

    await history.addMessage({
      channelId: CHANNEL_ID,
      guildId: null,
      personalityId: PERSONALITY_ID,
      personaId: PERSONA_ID,
      role: MessageRole.User,
      content: 'hello to delete',
      discordMessageId: [userId],
      timestamp: at(10),
    });
    await prisma.memory.create({
      data: {
        id: MEMORY_ID,
        personaId: PERSONA_ID,
        personalityId: PERSONALITY_ID,
        content: '{user}: hello to delete\n{assistant}: bye',
        senders: [],
        channelId: CHANNEL_ID,
        messageIds: [userId],
      },
    });
    await history.addMessage({
      channelId: CHANNEL_ID,
      guildId: null,
      personalityId: PERSONALITY_ID,
      personaId: PERSONA_ID,
      role: MessageRole.Assistant,
      content: 'part one\npart two',
      discordMessageId: [chunk1, chunk2],
      timestamp: at(20),
    });
    const chunkedReply = await prisma.conversationHistory.findFirstOrThrow({
      where: { channelId: CHANNEL_ID, discordMessageId: { has: chunk1 } },
      select: { id: true },
    });
    await history.addMessage({
      channelId: CHANNEL_ID,
      guildId: null,
      personalityId: PERSONALITY_ID,
      personaId: PERSONA_ID,
      role: MessageRole.User,
      content: 'original surviving text',
      discordMessageId: [survivingId],
      timestamp: at(30),
    });
    const surviving = await prisma.conversationHistory.findFirstOrThrow({
      where: { channelId: CHANNEL_ID, discordMessageId: { has: survivingId } },
      select: { id: true },
    });

    // Step 1: initial live-delete report for user message + first chunk of reply
    const firstRes = await request(app)
      .post('/api/internal/conversation/messages-deleted')
      .send({ channelId: CHANNEL_ID, deletedMessageIds: [userId, chunk1] });
    expect(firstRes.status).toBe(200);
    expect(firstRes.body).toEqual({
      forgotten: 0,
      needsEvidence: [userId],
      deferred: [chunk1],
      unmatched: [],
    });

    // Step 2: send absence evidence (no content field) covering userId
    const observedBefore = String(
      msToSnowflake(BASE_MS + 10_000 + PROXY_REPOST.REPOST_WINDOW_MS + 1)
    );
    const secondRes = await request(app)
      .post('/api/internal/conversation/messages-deleted')
      .send({
        channelId: CHANNEL_ID,
        deletedMessageIds: [userId],
        evidence: {
          observedBefore,
          complete: true,
          messages: [{ discordMessageId: survivingId }],
        },
      });
    expect(secondRes.status).toBe(200);
    expect(secondRes.body).toEqual({
      forgotten: 1,
      needsEvidence: [],
      deferred: [],
      unmatched: [],
    });

    const mem = await prisma.memory.findUniqueOrThrow({ where: { id: MEMORY_ID } });
    expect(mem.visibility).toBe('deleted');

    // Surviving row's content was never modified by the delete page
    const survivingRow = await prisma.conversationHistory.findUniqueOrThrow({
      where: { id: surviving.id },
    });
    expect(survivingRow.content).toBe('original surviving text');

    // Step 3: follow-up opportunistic sync sees chunk2 and survivingId (userId and chunk1 absent)
    const syncRes = await request(app)
      .post('/api/internal/conversation/sync')
      .send({
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        observedMessages: [
          { discordMessageId: idAt(0), content: 'anchor', createdAt: at(0).toISOString() },
          { discordMessageId: chunk2, content: 'part two', createdAt: at(21).toISOString() },
          {
            discordMessageId: survivingId,
            content: 'original surviving text',
            createdAt: at(30).toISOString(),
          },
        ],
      });
    expect(syncRes.status).toBe(200);
    expect(syncRes.body).toEqual({ updated: 0, deleted: 0 });

    // Partly deleted reply stays live and keeps its original full text
    const replyAfter = await prisma.conversationHistory.findUniqueOrThrow({
      where: { id: chunkedReply.id },
    });
    expect(replyAfter.deletedAt).toBeNull();
    expect(replyAfter.content).toBe('part one\npart two');
    expect(replyAfter.messageMetadata).toEqual({ deletedMessageIds: [chunk1] });
  });
});
