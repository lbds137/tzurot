/**
 * T10 real-chain component test (PGLite):
 * raw `MESSAGE_DELETE` packet -> `MessageDeleteReporter` batch ->
 * `handleReportDeletedMessages` -> `ConversationSyncService.applyLiveDeletes` ->
 * PGLite -> follow-up `handleSyncConversation` (`runSync`).
 *
 * Lives under `tests/e2e/` because `.dependency-cruiser.cjs` forbids
 * cross-service imports inside `services/`. Only the Discord client/channel and
 * PluralKit lookup are faked.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { Collection, Events, type Client, type Message } from 'discord.js';
import type { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { MessageRole } from '@tzurot/common-types/constants/message';
import {
  type ReportDeletedMessagesRequest,
  type ReportDeletedMessagesResponse,
} from '@tzurot/common-types/schemas/api/internal';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import { msToSnowflake } from '@tzurot/common-types/utils/snowflakeTime';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { ConversationHistoryService } from '../../packages/conversation-history/src/ConversationHistoryService.js';
import {
  createConversationSyncService,
  handleReportDeletedMessages,
  handleSyncConversation,
} from '../../services/api-gateway/src/routes/internal/conversationSync.js';
import type { RouteDeps } from '../../services/api-gateway/src/routes/routeDeps.js';
import {
  registerMessageDeleteReporter,
  type MessageDeleteReporterDeps,
} from '../../services/bot-client/src/services/MessageDeleteReporter.js';

const OWNER_ID = '8a1b0f66-1111-4000-8000-000000000001';
const PERSONA_ID = '8a1b0f66-1111-4000-8000-000000000002';
const PERSONALITY_ID = '8a1b0f66-1111-4000-8000-000000000003';
const MEMORY_ID = '8a1b0f66-1111-4000-8000-000000000004';
const CHANNEL_ID = '930000000000000001';

const BASE_MS = Date.now() - 60 * 60_000;
const at = (seconds: number): Date => new Date(BASE_MS + seconds * 1000);
const idAt = (seconds: number): string => String(msToSnowflake(BASE_MS + seconds * 1000));

interface HandlerResponse {
  status: number;
  body: unknown;
}

/** Invoke an Express RequestHandler directly and capture its status + JSON body. */
async function invokeHandler(
  handler: ReturnType<typeof handleReportDeletedMessages>,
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

describe('live message delete real chain (bot-client -> api-gateway -> PGLite)', () => {
  let pglite: PGlite;
  let prisma: PrismaClient;
  let history: ConversationHistoryService;
  let deleteHandler: ReturnType<typeof handleReportDeletedMessages>;
  let syncHandler: ReturnType<typeof handleSyncConversation>;

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) });
    await seedUserWithPersona(prisma, {
      userId: OWNER_ID,
      personaId: PERSONA_ID,
      discordId: '220000000000000042',
    });
    await prisma.$executeRaw`
      INSERT INTO personalities
        (id, name, slug, character_info, personality_traits, owner_id, updated_at)
      VALUES (${PERSONALITY_ID}::uuid, 'ChainChar', 'chain-char', 'info', 'traits',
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
    const deps: RouteDeps = {
      prisma,
      conversationSync,
      cascadeResolver: {} as RouteDeps['cascadeResolver'],
      llmConfigResolver: {} as RouteDeps['llmConfigResolver'],
    };
    deleteHandler = handleReportDeletedMessages(deps);
    syncHandler = handleSyncConversation(deps);
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  }, 30000);

  it('T10: raw MESSAGE_DELETE -> reporter batch -> gateway -> PGLite forgets row & memory, and follow-up sync is a no-op with partly deleted reply intact', async () => {
    const userMsgId = idAt(10);
    const chunk1 = idAt(20);
    const chunk2 = idAt(21);

    await history.addMessage({
      channelId: CHANNEL_ID,
      guildId: null,
      personalityId: PERSONALITY_ID,
      personaId: PERSONA_ID,
      role: MessageRole.User,
      content: 'delete via raw event',
      discordMessageId: [userMsgId],
      timestamp: at(10),
    });
    const userRow = await prisma.conversationHistory.findFirstOrThrow({
      where: { channelId: CHANNEL_ID, discordMessageId: { has: userMsgId } },
      select: { id: true },
    });
    await prisma.memory.create({
      data: {
        id: MEMORY_ID,
        personaId: PERSONA_ID,
        personalityId: PERSONALITY_ID,
        content: '{user}: delete via raw event\n{assistant}: noted',
        senders: [],
        channelId: CHANNEL_ID,
        messageIds: [userMsgId],
      },
    });
    await history.addMessage({
      channelId: CHANNEL_ID,
      guildId: null,
      personalityId: PERSONALITY_ID,
      personaId: PERSONA_ID,
      role: MessageRole.Assistant,
      content: 'chunk alpha\nchunk beta',
      discordMessageId: [chunk1, chunk2],
      timestamp: at(20),
    });
    const partialReply = await prisma.conversationHistory.findFirstOrThrow({
      where: { channelId: CHANNEL_ID, discordMessageId: { has: chunk1 } },
      select: { id: true },
    });

    // Fake Discord client with empty absence-evidence page for CHANNEL_ID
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
      channels: {
        cache: new Map([
          [
            CHANNEL_ID,
            {
              messages: {
                fetch: vi.fn().mockResolvedValue(new Collection<string, Message>()),
              },
            },
          ],
        ]),
        fetch: vi.fn(),
      },
    } as unknown as Client;

    // Route reporter calls straight into the real gateway route handler
    const reportViaHandler: NonNullable<
      MessageDeleteReporterDeps['reportDeletedMessages']
    > = async (input: ReportDeletedMessagesRequest) => {
      const res = await invokeHandler(deleteHandler, input);
      if (res.status >= 200 && res.status < 300) {
        return { ok: true, status: res.status, data: res.body as ReportDeletedMessagesResponse };
      }
      return { ok: false, kind: 'http', status: res.status, error: JSON.stringify(res.body) };
    };

    const reporter = registerMessageDeleteReporter(fakeClient, {
      reportDeletedMessages: reportViaHandler,
    });

    try {
      for (const fn of rawListeners) {
        fn({ t: 'MESSAGE_DELETE', d: { channel_id: CHANNEL_ID, id: userMsgId } });
        fn({ t: 'MESSAGE_DELETE', d: { channel_id: CHANNEL_ID, id: chunk1 } });
      }

      // Wait for real 1s batch flush + immediate evidence fetch (message is 1h old, waitMs = 0)
      await expect
        .poll(
          async () => {
            const row = await prisma.conversationHistory.findUnique({ where: { id: userRow.id } });
            return row?.deletedAt !== null;
          },
          { timeout: 5_000, interval: 50 }
        )
        .toBe(true);

      const mem = await prisma.memory.findUniqueOrThrow({ where: { id: MEMORY_ID } });
      expect(mem.visibility).toBe('deleted');

      const replyBeforeSync = await prisma.conversationHistory.findUniqueOrThrow({
        where: { id: partialReply.id },
      });
      expect(replyBeforeSync.deletedAt).toBeNull();
      expect(replyBeforeSync.messageMetadata).toEqual({ deletedMessageIds: [chunk1] });

      // Follow-up opportunistic sync sees chunk2 (userMsgId and chunk1 absent)
      const syncRes = await invokeHandler(syncHandler, {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        observedMessages: [
          { discordMessageId: idAt(0), content: 'earlier', createdAt: at(0).toISOString() },
          { discordMessageId: chunk2, content: 'chunk beta', createdAt: at(21).toISOString() },
          { discordMessageId: idAt(30), content: 'later', createdAt: at(30).toISOString() },
        ],
      });

      expect(syncRes.status).toBe(200);
      expect(syncRes.body).toEqual({ updated: 0, deleted: 0 });

      const replyAfterSync = await prisma.conversationHistory.findUniqueOrThrow({
        where: { id: partialReply.id },
      });
      expect(replyAfterSync.deletedAt).toBeNull();
      expect(replyAfterSync.content).toBe('chunk alpha\nchunk beta');
    } finally {
      reporter.stop();
    }
  });
});
