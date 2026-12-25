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
import type { Queue } from 'bullmq';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { MessageRole } from '@tzurot/common-types/constants/message';
import { PLURALKIT_APP_ID } from '@tzurot/common-types/constants/proxyBots';
import { FACT_EXTRACTION_RETENTION, JobType } from '@tzurot/common-types/constants/queue';
import { ADMIN_SETTINGS_SINGLETON_ID } from '@tzurot/common-types/schemas/api/adminSettings';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import {
  SystemSettingsService,
  registerSystemSettings,
  resetSystemSettingsRegistration,
} from '@tzurot/common-types/services/SystemSettingsService';
import { ConversationHistoryService } from '@tzurot/conversation-history';
import { createConversationSyncService, handleSyncConversation } from './conversationSync.js';
import { writeMemoryContentIfUnlocked } from '../user/memorySingle.js';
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
const factQueueAddMock = vi.fn().mockResolvedValue({ id: 'enqueued-job' });
const mockFactExtractionQueue = { add: factQueueAddMock } as unknown as Queue;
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
    handleSyncConversation({
      ...stubRouteResolvers(),
      prisma,
      factExtractionQueue: mockFactExtractionQueue,
      conversationSync: createConversationSyncService(prisma, mockFactExtractionQueue),
    })
  );
  await prisma.memoryFact.deleteMany();
  await prisma.pendingMemory.deleteMany();
  await prisma.memory.deleteMany();
  await prisma.conversationHistory.deleteMany();
  await prisma.adminSettings.deleteMany();
  pluralKit.clear();
  fetchMock.mockClear();
  factQueueAddMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  resetSystemSettingsRegistration();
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

describe('POST /internal/conversation/sync (PGLite, user edit propagation)', () => {
  const PENDING_ID = '6a1b0f66-1111-4000-8000-000000000010';
  const FACT_ACTIVE_ID = '6a1b0f66-1111-4000-8000-000000000011';
  const FACT_LOCKED_ID = '6a1b0f66-1111-4000-8000-000000000012';
  const FACT_CORRECTED_ID = '6a1b0f66-1111-4000-8000-000000000013';

  async function setExtractionEnabled(enabled: boolean): Promise<void> {
    await prisma.adminSettings.upsert({
      where: { id: ADMIN_SETTINGS_SINGLETON_ID },
      create: {
        id: ADMIN_SETTINGS_SINGLETON_ID,
        systemSettings: { extractionEnabled: enabled },
      },
      update: {
        systemSettings: { extractionEnabled: enabled },
      },
    });
    const settings = new SystemSettingsService(prisma);
    await settings.prime();
    registerSystemSettings(settings);
  }

  async function seedEditableTurn(options: { isLocked?: boolean } = {}): Promise<void> {
    await addRow(MessageRole.User, 0);
    await prisma.pendingMemory.create({
      data: {
        id: PENDING_ID,
        personaId: PERSONA_ID,
        personalityId: PERSONALITY_ID,
        text: `{user}: ${STORED_TEXT}\n{assistant}: hi back`,
        metadata: { messageIds: [ORIGINAL] },
      },
    });
    await prisma.memory.create({
      data: {
        id: MEMORY_ID,
        personaId: PERSONA_ID,
        personalityId: PERSONALITY_ID,
        content: `{user}: ${STORED_TEXT}\n\n[Referenced content: prior msg]\n{assistant}: hi back`,
        senders: [],
        channelId: CHANNEL_ID,
        messageIds: [ORIGINAL],
        isLocked: options.isLocked ?? false,
        assistantSummary: 'Old neutral summary',
        summaryStatus: 'done',
        summaryAttempts: 2,
        summaryModel: 'test-model',
        summaryPromptVersion: 1,
        sourceContentHash: 'abc123',
        summaryRequestedAt: new Date('2026-01-01T00:00:00Z'),
        summaryCompletedAt: new Date('2026-01-01T00:01:00Z'),
        summaryLastError: 'none',
        factsExtractedAt: new Date('2026-01-01T00:02:00Z'),
      },
    });
    await prisma.memoryFact.createMany({
      data: [
        {
          id: FACT_ACTIVE_ID,
          personalityId: PERSONALITY_ID,
          personaId: PERSONA_ID,
          statement: 'Active observed fact',
          tier: 'observed',
          isLocked: false,
          sourceMemoryIds: [MEMORY_ID],
        },
        {
          id: FACT_LOCKED_ID,
          personalityId: PERSONALITY_ID,
          personaId: PERSONA_ID,
          statement: 'Locked fact',
          tier: 'observed',
          isLocked: true,
          sourceMemoryIds: [MEMORY_ID],
        },
        {
          id: FACT_CORRECTED_ID,
          personalityId: PERSONALITY_ID,
          personaId: PERSONA_ID,
          statement: 'Corrected fact',
          tier: 'corrected',
          isLocked: false,
          sourceMemoryIds: [MEMORY_ID],
        },
      ],
    });
  }

  it('rewrites memory and pending row, clears summary columns and factsExtractedAt, retires unlocked non-corrected facts, and enqueues FactExtraction when enabled', async () => {
    await setExtractionEnabled(true);
    await seedEditableTurn();

    const result = await syncSeeing([{ seconds: 0, content: 'lu: edited wording' }]);

    expect(result).toEqual({ updated: 1, deleted: 0 });
    const pending = await prisma.pendingMemory.findUniqueOrThrow({ where: { id: PENDING_ID } });
    expect(pending.text).toBe('{user}: lu: edited wording\n{assistant}: hi back');

    const mem = await prisma.memory.findUniqueOrThrow({ where: { id: MEMORY_ID } });
    expect(mem.content).toBe(
      '{user}: lu: edited wording\n\n[Referenced content: prior msg]\n{assistant}: hi back'
    );
    expect(mem.assistantSummary).toBeNull();
    expect(mem.summaryStatus).toBeNull();
    expect(mem.summaryAttempts).toBe(0);
    expect(mem.summaryModel).toBeNull();
    expect(mem.summaryPromptVersion).toBeNull();
    expect(mem.sourceContentHash).toBeNull();
    expect(mem.summaryRequestedAt).toBeNull();
    expect(mem.summaryCompletedAt).toBeNull();
    expect(mem.summaryLastError).toBeNull();
    expect(mem.factsExtractedAt).toBeNull();

    const facts = await prisma.memoryFact.findMany({
      select: { id: true, visibility: true },
    });
    const byId = new Map(facts.map(f => [f.id, f.visibility]));
    expect(byId.get(FACT_ACTIVE_ID)).toBe('deleted');
    expect(byId.get(FACT_LOCKED_ID)).toBe('normal');
    expect(byId.get(FACT_CORRECTED_ID)).toBe('normal');

    expect(factQueueAddMock).toHaveBeenCalledTimes(1);
    const [jobType, jobData, jobOpts] = factQueueAddMock.mock.calls[0] as [
      string,
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    expect(jobType).toBe(JobType.FactExtraction);
    expect(jobOpts.jobId).toMatch(/^fact-extract-edit-[0-9a-f-]+$/);
    expect(String(jobOpts.jobId)).not.toContain(':');
    expect(jobOpts).toMatchObject({
      attempts: 3,
      backoff: { type: 'exponential', delay: 5000 },
      removeOnComplete: FACT_EXTRACTION_RETENTION.COMPLETED,
      removeOnFail: FACT_EXTRACTION_RETENTION.FAILED,
    });
    expect(jobData).toEqual({
      requestId: jobOpts.jobId,
      jobType: JobType.FactExtraction,
      responseDestination: { type: 'api' },
      version: 1,
      channelId: CHANNEL_ID,
      personalityId: PERSONALITY_ID,
      sourceMemoryIds: [MEMORY_ID],
      windowStart: MEMORY_ID,
    });
  });

  it('skips locked memories and leaves their content, summary, factsExtractedAt, and facts untouched', async () => {
    await setExtractionEnabled(true);
    await seedEditableTurn({ isLocked: true });

    const result = await syncSeeing([{ seconds: 0, content: 'lu: edited wording' }]);

    expect(result).toEqual({ updated: 1, deleted: 0 });
    const mem = await prisma.memory.findUniqueOrThrow({ where: { id: MEMORY_ID } });
    expect(mem.content).toBe(
      `{user}: ${STORED_TEXT}\n\n[Referenced content: prior msg]\n{assistant}: hi back`
    );
    expect(mem.assistantSummary).toBe('Old neutral summary');
    expect(mem.factsExtractedAt).not.toBeNull();
    const activeFact = await prisma.memoryFact.findUniqueOrThrow({
      where: { id: FACT_ACTIVE_ID },
    });
    expect(activeFact.visibility).toBe('normal');
    expect(factQueueAddMock).not.toHaveBeenCalled();
  });

  it('skips enqueuing FactExtraction when extractionEnabled is false while still rewriting memory and retiring facts', async () => {
    await setExtractionEnabled(false);
    await seedEditableTurn();

    const result = await syncSeeing([{ seconds: 0, content: 'lu: edited wording' }]);

    expect(result).toEqual({ updated: 1, deleted: 0 });
    const mem = await prisma.memory.findUniqueOrThrow({ where: { id: MEMORY_ID } });
    expect(mem.content).toBe(
      '{user}: lu: edited wording\n\n[Referenced content: prior msg]\n{assistant}: hi back'
    );
    expect(mem.factsExtractedAt).toBeNull();
    const activeFact = await prisma.memoryFact.findUniqueOrThrow({
      where: { id: FACT_ACTIVE_ID },
    });
    expect(activeFact.visibility).toBe('deleted');
    expect(factQueueAddMock).not.toHaveBeenCalled();
  });

  it('uses distinct jobIds on repeat edits so BullMQ retention does not deduplicate the second edit', async () => {
    await setExtractionEnabled(true);
    await seedEditableTurn();

    await syncSeeing([{ seconds: 0, content: 'lu: first edit' }]);
    // Simulate extraction completing on the first edit before the second edit arrives.
    await prisma.memory.update({
      where: { id: MEMORY_ID },
      data: { factsExtractedAt: new Date('2026-01-02T00:00:00Z') },
    });
    await syncSeeing([{ seconds: 0, content: 'lu: second edit' }]);

    expect(factQueueAddMock).toHaveBeenCalledTimes(2);
    const firstJobId = (factQueueAddMock.mock.calls[0][2] as { jobId: string }).jobId;
    const secondJobId = (factQueueAddMock.mock.calls[1][2] as { jobId: string }).jobId;
    expect(firstJobId).not.toBe(secondJobId);
  });

  it('preserves an attachment-description tail when editing the user caption', async () => {
    await setExtractionEnabled(true);
    await history.addMessage({
      channelId: CHANNEL_ID,
      personalityId: PERSONALITY_ID,
      personaId: PERSONA_ID,
      role: MessageRole.User,
      content: 'look at this',
      guildId: null,
      discordMessageId: ORIGINAL,
      timestamp: at(0),
    });
    await prisma.memory.create({
      data: {
        id: MEMORY_ID,
        personaId: PERSONA_ID,
        personalityId: PERSONALITY_ID,
        content: '{user}: look at this\n\n[Image: cat.jpg]\nA cat\n{assistant}: Cute!',
        senders: [],
        channelId: CHANNEL_ID,
        messageIds: [ORIGINAL],
        factsExtractedAt: new Date('2026-01-01T00:02:00Z'),
      },
    });
    await prisma.memoryFact.create({
      data: {
        id: FACT_ACTIVE_ID,
        personalityId: PERSONALITY_ID,
        personaId: PERSONA_ID,
        statement: 'User shared a photo',
        tier: 'observed',
        sourceMemoryIds: [MEMORY_ID],
      },
    });

    const result = await syncSeeing([{ seconds: 0, content: 'look at my cat' }]);

    expect(result).toEqual({ updated: 1, deleted: 0 });
    const mem = await prisma.memory.findUniqueOrThrow({ where: { id: MEMORY_ID } });
    expect(mem.content).toBe(
      '{user}: look at my cat\n\n[Image: cat.jpg]\nA cat\n{assistant}: Cute!'
    );
    expect(mem.factsExtractedAt).toBeNull();
    const activeFact = await prisma.memoryFact.findUniqueOrThrow({
      where: { id: FACT_ACTIVE_ID },
    });
    expect(activeFact.visibility).toBe('deleted');
    expect(factQueueAddMock).toHaveBeenCalledTimes(1);
  });

  it('preserves a hand-edited memory and keeps its facts normal on compare-and-swap mismatch', async () => {
    await setExtractionEnabled(true);
    await addRow(MessageRole.User, 0);
    await prisma.memory.create({
      data: {
        id: MEMORY_ID,
        personaId: PERSONA_ID,
        personalityId: PERSONALITY_ID,
        content: '{user}: user hand-edited this memory\n{assistant}: hi back',
        senders: [],
        channelId: CHANNEL_ID,
        messageIds: [ORIGINAL],
        factsExtractedAt: new Date('2026-01-01T00:02:00Z'),
      },
    });
    await prisma.memoryFact.create({
      data: {
        id: FACT_ACTIVE_ID,
        personalityId: PERSONALITY_ID,
        personaId: PERSONA_ID,
        statement: 'Fact from hand-edited memory',
        tier: 'observed',
        sourceMemoryIds: [MEMORY_ID],
      },
    });

    const result = await syncSeeing([{ seconds: 0, content: 'lu: edited wording' }]);

    expect(result).toEqual({ updated: 1, deleted: 0 });
    const mem = await prisma.memory.findUniqueOrThrow({ where: { id: MEMORY_ID } });
    expect(mem.content).toBe('{user}: user hand-edited this memory\n{assistant}: hi back');
    expect(mem.factsExtractedAt).not.toBeNull();
    const activeFact = await prisma.memoryFact.findUniqueOrThrow({
      where: { id: FACT_ACTIVE_ID },
    });
    expect(activeFact.visibility).toBe('normal');
    expect(factQueueAddMock).not.toHaveBeenCalled();
  });

  it('writeMemoryContentIfUnlocked returns false and leaves a locked row untouched in PGLite', async () => {
    await seedEditableTurn({ isLocked: true });

    const didWrite = await writeMemoryContentIfUnlocked(
      prisma,
      MEMORY_ID,
      '{user}: should not overwrite\n{assistant}: hi back',
      { clearFactsExtractedAt: true }
    );

    expect(didWrite).toBe(false);
    const mem = await prisma.memory.findUniqueOrThrow({ where: { id: MEMORY_ID } });
    expect(mem.content).toBe(
      `{user}: ${STORED_TEXT}\n\n[Referenced content: prior msg]\n{assistant}: hi back`
    );
    expect(mem.factsExtractedAt).not.toBeNull();
    expect(mem.assistantSummary).toBe('Old neutral summary');
  });
});

describe('POST /internal/conversation/sync (PGLite, deleted-quote memory cut)', () => {
  const QUOTE_MEM_ID = '6a1b0f66-1111-4000-8000-000000000020';
  const LOCKED_QUOTE_MEM_ID = '6a1b0f66-1111-4000-8000-000000000021';
  const QUOTE_PENDING_ID = '6a1b0f66-1111-4000-8000-000000000022';
  const QUOTE_FACT_ACTIVE_ID = '6a1b0f66-1111-4000-8000-000000000023';
  const QUOTE_FACT_LOCKED_ID = '6a1b0f66-1111-4000-8000-000000000024';

  it('cuts a deleted message’s quoted text from the quoting exchange’s memory and pending row, resets summary/factsExtractedAt, retires facts, and enqueues FactExtraction', async () => {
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

    const quotedId = idAt(10);
    const quotingId = idAt(20);
    await history.addMessage({
      channelId: CHANNEL_ID,
      personalityId: PERSONALITY_ID,
      personaId: PERSONA_ID,
      role: MessageRole.User,
      content: 'secret message to delete',
      guildId: null,
      discordMessageId: quotedId,
      timestamp: at(10),
    });
    await history.addMessage({
      channelId: CHANNEL_ID,
      personalityId: PERSONALITY_ID,
      personaId: PERSONA_ID,
      role: MessageRole.User,
      content: 'reply quoting that message',
      guildId: null,
      discordMessageId: quotingId,
      timestamp: at(20),
      messageMetadata: {
        referencedMessages: [
          {
            discordMessageId: quotedId,
            authorUsername: 'alice',
            authorDisplayName: 'Alice',
            content: 'secret message to delete',
            timestamp: at(10).toISOString(),
            locationContext: 'test',
          },
        ],
      },
    });

    await prisma.memory.createMany({
      data: [
        {
          id: QUOTE_MEM_ID,
          personaId: PERSONA_ID,
          personalityId: PERSONALITY_ID,
          content:
            '{user}: reply quoting that message\n\n[Referenced content: secret message to delete\n\nstill visible quote]\n{assistant}: Heard you!',
          senders: [],
          channelId: CHANNEL_ID,
          messageIds: [quotingId],
          isLocked: false,
          assistantSummary: 'Summary mentioning deleted quote',
          summaryStatus: 'done',
          summaryAttempts: 1,
          summaryModel: 'test-model',
          summaryPromptVersion: 1,
          sourceContentHash: 'hash-old',
          summaryRequestedAt: new Date('2026-01-01T00:00:00Z'),
          summaryCompletedAt: new Date('2026-01-01T00:01:00Z'),
          summaryLastError: null,
          factsExtractedAt: new Date('2026-01-01T00:02:00Z'),
        },
        {
          id: LOCKED_QUOTE_MEM_ID,
          personaId: PERSONA_ID,
          personalityId: PERSONALITY_ID,
          content:
            '{user}: pinned quote\n\n[Referenced content: secret message to delete]\n{assistant}: Pinned!',
          senders: [],
          channelId: CHANNEL_ID,
          messageIds: [quotingId],
          isLocked: true,
        },
      ],
    });
    await prisma.pendingMemory.create({
      data: {
        id: QUOTE_PENDING_ID,
        personaId: PERSONA_ID,
        personalityId: PERSONALITY_ID,
        text: '{user}: reply quoting that message\n\n[Referenced content: secret message to delete]\n{assistant}: Heard you!',
        metadata: { messageIds: [quotingId] },
      },
    });
    await prisma.memoryFact.createMany({
      data: [
        {
          id: QUOTE_FACT_ACTIVE_ID,
          personalityId: PERSONALITY_ID,
          personaId: PERSONA_ID,
          statement: 'Derived from deleted quote',
          tier: 'observed',
          isLocked: false,
          sourceMemoryIds: [QUOTE_MEM_ID],
        },
        {
          id: QUOTE_FACT_LOCKED_ID,
          personalityId: PERSONALITY_ID,
          personaId: PERSONA_ID,
          statement: 'Locked fact on quoting memory',
          tier: 'observed',
          isLocked: true,
          sourceMemoryIds: [QUOTE_MEM_ID],
        },
      ],
    });

    // Snapshot observes the quoting message (second 20) but NOT the quoted message (second 10).
    const result = await syncSeeing([{ seconds: 20, content: 'reply quoting that message' }]);

    expect(result).toEqual({ updated: 0, deleted: 1 });

    const rewrittenMem = await prisma.memory.findUniqueOrThrow({ where: { id: QUOTE_MEM_ID } });
    expect(rewrittenMem.content).toBe(
      '{user}: reply quoting that message\n\n[Referenced content: still visible quote]\n{assistant}: Heard you!'
    );
    expect(rewrittenMem.assistantSummary).toBeNull();
    expect(rewrittenMem.summaryStatus).toBeNull();
    expect(rewrittenMem.summaryAttempts).toBe(0);
    expect(rewrittenMem.sourceContentHash).toBeNull();
    expect(rewrittenMem.factsExtractedAt).toBeNull();

    const lockedMem = await prisma.memory.findUniqueOrThrow({
      where: { id: LOCKED_QUOTE_MEM_ID },
    });
    expect(lockedMem.content).toBe(
      '{user}: pinned quote\n\n[Referenced content: secret message to delete]\n{assistant}: Pinned!'
    );

    const pending = await prisma.pendingMemory.findUniqueOrThrow({
      where: { id: QUOTE_PENDING_ID },
    });
    expect(pending.text).toBe('{user}: reply quoting that message\n{assistant}: Heard you!');

    const activeFact = await prisma.memoryFact.findUniqueOrThrow({
      where: { id: QUOTE_FACT_ACTIVE_ID },
    });
    const lockedFact = await prisma.memoryFact.findUniqueOrThrow({
      where: { id: QUOTE_FACT_LOCKED_ID },
    });
    expect(activeFact.visibility).toBe('deleted');
    expect(lockedFact.visibility).toBe('normal');

    expect(factQueueAddMock).toHaveBeenCalledTimes(1);
    const [jobType, jobData] = factQueueAddMock.mock.calls[0] as [string, Record<string, unknown>];
    expect(jobType).toBe(JobType.FactExtraction);
    expect(jobData).toMatchObject({
      channelId: CHANNEL_ID,
      personalityId: PERSONALITY_ID,
      sourceMemoryIds: [QUOTE_MEM_ID],
    });
  });
});
