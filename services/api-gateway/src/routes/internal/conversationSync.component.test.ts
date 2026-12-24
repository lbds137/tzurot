/**
 * Component test (PGLite) for POST /internal/conversation/sync: an HTTP snapshot in,
 * the stored rows and memories out. Only `fetch` is a fake; it answers for the
 * PluralKit message URL of ids the test names and throws on any other URL.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import type { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { MessageRole } from '@tzurot/common-types/constants/message';
import { PLURALKIT_APP_ID } from '@tzurot/common-types/constants/proxyBots';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import { ConversationHistoryService } from '@tzurot/conversation-history';
import { handleSyncConversation } from './conversationSync.js';
import { stubRouteResolvers } from '../../test/shared-route-test-utils.js';

const OWNER_ID = '6a1b0f66-1111-4000-8000-000000000001';
const PERSONA_ID = '6a1b0f66-1111-4000-8000-000000000002';
const PERSONALITY_ID = '6a1b0f66-1111-4000-8000-000000000003';
const MEMORY_ID = '6a1b0f66-1111-4000-8000-000000000004';
const CHANNEL_ID = '900000000000000001';
const TUPPERBOX_APP_ID = '431544605209788416';
const STORED_TEXT = 'lu: hello there';
/** Second 0 of the channel: an hour ago, so an unknown post is not young. */
const BASE = Date.now() - 60 * 60_000;

const at = (seconds: number) => new Date(BASE + seconds * 1000);
const idAt = (seconds: number) =>
  ((BigInt(at(seconds).getTime()) - 1420070400000n) << 22n).toString();
const ORIGINAL = idAt(0);
const COPY = idAt(1);

let pglite: PGlite;
let prisma: PrismaClient;
let app: express.Express;
let history: ConversationHistoryService;
/** The answer body per message id. */
const pluralKit = new Map<string, unknown>();
const fetchMock = vi.fn(async (url: string | URL | Request) => {
  for (const [id, body] of pluralKit) {
    if (url === `https://api.pluralkit.me/v2/messages/${id}`) {
      return new Response(JSON.stringify(body), { status: 200 });
    }
  }
  throw new Error('This test expects no request to that URL');
});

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
    VALUES (${PERSONALITY_ID}::uuid, 'SyncChar', 'sync-char', 'info', 'traits',
            ${OWNER_ID}::uuid, NOW())
  `;
  history = new ConversationHistoryService(prisma);
}, 30000);

beforeEach(async () => {
  // A new mount per test: the handler's service remembers settled answers.
  app = express();
  app.use(express.json());
  app.post(
    '/internal/conversation/sync',
    handleSyncConversation({ ...stubRouteResolvers(), prisma })
  );
  await prisma.memory.deleteMany();
  await prisma.conversationHistory.deleteMany();
  pluralKit.clear();
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

afterAll(async () => {
  await prisma.$disconnect();
  await pglite.close();
}, 30000);

async function addRow(role: MessageRole, seconds: number): Promise<void> {
  await history.addMessage({
    channelId: CHANNEL_ID,
    personalityId: PERSONALITY_ID,
    personaId: PERSONA_ID,
    role,
    content: STORED_TEXT,
    guildId: null,
    discordMessageId: idAt(seconds),
    timestamp: at(seconds),
  });
}

/** The user message at second 0 and the memory made from it. */
async function seedMessage(): Promise<void> {
  await addRow(MessageRole.User, 0);
  await prisma.memory.create({
    data: {
      id: MEMORY_ID,
      personaId: PERSONA_ID,
      personalityId: PERSONALITY_ID,
      content: 'a memory',
      senders: [],
      channelId: CHANNEL_ID,
      messageIds: [ORIGINAL],
    },
  });
}

interface WirePost {
  seconds: number;
  content?: string;
  foreignWebhook?: { applicationId?: string };
}

/** Post a snapshot from second -60 to second 600 that shows these messages between. */
async function syncSeeing(posts: WirePost[]): Promise<{ updated: number; deleted: number }> {
  const observedMessages = [{ seconds: -60 }, ...posts, { seconds: 600 }].map(
    ({ seconds, ...rest }: WirePost) => ({
      discordMessageId: idAt(seconds),
      content: 'hello there',
      createdAt: at(seconds).toISOString(),
      ...rest,
    })
  );
  const response = await request(app)
    .post('/internal/conversation/sync')
    .send({ channelId: CHANNEL_ID, personalityId: PERSONALITY_ID, observedMessages });
  expect(response.status).toBe(200);
  return response.body;
}

const storedRow = (discordId: string) =>
  prisma.conversationHistory.findFirstOrThrow({ where: { discordMessageId: { has: discordId } } });
const memoryVisibility = async () =>
  (await prisma.memory.findUniqueOrThrow({ where: { id: MEMORY_ID } })).visibility;

describe('POST /internal/conversation/sync (PGLite, PluralKit reposts)', () => {
  it.each([
    ['with the application id', { applicationId: PLURALKIT_APP_ID }],
    ['without an application id', {}],
  ])('keeps the row and memory of a reposted message, marked %s', async (_, foreignWebhook) => {
    await seedMessage();
    pluralKit.set(COPY, { id: COPY, original: ORIGINAL });

    const result = await syncSeeing([{ seconds: 1, foreignWebhook }]);

    expect(await storedRow(ORIGINAL)).toMatchObject({
      deletedAt: null,
      discordMessageId: [COPY, ORIGINAL],
      content: STORED_TEXT,
    });
    expect(await memoryVisibility()).toBe('normal');
    expect(result).toEqual({ updated: 0, deleted: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('forgets a message that was deleted and not reposted, without asking PluralKit', async () => {
    await seedMessage();

    expect(await syncSeeing([])).toEqual({ updated: 0, deleted: 1 });

    expect((await storedRow(ORIGINAL)).deletedAt).toBeInstanceOf(Date);
    expect(await memoryVisibility()).toBe('deleted');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not ask PluralKit about a missing character reply', async () => {
    await addRow(MessageRole.Assistant, 0);

    const post = { seconds: 1, foreignWebhook: { applicationId: PLURALKIT_APP_ID } };
    expect((await syncSeeing([post])).deleted).toBe(1);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not ask PluralKit about our own webhook post', async () => {
    await seedMessage();
    await addRow(MessageRole.Assistant, 1);

    // Marked foreign: Discord can leave the application id out of a webhook post.
    const ours = { seconds: 1, content: STORED_TEXT, foreignWebhook: {} };
    expect((await syncSeeing([ours])).deleted).toBe(1);

    expect(await memoryVisibility()).toBe('deleted');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not ask PluralKit about a TupperBox post, and forgets the message', async () => {
    await seedMessage();

    const tupper = { seconds: 1, foreignWebhook: { applicationId: TUPPERBOX_APP_ID } };
    expect((await syncSeeing([tupper])).deleted).toBe(1);

    expect((await storedRow(ORIGINAL)).deletedAt).toBeInstanceOf(Date);
    expect(await memoryVisibility()).toBe('deleted');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
