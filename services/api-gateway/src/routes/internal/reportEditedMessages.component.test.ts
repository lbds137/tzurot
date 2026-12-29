/**
 * Component test (PGLite) for POST /api/internal/conversation/messages-edited
 * sharing one `ConversationSyncService` with POST /api/internal/conversation/sync.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import type { Queue } from 'bullmq';
import type { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { MessageRole } from '@tzurot/common-types/constants/message';
import { JobType } from '@tzurot/common-types/constants/queue';
import { ADMIN_SETTINGS_SINGLETON_ID } from '@tzurot/common-types/schemas/api/adminSettings';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import {
  SystemSettingsService,
  registerSystemSettings,
  resetSystemSettingsRegistration,
} from '@tzurot/common-types/services/SystemSettingsService';
import { msToSnowflake } from '@tzurot/common-types/utils/snowflakeTime';
import { ConversationHistoryService } from '@tzurot/conversation-history';
import {
  createConversationSyncService,
  handleReportEditedMessages,
  handleSyncConversation,
} from './conversationSync.js';
import { stubRouteResolvers } from '../../test/shared-route-test-utils.js';

const OWNER_ID = '7b1b0f66-1111-4000-8000-000000000001';
const PERSONA_ID = '7b1b0f66-1111-4000-8000-000000000002';
const PERSONALITY_A = '7b1b0f66-1111-4000-8000-000000000003';
const PERSONALITY_B = '7b1b0f66-1111-4000-8000-000000000004';
const MEM_A = '7b1b0f66-1111-4000-8000-000000000011';
const MEM_B = '7b1b0f66-1111-4000-8000-000000000012';
const PENDING_A = '7b1b0f66-1111-4000-8000-000000000021';
const FACT_A_ACTIVE = '7b1b0f66-1111-4000-8000-000000000031';
const FACT_A_LOCKED = '7b1b0f66-1111-4000-8000-000000000032';
const DIGEST_A = '7b1b0f66-1111-4000-8000-000000000041';
const CHANNEL_ID = '950000000000000001';

const BASE_MS = Date.now() - 60 * 60_000;
const at = (seconds: number): Date => new Date(BASE_MS + seconds * 1000);
const idAt = (seconds: number): string => String(msToSnowflake(BASE_MS + seconds * 1000));

describe('POST /api/internal/conversation/messages-edited (PGLite component)', () => {
  let pglite: PGlite;
  let prisma: PrismaClient;
  let history: ConversationHistoryService;
  let app: express.Express;
  const factQueueAddMock = vi.fn().mockResolvedValue({ id: 'enqueued-job' });
  const mockFactExtractionQueue = { add: factQueueAddMock } as unknown as Queue;

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) });
    await seedUserWithPersona(prisma, {
      userId: OWNER_ID,
      personaId: PERSONA_ID,
      discordId: '240000000000000042',
    });
    await prisma.$executeRaw`
      INSERT INTO personalities
        (id, name, slug, character_info, personality_traits, owner_id, updated_at)
      VALUES
        (${PERSONALITY_A}::uuid, 'LiveEditA', 'live-edit-a', 'info', 'traits', ${OWNER_ID}::uuid, NOW()),
        (${PERSONALITY_B}::uuid, 'LiveEditB', 'live-edit-b', 'info', 'traits', ${OWNER_ID}::uuid, NOW())
    `;
    history = new ConversationHistoryService(prisma);
  }, 30000);

  beforeEach(async () => {
    factQueueAddMock.mockClear();
    await prisma.personaPersonalityDigest.deleteMany();
    await prisma.memoryFact.deleteMany();
    await prisma.pendingMemory.deleteMany();
    await prisma.memory.deleteMany();
    await prisma.conversationHistory.deleteMany();
    await prisma.adminSettings.upsert({
      where: { id: ADMIN_SETTINGS_SINGLETON_ID },
      create: {
        id: ADMIN_SETTINGS_SINGLETON_ID,
        systemSettings: { extractionEnabled: true },
      },
      update: {
        systemSettings: { extractionEnabled: true },
      },
    });
    const settings = new SystemSettingsService(prisma);
    await settings.prime();
    registerSystemSettings(settings);

    const conversationSync = createConversationSyncService(prisma, mockFactExtractionQueue, () =>
      Promise.resolve({ kind: 'not-found' })
    );
    const deps = {
      ...stubRouteResolvers(),
      prisma,
      factExtractionQueue: mockFactExtractionQueue,
      conversationSync,
    };
    app = express();
    app.use(express.json());
    app.post('/api/internal/conversation/messages-edited', handleReportEditedMessages(deps));
    app.post('/api/internal/conversation/sync', handleSyncConversation(deps));
  });

  afterEach(() => {
    resetSystemSettingsRegistration();
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  }, 30000);

  it('propagates a live user edit across two personalities and leaves follow-up sync as a no-op', async () => {
    const userMsgId = idAt(10);
    for (const personalityId of [PERSONALITY_A, PERSONALITY_B]) {
      await history.addMessage({
        channelId: CHANNEL_ID,
        guildId: null,
        personalityId,
        personaId: PERSONA_ID,
        role: MessageRole.User,
        content: 'before edit',
        discordMessageId: [userMsgId],
        timestamp: at(10),
      });
    }
    const rowA = await prisma.conversationHistory.findFirstOrThrow({
      where: { personalityId: PERSONALITY_A },
    });
    await prisma.pendingMemory.create({
      data: {
        id: PENDING_A,
        personaId: PERSONA_ID,
        personalityId: PERSONALITY_A,
        text: '{user}: before edit\n{assistant}: reply a',
        metadata: { messageIds: [userMsgId] },
      },
    });
    await prisma.memory.createMany({
      data: [
        {
          id: MEM_A,
          personaId: PERSONA_ID,
          personalityId: PERSONALITY_A,
          content: '{user}: before edit\n{assistant}: reply a',
          senders: [],
          channelId: CHANNEL_ID,
          messageIds: [userMsgId],
          assistantSummary: 'old summary',
          summaryStatus: 'done',
          factsExtractedAt: new Date('2026-01-01T00:00:00Z'),
        },
        {
          id: MEM_B,
          personaId: PERSONA_ID,
          personalityId: PERSONALITY_B,
          content: '{user}: before edit\n{assistant}: reply b',
          senders: [],
          channelId: CHANNEL_ID,
          messageIds: [userMsgId],
        },
      ],
    });
    await prisma.memoryFact.createMany({
      data: [
        {
          id: FACT_A_ACTIVE,
          personalityId: PERSONALITY_A,
          personaId: PERSONA_ID,
          statement: 'active fact',
          tier: 'observed',
          isLocked: false,
          sourceMemoryIds: [MEM_A],
        },
        {
          id: FACT_A_LOCKED,
          personalityId: PERSONALITY_A,
          personaId: PERSONA_ID,
          statement: 'locked fact',
          tier: 'observed',
          isLocked: true,
          sourceMemoryIds: [MEM_A],
        },
      ],
    });
    await prisma.personaPersonalityDigest.create({
      data: {
        id: DIGEST_A,
        personaId: PERSONA_ID,
        personalityId: PERSONALITY_A,
        digestText: 'recap a',
        digestStatus: 'done',
        sourceRowIds: [rowA.id],
      },
    });

    const editRes = await request(app)
      .post('/api/internal/conversation/messages-edited')
      .send({
        channelId: CHANNEL_ID,
        edits: [{ discordMessageId: userMsgId, content: 'after edit' }],
      });

    expect(editRes.status).toBe(200);
    expect(editRes.body).toEqual({ updated: 2, unmatched: [] });

    const pending = await prisma.pendingMemory.findUniqueOrThrow({ where: { id: PENDING_A } });
    expect(pending.text).toBe('{user}: after edit\n{assistant}: reply a');

    const memA = await prisma.memory.findUniqueOrThrow({ where: { id: MEM_A } });
    expect(memA.content).toBe('{user}: after edit\n{assistant}: reply a');
    expect(memA.assistantSummary).toBeNull();
    expect(memA.summaryStatus).toBeNull();
    expect(memA.factsExtractedAt).toBeNull();

    const memB = await prisma.memory.findUniqueOrThrow({ where: { id: MEM_B } });
    expect(memB.content).toBe('{user}: after edit\n{assistant}: reply b');

    expect(
      (await prisma.memoryFact.findUniqueOrThrow({ where: { id: FACT_A_ACTIVE } })).visibility
    ).toBe('deleted');
    expect(
      (await prisma.memoryFact.findUniqueOrThrow({ where: { id: FACT_A_LOCKED } })).visibility
    ).toBe('normal');
    expect(
      (await prisma.personaPersonalityDigest.findUniqueOrThrow({ where: { id: DIGEST_A } }))
        .digestText
    ).toBeNull();

    expect(factQueueAddMock).toHaveBeenCalledTimes(1);
    expect(factQueueAddMock.mock.calls[0]?.[0]).toBe(JobType.FactExtraction);
    expect(factQueueAddMock.mock.calls[0]?.[1]).toMatchObject({
      channelId: CHANNEL_ID,
      personalityId: PERSONALITY_A,
      sourceMemoryIds: [MEM_A],
    });

    for (const personalityId of [PERSONALITY_A, PERSONALITY_B]) {
      const syncRes = await request(app)
        .post('/api/internal/conversation/sync')
        .send({
          channelId: CHANNEL_ID,
          personalityId,
          observedMessages: [
            {
              discordMessageId: userMsgId,
              content: 'after edit',
              createdAt: at(10).toISOString(),
            },
          ],
        });
      expect(syncRes.status).toBe(200);
      expect(syncRes.body).toEqual({ updated: 0, deleted: 0 });
    }
  });
});
