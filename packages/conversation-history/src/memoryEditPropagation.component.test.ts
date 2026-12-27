/**
 * Component test (PGLite) for `memoryEditPropagation`:
 * - pending_memories rewrite (preserving assistant + referenced content)
 * - unlocked memories rewrite via injected writer, skipping locked/chunked/off-template
 * - fact retirement with curation carve-outs (isLocked, tier='corrected', forgotten, superseded, unrelated)
 * - re-extraction callback gating (previously extracted vs. never extracted)
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { PrismaClient } from '@tzurot/common-types/services/prisma';

const { mockLoggerInfo, mockLoggerWarn, mockLoggerError } = vi.hoisted(() => ({
  mockLoggerInfo: vi.fn(),
  mockLoggerWarn: vi.fn(),
  mockLoggerError: vi.fn(),
}));
vi.mock('@tzurot/common-types/utils/logger', async importOriginal => {
  const actual = await importOriginal<typeof import('@tzurot/common-types/utils/logger')>();
  return {
    ...actual,
    createLogger: () => ({
      debug: vi.fn(),
      info: mockLoggerInfo,
      warn: mockLoggerWarn,
      error: mockLoggerError,
    }),
  };
});

import {
  propagateUserEditToMemories,
  retireFactsOfMemories,
  type ConversationSyncEditHooks,
} from './memoryEditPropagation.js';

const USER_ID = '11111111-1111-4000-8000-000000000001';
const PERSONA_ID = '11111111-1111-4000-8000-000000000002';
const PERSONALITY_ID = '11111111-1111-4000-8000-000000000003';
const SYSTEM_PROMPT_ID = '11111111-1111-4000-8000-000000000004';
const CHANNEL_ID = '900000000000000100';

const MEM_1 = '22222222-2222-4000-8000-000000000001';
const MEM_2 = '22222222-2222-4000-8000-000000000002';
const MEM_OTHER = '22222222-2222-4000-8000-000000000003';
const CHUNK_GROUP_ID = '33333333-3333-4000-8000-000000000001';
const PENDING_1 = '44444444-4444-4000-8000-000000000001';
const PENDING_2 = '44444444-4444-4000-8000-000000000002';

const FACT_ACTIVE = '55555555-5555-4000-8000-000000000001';
const FACT_LOCKED = '55555555-5555-4000-8000-000000000002';
const FACT_CORRECTED = '55555555-5555-4000-8000-000000000003';
const FACT_FORGOTTEN = '55555555-5555-4000-8000-000000000004';
const FACT_SUPERSEDED = '55555555-5555-4000-8000-000000000005';
const FACT_UNRELATED = '55555555-5555-4000-8000-000000000006';

describe('memoryEditPropagation (PGLite component)', () => {
  let pglite: PGlite;
  let prisma: PrismaClient;

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) });

    await seedUserWithPersona(prisma, {
      userId: USER_ID,
      personaId: PERSONA_ID,
      discordId: '111111111111111200',
    });
    await prisma.$executeRaw`
      INSERT INTO system_prompts (id, name, content, updated_at)
      VALUES (${SYSTEM_PROMPT_ID}::uuid, 'Prompt', 'You are a test bot.', NOW())
    `;
    await prisma.$executeRaw`
      INSERT INTO personalities
        (id, name, slug, system_prompt_id, owner_id, character_info, personality_traits, updated_at)
      VALUES (${PERSONALITY_ID}::uuid, 'EditBot', 'edit-bot', ${SYSTEM_PROMPT_ID}::uuid,
              ${USER_ID}::uuid, 'info', 'traits', NOW())
    `;
  }, 30000);

  beforeEach(async () => {
    vi.clearAllMocks();
    await prisma.memoryFact.deleteMany();
    await prisma.pendingMemory.deleteMany();
    await prisma.memory.deleteMany();
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  }, 30000);

  function makeHooks(): {
    hooks: ConversationSyncEditHooks;
    written: { memoryId: string; content: string }[];
    enqueued: { channelId: string; personalityId: string; sourceMemoryIds: string[] }[];
  } {
    const written: { memoryId: string; content: string }[] = [];
    const enqueued: { channelId: string; personalityId: string; sourceMemoryIds: string[] }[] = [];
    const hooks: ConversationSyncEditHooks = {
      writeMemoryContent: vi.fn(async (memoryId: string, content: string) => {
        written.push({ memoryId, content });
        await prisma.memory.update({
          where: { id: memoryId },
          data: { content, factsExtractedAt: null },
        });
        return true;
      }),
      enqueueFactExtraction: vi.fn(async params => {
        enqueued.push(params);
      }),
    };
    return { hooks, written, enqueued };
  }

  it('rewrites matching pending_memories and skips off-template pending rows with a warning', async () => {
    await prisma.pendingMemory.createMany({
      data: [
        {
          id: PENDING_1,
          personaId: PERSONA_ID,
          personalityId: PERSONALITY_ID,
          text: '{user}: old prompt\n\n[Referenced content: a quote]\n{assistant}: reply',
          metadata: { messageIds: ['discord-msg-1'] },
        },
        {
          id: PENDING_2,
          personaId: PERSONA_ID,
          personalityId: PERSONALITY_ID,
          text: 'not an exchange template',
          metadata: { messageIds: ['discord-msg-1'] },
        },
      ],
    });
    const { hooks } = makeHooks();

    await propagateUserEditToMemories(
      prisma,
      {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        personaId: PERSONA_ID,
        discordMessageIds: ['discord-msg-1'],
        previousUserContent: 'old prompt',
        newUserContent: 'edited prompt',
      },
      hooks
    );

    const p1 = await prisma.pendingMemory.findUniqueOrThrow({ where: { id: PENDING_1 } });
    const p2 = await prisma.pendingMemory.findUniqueOrThrow({ where: { id: PENDING_2 } });
    expect(p1.text).toBe(
      '{user}: edited prompt\n\n[Referenced content: a quote]\n{assistant}: reply'
    );
    expect(p2.text).toBe('not an exchange template');
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      expect.objectContaining({ pendingMemoryId: PENDING_2 }),
      'Skipping user-edit pending memory rewrite: text does not match exchange template or previous content'
    );
  });

  it('rewrites unlocked memory preserving assistant reply and referenced content, and triggers re-extraction when previously extracted', async () => {
    await prisma.memory.create({
      data: {
        id: MEM_1,
        personaId: PERSONA_ID,
        personalityId: PERSONALITY_ID,
        content: '{user}: I own a dog\n\n[Referenced content: pet chat]\n{assistant}: Cute!',
        messageIds: ['discord-msg-2'],
        senders: [],
        factsExtractedAt: new Date('2026-01-01T00:00:00Z'),
      },
    });
    const { hooks, written, enqueued } = makeHooks();

    await propagateUserEditToMemories(
      prisma,
      {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        personaId: PERSONA_ID,
        discordMessageIds: ['discord-msg-2'],
        previousUserContent: 'I own a dog',
        newUserContent: 'I own a cat',
      },
      hooks
    );

    expect(written).toEqual([
      {
        memoryId: MEM_1,
        content: '{user}: I own a cat\n\n[Referenced content: pet chat]\n{assistant}: Cute!',
      },
    ]);
    expect(enqueued).toEqual([
      {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        sourceMemoryIds: [MEM_1],
      },
    ]);
  });

  it('skips locked memories with an info log and leaves their content, factsExtractedAt, and facts untouched', async () => {
    const extractedAt = new Date('2026-01-01T00:00:00Z');
    await prisma.memory.create({
      data: {
        id: MEM_1,
        personaId: PERSONA_ID,
        personalityId: PERSONALITY_ID,
        content: '{user}: original\n{assistant}: reply',
        messageIds: ['discord-msg-locked'],
        senders: [],
        isLocked: true,
        factsExtractedAt: extractedAt,
      },
    });
    await prisma.memoryFact.create({
      data: {
        id: FACT_ACTIVE,
        personalityId: PERSONALITY_ID,
        personaId: PERSONA_ID,
        statement: 'User said original',
        sourceMemoryIds: [MEM_1],
      },
    });
    const { hooks, written, enqueued } = makeHooks();

    await propagateUserEditToMemories(
      prisma,
      {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        personaId: PERSONA_ID,
        discordMessageIds: ['discord-msg-locked'],
        previousUserContent: 'original',
        newUserContent: 'changed',
      },
      hooks
    );

    expect(written).toEqual([]);
    expect(enqueued).toEqual([]);
    const mem = await prisma.memory.findUniqueOrThrow({ where: { id: MEM_1 } });
    expect(mem.content).toBe('{user}: original\n{assistant}: reply');
    expect(mem.factsExtractedAt).toEqual(extractedAt);
    const fact = await prisma.memoryFact.findUniqueOrThrow({ where: { id: FACT_ACTIVE } });
    expect(fact.visibility).toBe('normal');
    expect(mockLoggerInfo).toHaveBeenCalledWith(
      { memoryId: MEM_1, channelId: CHANNEL_ID, personalityId: PERSONALITY_ID },
      'Skipping user-edit memory rewrite: memory is locked'
    );
  });

  it('skips chunked and off-template memories with warnings', async () => {
    await prisma.memory.createMany({
      data: [
        {
          id: MEM_1,
          personaId: PERSONA_ID,
          personalityId: PERSONALITY_ID,
          content: '{user}: chunked\n{assistant}: reply',
          messageIds: ['discord-msg-skip'],
          senders: [],
          chunkGroupId: CHUNK_GROUP_ID,
          chunkIndex: 0,
          totalChunks: 2,
        },
        {
          id: MEM_2,
          personaId: PERSONA_ID,
          personalityId: PERSONALITY_ID,
          content: 'raw off-template memory',
          messageIds: ['discord-msg-skip'],
          senders: [],
        },
      ],
    });
    const { hooks, written, enqueued } = makeHooks();

    await propagateUserEditToMemories(
      prisma,
      {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        personaId: PERSONA_ID,
        discordMessageIds: ['discord-msg-skip'],
        previousUserContent: 'chunked',
        newUserContent: 'updated',
      },
      hooks
    );

    expect(written).toEqual([]);
    expect(enqueued).toEqual([]);
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      expect.objectContaining({ memoryId: MEM_1, chunkGroupId: CHUNK_GROUP_ID }),
      'Skipping user-edit memory rewrite: memory is chunked'
    );
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      expect.objectContaining({ memoryId: MEM_2 }),
      'Skipping user-edit memory rewrite: content does not match exchange template or previous content'
    );
  });

  it('retires active unlocked non-corrected facts while keeping locked, corrected, forgotten, superseded, and unrelated facts', async () => {
    await prisma.memory.createMany({
      data: [
        {
          id: MEM_1,
          personaId: PERSONA_ID,
          personalityId: PERSONALITY_ID,
          content: '{user}: old fact\n{assistant}: noted',
          messageIds: ['discord-msg-facts'],
          senders: [],
          factsExtractedAt: new Date('2026-01-01T00:00:00Z'),
        },
        {
          id: MEM_OTHER,
          personaId: PERSONA_ID,
          personalityId: PERSONALITY_ID,
          content: '{user}: unrelated\n{assistant}: ok',
          messageIds: ['discord-msg-other'],
          senders: [],
        },
      ],
    });
    await prisma.memoryFact.createMany({
      data: [
        {
          id: FACT_ACTIVE,
          personalityId: PERSONALITY_ID,
          personaId: PERSONA_ID,
          statement: 'Active observed fact',
          tier: 'observed',
          isLocked: false,
          sourceMemoryIds: [MEM_1],
        },
        {
          id: FACT_LOCKED,
          personalityId: PERSONALITY_ID,
          personaId: PERSONA_ID,
          statement: 'Locked fact',
          tier: 'observed',
          isLocked: true,
          sourceMemoryIds: [MEM_1],
        },
        {
          id: FACT_CORRECTED,
          personalityId: PERSONALITY_ID,
          personaId: PERSONA_ID,
          statement: 'Hand-corrected fact',
          tier: 'corrected',
          isLocked: false,
          sourceMemoryIds: [MEM_1],
        },
        {
          id: FACT_FORGOTTEN,
          personalityId: PERSONALITY_ID,
          personaId: PERSONA_ID,
          statement: 'Already forgotten fact',
          tier: 'observed',
          forgotten: true,
          sourceMemoryIds: [MEM_1],
        },
        {
          id: FACT_SUPERSEDED,
          personalityId: PERSONALITY_ID,
          personaId: PERSONA_ID,
          statement: 'Already superseded fact',
          tier: 'observed',
          supersededAt: new Date('2026-01-02T00:00:00Z'),
          sourceMemoryIds: [MEM_1],
        },
        {
          id: FACT_UNRELATED,
          personalityId: PERSONALITY_ID,
          personaId: PERSONA_ID,
          statement: 'Unrelated memory fact',
          tier: 'observed',
          sourceMemoryIds: [MEM_OTHER],
        },
      ],
    });
    const { hooks } = makeHooks();

    await propagateUserEditToMemories(
      prisma,
      {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        personaId: PERSONA_ID,
        discordMessageIds: ['discord-msg-facts'],
        previousUserContent: 'old fact',
        newUserContent: 'new fact',
      },
      hooks
    );

    const facts = await prisma.memoryFact.findMany({
      select: { id: true, visibility: true },
      orderBy: { id: 'asc' },
    });
    const byId = new Map(facts.map(f => [f.id, f.visibility]));
    expect(byId.get(FACT_ACTIVE)).toBe('deleted');
    expect(byId.get(FACT_LOCKED)).toBe('normal');
    expect(byId.get(FACT_CORRECTED)).toBe('normal');
    expect(byId.get(FACT_FORGOTTEN)).toBe('normal');
    expect(byId.get(FACT_SUPERSEDED)).toBe('normal');
    expect(byId.get(FACT_UNRELATED)).toBe('normal');
    expect(mockLoggerInfo).toHaveBeenCalledWith(
      { factsRetired: 1, curationRetained: 2 },
      'Retired facts derived from edited memories'
    );
  });

  it('skips re-extraction callback for never-extracted memories with no derived facts', async () => {
    await prisma.memory.create({
      data: {
        id: MEM_1,
        personaId: PERSONA_ID,
        personalityId: PERSONALITY_ID,
        content: '{user}: fresh msg\n{assistant}: reply',
        messageIds: ['discord-msg-fresh'],
        senders: [],
        factsExtractedAt: null,
      },
    });
    const { hooks, written, enqueued } = makeHooks();

    await propagateUserEditToMemories(
      prisma,
      {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        personaId: PERSONA_ID,
        discordMessageIds: ['discord-msg-fresh'],
        previousUserContent: 'fresh msg',
        newUserContent: 'edited fresh msg',
      },
      hooks
    );

    expect(written).toHaveLength(1);
    expect(enqueued).toEqual([]);
  });

  it('triggers re-extraction when facts were retired even if factsExtractedAt was null', async () => {
    await prisma.memory.create({
      data: {
        id: MEM_1,
        personaId: PERSONA_ID,
        personalityId: PERSONALITY_ID,
        content: '{user}: legacy msg\n{assistant}: reply',
        messageIds: ['discord-msg-legacy'],
        senders: [],
        factsExtractedAt: null,
      },
    });
    await prisma.memoryFact.create({
      data: {
        id: FACT_ACTIVE,
        personalityId: PERSONALITY_ID,
        personaId: PERSONA_ID,
        statement: 'Pre-stamp extracted fact',
        sourceMemoryIds: [MEM_1],
      },
    });
    const { hooks, enqueued } = makeHooks();

    await propagateUserEditToMemories(
      prisma,
      {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        personaId: PERSONA_ID,
        discordMessageIds: ['discord-msg-legacy'],
        previousUserContent: 'legacy msg',
        newUserContent: 'edited legacy msg',
      },
      hooks
    );

    expect(enqueued).toEqual([
      {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        sourceMemoryIds: [MEM_1],
      },
    ]);
  });

  it('preserves attachment description tails when rewriting an edited caption', async () => {
    await prisma.memory.create({
      data: {
        id: MEM_1,
        personaId: PERSONA_ID,
        personalityId: PERSONALITY_ID,
        content: '{user}: look at this\n\n[Image: cat.jpg]\nA cat\n{assistant}: Cute!',
        messageIds: ['discord-msg-attach'],
        senders: [],
        factsExtractedAt: new Date('2026-01-01T00:00:00Z'),
      },
    });
    const { hooks, written, enqueued } = makeHooks();

    await propagateUserEditToMemories(
      prisma,
      {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        personaId: PERSONA_ID,
        discordMessageIds: ['discord-msg-attach'],
        previousUserContent: 'look at this',
        newUserContent: 'look at my cat',
      },
      hooks
    );

    expect(written).toEqual([
      {
        memoryId: MEM_1,
        content: '{user}: look at my cat\n\n[Image: cat.jpg]\nA cat\n{assistant}: Cute!',
      },
    ]);
    const mem = await prisma.memory.findUniqueOrThrow({ where: { id: MEM_1 } });
    expect(mem.content).toBe(
      '{user}: look at my cat\n\n[Image: cat.jpg]\nA cat\n{assistant}: Cute!'
    );
    expect(enqueued).toEqual([
      {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        sourceMemoryIds: [MEM_1],
      },
    ]);
  });

  it('leaves a hand-edited memory and its facts untouched when stored user half does not match previousUserContent', async () => {
    const extractedAt = new Date('2026-01-01T00:00:00Z');
    await prisma.memory.create({
      data: {
        id: MEM_1,
        personaId: PERSONA_ID,
        personalityId: PERSONALITY_ID,
        content: '{user}: hand-edited memory\n{assistant}: reply',
        messageIds: ['discord-msg-mismatch'],
        senders: [],
        factsExtractedAt: extractedAt,
      },
    });
    await prisma.memoryFact.create({
      data: {
        id: FACT_ACTIVE,
        personalityId: PERSONALITY_ID,
        personaId: PERSONA_ID,
        statement: 'Curated fact',
        sourceMemoryIds: [MEM_1],
      },
    });
    const { hooks, written, enqueued } = makeHooks();

    await propagateUserEditToMemories(
      prisma,
      {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        personaId: PERSONA_ID,
        discordMessageIds: ['discord-msg-mismatch'],
        previousUserContent: 'original discord text',
        newUserContent: 'edited discord text',
      },
      hooks
    );

    expect(written).toEqual([]);
    expect(enqueued).toEqual([]);
    const mem = await prisma.memory.findUniqueOrThrow({ where: { id: MEM_1 } });
    expect(mem.content).toBe('{user}: hand-edited memory\n{assistant}: reply');
    expect(mem.factsExtractedAt).toEqual(extractedAt);
    const fact = await prisma.memoryFact.findUniqueOrThrow({ where: { id: FACT_ACTIVE } });
    expect(fact.visibility).toBe('normal');
  });

  it('leaves a forwarded-wrapped memory and its facts untouched when previousUserContent is the unwrapped text', async () => {
    const extractedAt = new Date('2026-01-01T00:00:00Z');
    const wrapped = '{user}: [Forwarded content: Book club at 2pm]\n{assistant}: reply';
    await prisma.memory.create({
      data: {
        id: MEM_1,
        personaId: PERSONA_ID,
        personalityId: PERSONALITY_ID,
        content: wrapped,
        messageIds: ['discord-msg-forwarded'],
        senders: [],
        factsExtractedAt: extractedAt,
      },
    });
    await prisma.memoryFact.create({
      data: {
        id: FACT_ACTIVE,
        personalityId: PERSONALITY_ID,
        personaId: PERSONA_ID,
        statement: 'Curated fact',
        sourceMemoryIds: [MEM_1],
      },
    });
    const { hooks, written, enqueued } = makeHooks();

    await propagateUserEditToMemories(
      prisma,
      {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        personaId: PERSONA_ID,
        discordMessageIds: ['discord-msg-forwarded'],
        previousUserContent: 'Book club at 2pm',
        newUserContent: 'edited text',
      },
      hooks
    );

    expect(written).toEqual([]);
    expect(enqueued).toEqual([]);
    const mem = await prisma.memory.findUniqueOrThrow({ where: { id: MEM_1 } });
    expect(mem.content).toBe(wrapped);
    expect(mem.factsExtractedAt).toEqual(extractedAt);
    const fact = await prisma.memoryFact.findUniqueOrThrow({ where: { id: FACT_ACTIVE } });
    expect(fact.visibility).toBe('normal');
  });

  it('retireFactsOfMemories returns 0 for an empty list without touching the DB', async () => {
    await expect(retireFactsOfMemories(prisma, [])).resolves.toBe(0);
  });
});
