/**
 * PGLite component tests for `ConversationSyncService.applyLiveEdits`.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { MessageRole } from '@tzurot/common-types/constants/message';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import { msToSnowflake } from '@tzurot/common-types/utils/snowflakeTime';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { ConversationHistoryService } from './ConversationHistoryService.js';
import { ConversationSyncService } from './ConversationSyncService.js';
import { unexpectedLookup } from './test/componentTestHelpers.js';

const OWNER_ID = '9a1b0f66-1111-4000-8000-000000000001';
const PERSONA_ID = '9a1b0f66-1111-4000-8000-000000000002';
const PERSONALITY_A = '9a1b0f66-1111-4000-8000-000000000003';
const PERSONALITY_B = '9a1b0f66-1111-4000-8000-000000000004';
const MEM_A = '9a1b0f66-1111-4000-8000-000000000011';
const MEM_B = '9a1b0f66-1111-4000-8000-000000000012';
const DIGEST_A = '9a1b0f66-1111-4000-8000-000000000021';
const DIGEST_B = '9a1b0f66-1111-4000-8000-000000000022';
const CHANNEL_ID = '940000000000000001';

const BASE_MS = Date.now() - 60 * 60_000;
const at = (seconds: number): Date => new Date(BASE_MS + seconds * 1000);
const idAt = (seconds: number): string => String(msToSnowflake(BASE_MS + seconds * 1000));

describe('applyLiveEdits (PGLite component)', () => {
  const noLookup = unexpectedLookup();
  let pglite: PGlite;
  let prisma: PrismaClient;
  let history: ConversationHistoryService;
  let syncService: ConversationSyncService;
  const rewritten: { memoryId: string; content: string }[] = [];

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) });
    await seedUserWithPersona(prisma, {
      userId: OWNER_ID,
      personaId: PERSONA_ID,
      discordId: '230000000000000042',
    });
    await prisma.$executeRaw`
      INSERT INTO personalities
        (id, name, slug, character_info, personality_traits, owner_id, updated_at)
      VALUES
        (${PERSONALITY_A}::uuid, 'EditCharA', 'edit-char-a', 'info', 'traits', ${OWNER_ID}::uuid, NOW()),
        (${PERSONALITY_B}::uuid, 'EditCharB', 'edit-char-b', 'info', 'traits', ${OWNER_ID}::uuid, NOW())
    `;
    history = new ConversationHistoryService(prisma);
    syncService = new ConversationSyncService(prisma, noLookup.lookup, {
      writeMemoryContent: async (memoryId, content) => {
        rewritten.push({ memoryId, content });
        await prisma.memory.update({
          where: { id: memoryId },
          data: { content, updatedAt: new Date() },
        });
        return true;
      },
    });
  }, 30000);

  beforeEach(async () => {
    rewritten.length = 0;
    await prisma.personaPersonalityDigest.deleteMany();
    await prisma.memoryFact.deleteMany();
    await prisma.pendingMemory.deleteMany();
    await prisma.memory.deleteMany();
    await prisma.conversationHistory.deleteMany();
  });

  afterAll(async () => {
    noLookup.assertUnused();
    await prisma.$disconnect();
    await pglite.close();
  }, 30000);

  it('fans out a single user edit across multiple personalities (history, memories, digests) and ignores unmatched ids', async () => {
    const userMsgId = idAt(10);
    const missingId = idAt(99);
    for (const personalityId of [PERSONALITY_A, PERSONALITY_B]) {
      await history.addMessage({
        channelId: CHANNEL_ID,
        guildId: null,
        personalityId,
        personaId: PERSONA_ID,
        role: MessageRole.User,
        content: 'original line',
        discordMessageId: [userMsgId],
        timestamp: at(10),
      });
    }
    const rowA = await prisma.conversationHistory.findFirstOrThrow({
      where: { personalityId: PERSONALITY_A },
    });
    const rowB = await prisma.conversationHistory.findFirstOrThrow({
      where: { personalityId: PERSONALITY_B },
    });
    await prisma.memory.createMany({
      data: [
        {
          id: MEM_A,
          personaId: PERSONA_ID,
          personalityId: PERSONALITY_A,
          content: '{user}: original line\n{assistant}: reply a',
          senders: [],
          channelId: CHANNEL_ID,
          messageIds: [userMsgId],
        },
        {
          id: MEM_B,
          personaId: PERSONA_ID,
          personalityId: PERSONALITY_B,
          content: '{user}: original line\n{assistant}: reply b',
          senders: [],
          channelId: CHANNEL_ID,
          messageIds: [userMsgId],
        },
      ],
    });
    await prisma.personaPersonalityDigest.createMany({
      data: [
        {
          id: DIGEST_A,
          personaId: PERSONA_ID,
          personalityId: PERSONALITY_A,
          digestText: 'recap a',
          digestStatus: 'done',
          sourceRowIds: [rowA.id],
        },
        {
          id: DIGEST_B,
          personaId: PERSONA_ID,
          personalityId: PERSONALITY_B,
          digestText: 'recap b',
          digestStatus: 'done',
          sourceRowIds: [rowB.id],
        },
      ],
    });

    const result = await syncService.applyLiveEdits({
      channelId: CHANNEL_ID,
      edits: [
        { discordMessageId: userMsgId, content: 'first edit' },
        { discordMessageId: userMsgId, content: 'final edit' },
        { discordMessageId: missingId, content: 'unknown' },
      ],
    });

    expect(result).toEqual({ updated: 2, unmatched: [missingId] });
    expect(
      (await prisma.conversationHistory.findUniqueOrThrow({ where: { id: rowA.id } })).content
    ).toBe('final edit');
    expect(
      (await prisma.conversationHistory.findUniqueOrThrow({ where: { id: rowB.id } })).content
    ).toBe('final edit');
    expect((await prisma.memory.findUniqueOrThrow({ where: { id: MEM_A } })).content).toBe(
      '{user}: final edit\n{assistant}: reply a'
    );
    expect((await prisma.memory.findUniqueOrThrow({ where: { id: MEM_B } })).content).toBe(
      '{user}: final edit\n{assistant}: reply b'
    );
    expect(
      (await prisma.personaPersonalityDigest.findUniqueOrThrow({ where: { id: DIGEST_A } }))
        .digestText
    ).toBeNull();
    expect(
      (await prisma.personaPersonalityDigest.findUniqueOrThrow({ where: { id: DIGEST_B } }))
        .digestText
    ).toBeNull();
  });

  it('ignores soft-deleted user rows, assistant rows, moved PluralKit user rows, partial chunks, and empty content over non-empty text', async () => {
    const deletedId = idAt(10);
    const assistantId = idAt(20);
    const pkOrigId = idAt(30);
    const pkCopyId = idAt(31);
    const chunk1 = idAt(40);
    const chunk2 = idAt(41);
    const voiceId = idAt(50);

    await history.addMessage({
      channelId: CHANNEL_ID,
      guildId: null,
      personalityId: PERSONALITY_A,
      personaId: PERSONA_ID,
      role: MessageRole.User,
      content: 'forgotten text',
      discordMessageId: [deletedId],
      timestamp: at(10),
    });
    const deletedRow = await prisma.conversationHistory.findFirstOrThrow({
      where: { discordMessageId: { has: deletedId } },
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
      content: 'bot reply',
      discordMessageId: [assistantId],
      timestamp: at(20),
    });
    await history.addMessage({
      channelId: CHANNEL_ID,
      guildId: null,
      personalityId: PERSONALITY_A,
      personaId: PERSONA_ID,
      role: MessageRole.User,
      content: 'moved pk row',
      discordMessageId: [pkCopyId, pkOrigId],
      timestamp: at(30),
    });
    await history.addMessage({
      channelId: CHANNEL_ID,
      guildId: null,
      personalityId: PERSONALITY_A,
      personaId: PERSONA_ID,
      role: MessageRole.User,
      content: 'chunk one chunk two',
      discordMessageId: [chunk1, chunk2],
      timestamp: at(40),
    });
    await history.addMessage({
      channelId: CHANNEL_ID,
      guildId: null,
      personalityId: PERSONALITY_A,
      personaId: PERSONA_ID,
      role: MessageRole.User,
      content: 'Voice transcript: hello',
      discordMessageId: [voiceId],
      timestamp: at(50),
    });

    const result = await syncService.applyLiveEdits({
      channelId: CHANNEL_ID,
      edits: [
        { discordMessageId: deletedId, content: 'should stay forgotten' },
        { discordMessageId: assistantId, content: 'should stay bot reply' },
        { discordMessageId: pkOrigId, content: 'should stay moved' },
        { discordMessageId: pkCopyId, content: 'should stay moved' },
        { discordMessageId: chunk1, content: 'partial edit' },
        { discordMessageId: voiceId, content: '' },
      ],
    });

    expect(result).toEqual({
      updated: 0,
      unmatched: [deletedId, assistantId],
    });
    expect(
      (
        await prisma.conversationHistory.findFirstOrThrow({
          where: { discordMessageId: { has: deletedId } },
        })
      ).content
    ).toBe('forgotten text');
    expect(
      (
        await prisma.conversationHistory.findFirstOrThrow({
          where: { discordMessageId: { has: assistantId } },
        })
      ).content
    ).toBe('bot reply');
    expect(
      (
        await prisma.conversationHistory.findFirstOrThrow({
          where: { discordMessageId: { has: pkOrigId } },
        })
      ).content
    ).toBe('moved pk row');
    expect(
      (
        await prisma.conversationHistory.findFirstOrThrow({
          where: { discordMessageId: { has: chunk1 } },
        })
      ).content
    ).toBe('chunk one chunk two');
    expect(
      (
        await prisma.conversationHistory.findFirstOrThrow({
          where: { discordMessageId: { has: voiceId } },
        })
      ).content
    ).toBe('Voice transcript: hello');
  });

  it('updates whitespace-only user edit without clearing digest or propagating to memory', async () => {
    const userMsgId = idAt(15);
    await history.addMessage({
      channelId: CHANNEL_ID,
      guildId: null,
      personalityId: PERSONALITY_A,
      personaId: PERSONA_ID,
      role: MessageRole.User,
      content: 'hello world',
      discordMessageId: [userMsgId],
      timestamp: at(15),
    });
    const row = await prisma.conversationHistory.findFirstOrThrow({
      where: { discordMessageId: { has: userMsgId } },
    });
    await prisma.memory.create({
      data: {
        id: MEM_A,
        personaId: PERSONA_ID,
        personalityId: PERSONALITY_A,
        content: '{user}: hello world\n{assistant}: hi',
        senders: [],
        channelId: CHANNEL_ID,
        messageIds: [userMsgId],
      },
    });
    await prisma.personaPersonalityDigest.create({
      data: {
        id: DIGEST_A,
        personaId: PERSONA_ID,
        personalityId: PERSONALITY_A,
        digestText: 'keep recap',
        digestStatus: 'done',
        sourceRowIds: [row.id],
      },
    });

    const result = await syncService.applyLiveEdits({
      channelId: CHANNEL_ID,
      edits: [{ discordMessageId: userMsgId, content: 'hello\nworld' }],
    });

    expect(result).toEqual({ updated: 1, unmatched: [] });
    expect(
      (await prisma.conversationHistory.findUniqueOrThrow({ where: { id: row.id } })).content
    ).toBe('hello\nworld');
    expect(rewritten).toEqual([]);
    expect(
      (await prisma.personaPersonalityDigest.findUniqueOrThrow({ where: { id: DIGEST_A } }))
        .digestText
    ).toBe('keep recap');
  });
});
