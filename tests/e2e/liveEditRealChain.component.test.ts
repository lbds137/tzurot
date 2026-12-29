/**
 * T10 real-chain component test (PGLite):
 * raw `MESSAGE_UPDATE` packet -> `MessageEditReporter` batch ->
 * `handleReportEditedMessages` -> `ConversationSyncService.applyLiveEdits` ->
 * PGLite -> follow-up `handleSyncConversation` (`runSync`).
 *
 * Lives under `tests/e2e/` because `.dependency-cruiser.cjs` forbids
 * cross-service imports inside `services/`. Only the Discord client and
 * PluralKit lookup are faked.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { Events, type Client } from 'discord.js';
import type { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { MessageRole } from '@tzurot/common-types/constants/message';
import { ADMIN_SETTINGS_SINGLETON_ID } from '@tzurot/common-types/schemas/api/adminSettings';
import {
  type ReportEditedMessagesRequest,
  type ReportEditedMessagesResponse,
} from '@tzurot/common-types/schemas/api/internal';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import {
  SystemSettingsService,
  registerSystemSettings,
  resetSystemSettingsRegistration,
} from '@tzurot/common-types/services/SystemSettingsService';
import { msToSnowflake } from '@tzurot/common-types/utils/snowflakeTime';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { ConversationHistoryService } from '../../packages/conversation-history/src/ConversationHistoryService.js';
import {
  createConversationSyncService,
  handleReportEditedMessages,
  handleSyncConversation,
} from '../../services/api-gateway/src/routes/internal/conversationSync.js';
import type { RouteDeps } from '../../services/api-gateway/src/routes/routeDeps.js';
import {
  registerMessageEditReporter,
  type MessageEditReporterDeps,
} from '../../services/bot-client/src/services/MessageEditReporter.js';

const OWNER_ID = '8b1b0f66-1111-4000-8000-000000000001';
const PERSONA_ID = '8b1b0f66-1111-4000-8000-000000000002';
const PERSONALITY_A = '8b1b0f66-1111-4000-8000-000000000003';
const PERSONALITY_B = '8b1b0f66-1111-4000-8000-000000000004';
const MEM_A = '8b1b0f66-1111-4000-8000-000000000011';
const MEM_B = '8b1b0f66-1111-4000-8000-000000000012';
const PENDING_A = '8b1b0f66-1111-4000-8000-000000000021';
const FACT_A_ACTIVE = '8b1b0f66-1111-4000-8000-000000000031';
const FACT_A_LOCKED = '8b1b0f66-1111-4000-8000-000000000032';
const DIGEST_A = '8b1b0f66-1111-4000-8000-000000000041';
const CHANNEL_ID = '960000000000000001';

const BASE_MS = Date.now() - 60 * 60_000;
const at = (seconds: number): Date => new Date(BASE_MS + seconds * 1000);
const idAt = (seconds: number): string => String(msToSnowflake(BASE_MS + seconds * 1000));

interface HandlerResponse {
  status: number;
  body: unknown;
}

/** Invoke an Express RequestHandler directly and capture its status + JSON body. */
async function invokeHandler(
  handler: ReturnType<typeof handleReportEditedMessages>,
  body: unknown
): Promise<HandlerResponse> {
  let statusCode = 200;
  let responseBody: unknown;
  const req = { body, params: {}, query: {}, headers: {} };
  let nextErr: unknown;
  await new Promise<void>(resolve => {
    const res = {
      status(code: number) {
        statusCode = code;
        return res;
      },
      json(payload: unknown) {
        responseBody = payload;
        resolve();
        return res;
      },
    };
    const next = (err?: unknown): void => {
      nextErr = err;
      resolve();
    };
    try {
      handler(req as never, res as never, next as never);
    } catch (err) {
      nextErr = err;
      resolve();
    }
  });
  if (nextErr !== undefined) {
    throw nextErr;
  }
  return { status: statusCode, body: responseBody };
}

describe('live message edit real chain (bot-client -> api-gateway -> PGLite)', () => {
  let pglite: PGlite;
  let prisma: PrismaClient;
  let history: ConversationHistoryService;
  let editHandler: ReturnType<typeof handleReportEditedMessages>;
  let syncHandler: ReturnType<typeof handleSyncConversation>;
  const factQueueAddMock = vi.fn().mockResolvedValue({ id: 'enqueued-job' });
  const mockFactExtractionQueue = { add: factQueueAddMock } as unknown as Parameters<
    typeof createConversationSyncService
  >[1];

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) });
    await seedUserWithPersona(prisma, {
      userId: OWNER_ID,
      personaId: PERSONA_ID,
      discordId: '250000000000000042',
    });
    await prisma.$executeRaw`
      INSERT INTO personalities
        (id, name, slug, character_info, personality_traits, owner_id, updated_at)
      VALUES
        (${PERSONALITY_A}::uuid, 'EditChainA', 'edit-chain-a', 'info', 'traits', ${OWNER_ID}::uuid, NOW()),
        (${PERSONALITY_B}::uuid, 'EditChainB', 'edit-chain-b', 'info', 'traits', ${OWNER_ID}::uuid, NOW())
    `;
    history = new ConversationHistoryService(prisma);
  }, 30000);

  beforeEach(async () => {
    factQueueAddMock.mockClear();
    resetSystemSettingsRegistration();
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
    const deps: RouteDeps = {
      prisma,
      conversationSync,
      factExtractionQueue: mockFactExtractionQueue,
      cascadeResolver: {} as RouteDeps['cascadeResolver'],
      llmConfigResolver: {} as RouteDeps['llmConfigResolver'],
    };
    editHandler = handleReportEditedMessages(deps);
    syncHandler = handleSyncConversation(deps);
  });

  afterAll(async () => {
    resetSystemSettingsRegistration();
    await prisma.$disconnect();
    await pglite.close();
  }, 30000);

  it('T10: raw MESSAGE_UPDATE -> reporter batch (last-wins) -> gateway -> PGLite updates both personalities and leaves deleted/assistant rows untouched', async () => {
    const userMsgId = idAt(10);
    const deletedMsgId = idAt(15);
    const assistantMsgId = idAt(20);

    for (const personalityId of [PERSONALITY_A, PERSONALITY_B]) {
      await history.addMessage({
        channelId: CHANNEL_ID,
        guildId: null,
        personalityId,
        personaId: PERSONA_ID,
        role: MessageRole.User,
        content: 'original user text',
        discordMessageId: [userMsgId],
        timestamp: at(10),
      });
    }
    const rowA = await prisma.conversationHistory.findFirstOrThrow({
      where: {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_A,
        discordMessageId: { has: userMsgId },
      },
    });
    const rowB = await prisma.conversationHistory.findFirstOrThrow({
      where: {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_B,
        discordMessageId: { has: userMsgId },
      },
    });

    await history.addMessage({
      channelId: CHANNEL_ID,
      guildId: null,
      personalityId: PERSONALITY_A,
      personaId: PERSONA_ID,
      role: MessageRole.User,
      content: 'forgotten user text',
      discordMessageId: [deletedMsgId],
      timestamp: at(15),
    });
    const deletedRow = await prisma.conversationHistory.findFirstOrThrow({
      where: { channelId: CHANNEL_ID, discordMessageId: { has: deletedMsgId } },
    });
    await prisma.conversationHistory.update({
      where: { id: deletedRow.id },
      data: { deletedAt: new Date() },
    });

    await history.addMessage({
      channelId: CHANNEL_ID,
      guildId: null,
      personalityId: PERSONALITY_A,
      personaId: PERSONA_ID,
      role: MessageRole.Assistant,
      content: 'original assistant reply',
      discordMessageId: [assistantMsgId],
      timestamp: at(20),
    });
    const assistantRow = await prisma.conversationHistory.findFirstOrThrow({
      where: { channelId: CHANNEL_ID, discordMessageId: { has: assistantMsgId } },
    });

    await prisma.pendingMemory.create({
      data: {
        id: PENDING_A,
        personaId: PERSONA_ID,
        personalityId: PERSONALITY_A,
        text: '{user}: original user text\n{assistant}: reply a',
        metadata: { messageIds: [userMsgId] },
      },
    });
    await prisma.memory.createMany({
      data: [
        {
          id: MEM_A,
          personaId: PERSONA_ID,
          personalityId: PERSONALITY_A,
          content: '{user}: original user text\n{assistant}: reply a',
          senders: [],
          channelId: CHANNEL_ID,
          messageIds: [userMsgId],
          factsExtractedAt: new Date('2026-01-01T00:00:00Z'),
        },
        {
          id: MEM_B,
          personaId: PERSONA_ID,
          personalityId: PERSONALITY_B,
          content: '{user}: original user text\n{assistant}: reply b',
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

    const rawListeners = new Set<(packet: unknown) => void>();
    const fakeClient = {
      on: (event: string, fn: (packet: unknown) => void) => {
        if (event === (Events.Raw as string)) {
          rawListeners.add(fn);
        }
      },
      off: (event: string, fn: (packet: unknown) => void) => {
        if (event === (Events.Raw as string)) {
          rawListeners.delete(fn);
        }
      },
    } as unknown as Client;

    const reportViaHandler: NonNullable<MessageEditReporterDeps['reportEditedMessages']> = async (
      input: ReportEditedMessagesRequest
    ) => {
      const res = await invokeHandler(editHandler, input);
      if (res.status >= 200 && res.status < 300) {
        return { ok: true, status: res.status, data: res.body as ReportEditedMessagesResponse };
      }
      return { ok: false, kind: 'http', status: res.status, error: JSON.stringify(res.body) };
    };

    const reporter = registerMessageEditReporter(fakeClient, {
      reportEditedMessages: reportViaHandler,
    });

    try {
      const editedAt = new Date().toISOString();
      for (const fn of rawListeners) {
        // Two edits in one batch window -> last content wins.
        fn({
          t: 'MESSAGE_UPDATE',
          d: {
            channel_id: CHANNEL_ID,
            id: userMsgId,
            content: 'intermediate draft',
            edited_timestamp: editedAt,
            author: { id: '250000000000000042', bot: false },
          },
        });
        fn({
          t: 'MESSAGE_UPDATE',
          d: {
            channel_id: CHANNEL_ID,
            id: userMsgId,
            content: 'edited via raw event',
            edited_timestamp: editedAt,
            author: { id: '250000000000000042', bot: false },
          },
        });
        // Edit on a soft-deleted user row -> must be ignored.
        fn({
          t: 'MESSAGE_UPDATE',
          d: {
            channel_id: CHANNEL_ID,
            id: deletedMsgId,
            content: 'must stay forgotten',
            edited_timestamp: editedAt,
            author: { id: '250000000000000042', bot: false },
          },
        });
        // Webhook edit on an assistant row -> must be ignored.
        fn({
          t: 'MESSAGE_UPDATE',
          d: {
            channel_id: CHANNEL_ID,
            id: assistantMsgId,
            content: 'must stay original reply',
            edited_timestamp: editedAt,
            webhook_id: '999999999999999999',
          },
        });
      }

      await expect
        .poll(
          async () => {
            const [a, b] = await Promise.all([
              prisma.conversationHistory.findUnique({ where: { id: rowA.id } }),
              prisma.conversationHistory.findUnique({ where: { id: rowB.id } }),
            ]);
            return a?.content === 'edited via raw event' && b?.content === 'edited via raw event';
          },
          { timeout: 5_000, interval: 50 }
        )
        .toBe(true);

      expect(
        (await prisma.pendingMemory.findUniqueOrThrow({ where: { id: PENDING_A } })).text
      ).toBe('{user}: edited via raw event\n{assistant}: reply a');
      expect((await prisma.memory.findUniqueOrThrow({ where: { id: MEM_A } })).content).toBe(
        '{user}: edited via raw event\n{assistant}: reply a'
      );
      expect((await prisma.memory.findUniqueOrThrow({ where: { id: MEM_B } })).content).toBe(
        '{user}: edited via raw event\n{assistant}: reply b'
      );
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

      expect(
        (await prisma.conversationHistory.findUniqueOrThrow({ where: { id: deletedRow.id } }))
          .content
      ).toBe('forgotten user text');
      expect(
        (await prisma.conversationHistory.findUniqueOrThrow({ where: { id: assistantRow.id } }))
          .content
      ).toBe('original assistant reply');

      for (const personalityId of [PERSONALITY_A, PERSONALITY_B]) {
        const syncRes = await invokeHandler(syncHandler, {
          channelId: CHANNEL_ID,
          personalityId,
          observedMessages: [
            {
              discordMessageId: userMsgId,
              content: 'edited via raw event',
              createdAt: at(10).toISOString(),
            },
          ],
        });
        expect(syncRes.status).toBe(200);
        expect(syncRes.body).toEqual({ updated: 0, deleted: 0 });
      }
    } finally {
      reporter.stop();
    }
  });
});
