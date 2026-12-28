/**
 * Component tests (PGLite) for `ConversationSyncService.applyLiveDeletes`
 * covering T3, T4 (3-chunk partial & 60-reply batching), T5, T6, T8 (PluralKit
 * & shared `settledCopies` with `runSync`), T8b (moved user row), T9 (memory,
 * pinned memory, pending rows, facts, digests), and idempotency.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { MessageRole } from '@tzurot/common-types/constants/message';
import { PLURALKIT_APP_ID } from '@tzurot/common-types/constants/proxyBots';
import { PROXY_REPOST } from '@tzurot/common-types/constants/timing';
import { type ProxyMessageLookup } from '@tzurot/common-types/services/pluralKitMessageLookup';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import {
  type MessageMetadata,
  type StoredReferencedMessage,
} from '@tzurot/common-types/types/schemas/message';
import { msToSnowflake } from '@tzurot/common-types/utils/snowflakeTime';
import { ConversationHistoryService } from './ConversationHistoryService.js';
import { ConversationSyncService } from './ConversationSyncService.js';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const USER_ID = uuid(1);
const PERSONA_ID = uuid(2);
const PERSONALITY_A = uuid(3);
const PERSONALITY_B = uuid(4);
const CHANNEL_A = '910000000000000001';
const CHANNEL_B = '910000000000000002';

/** One hour in the past so PluralKit not-found replies pass LOOKUP_GRACE_MS. */
const BASE_MS = Date.now() - 60 * 60_000;
const at = (seconds: number): Date => new Date(BASE_MS + seconds * 1000);
const idAt = (seconds: number): string => String(msToSnowflake(BASE_MS + seconds * 1000));

describe('ConversationSyncService.applyLiveDeletes (PGLite component)', () => {
  let pglite: PGlite;
  let prisma: PrismaClient;
  let history: ConversationHistoryService;
  let lookupMock: ReturnType<typeof vi.fn<ProxyMessageLookup>>;
  let sync: ConversationSyncService;

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;

    await seedUserWithPersona(prisma, {
      userId: USER_ID,
      personaId: PERSONA_ID,
      discordId: '300000000000000001',
      username: 'livedeleteuser',
      personaName: 'Live Delete Persona',
    });

    for (const [id, slug, name] of [
      [PERSONALITY_A, 'live-del-a', 'LiveDelA'],
      [PERSONALITY_B, 'live-del-b', 'LiveDelB'],
    ]) {
      await prisma.$executeRaw`
        INSERT INTO personalities
          (id, name, slug, character_info, personality_traits, owner_id, updated_at)
        VALUES (${id}::uuid, ${name}, ${slug}, 'info', 'traits', ${USER_ID}::uuid, NOW())
      `;
    }
    history = new ConversationHistoryService(prisma);
  }, 30000);

  beforeEach(async () => {
    await prisma.memoryFact.deleteMany();
    await prisma.pendingMemory.deleteMany();
    await prisma.memory.deleteMany();
    await prisma.personaPersonalityDigest.deleteMany();
    await prisma.conversationHistory.deleteMany();
    lookupMock = vi.fn<ProxyMessageLookup>().mockResolvedValue({ kind: 'not-found' });
    sync = new ConversationSyncService(prisma, lookupMock);
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  }, 30000);

  async function seedRow(opts: {
    channelId?: string;
    personalityId?: string;
    role: MessageRole;
    discordMessageIds: string[];
    content?: string;
    seconds?: number;
    messageMetadata?: MessageMetadata;
  }) {
    const channelId = opts.channelId ?? CHANNEL_A;
    const personalityId = opts.personalityId ?? PERSONALITY_A;
    const seconds = opts.seconds ?? 0;
    await history.addMessage({
      channelId,
      guildId: null,
      personalityId,
      personaId: PERSONA_ID,
      role: opts.role,
      content: opts.content ?? 'sample text',
      discordMessageId: opts.discordMessageIds,
      timestamp: at(seconds),
      ...(opts.messageMetadata !== undefined && { messageMetadata: opts.messageMetadata }),
    });
    return prisma.conversationHistory.findFirstOrThrow({
      where: {
        channelId,
        personalityId,
        discordMessageId: { has: opts.discordMessageIds[0] },
      },
      select: { id: true },
    });
  }

  it('T3: forgets all live rows in the channel across characters and leaves other channels intact', async () => {
    const sharedId = idAt(10);
    const otherChannelId = idAt(10);
    const unknownId = idAt(99);

    const rowA = await seedRow({
      channelId: CHANNEL_A,
      personalityId: PERSONALITY_A,
      role: MessageRole.Assistant,
      discordMessageIds: [sharedId],
      seconds: 10,
    });
    const rowB = await seedRow({
      channelId: CHANNEL_A,
      personalityId: PERSONALITY_B,
      role: MessageRole.Assistant,
      discordMessageIds: [sharedId],
      seconds: 10,
    });
    const rowOther = await seedRow({
      channelId: CHANNEL_B,
      personalityId: PERSONALITY_A,
      role: MessageRole.Assistant,
      discordMessageIds: [otherChannelId],
      seconds: 10,
    });

    const result = await sync.applyLiveDeletes({
      channelId: CHANNEL_A,
      deletedMessageIds: [sharedId, unknownId],
    });

    expect(result).toEqual({
      forgotten: 2,
      needsEvidence: [],
      deferred: [],
      unmatched: [unknownId],
    });

    const rows = await prisma.conversationHistory.findMany({
      where: { id: { in: [rowA.id, rowB.id, rowOther.id] } },
      select: { id: true, deletedAt: true },
    });
    const byId = new Map(rows.map(r => [r.id, r.deletedAt]));
    expect(byId.get(rowA.id)).toBeInstanceOf(Date);
    expect(byId.get(rowB.id)).toBeInstanceOf(Date);
    expect(byId.get(rowOther.id)).toBeNull();
  });

  it('T4: remembers 3-chunk partial deletes in messageMetadata.deletedMessageIds and forgets on the last chunk', async () => {
    const id1 = idAt(1);
    const id2 = idAt(2);
    const id3 = idAt(3);
    const row = await seedRow({
      role: MessageRole.Assistant,
      discordMessageIds: [id1, id2, id3],
      content: 'chunk one\nchunk two\nchunk three',
      seconds: 1,
    });

    // 1st chunk deleted -> stays live, metadata records [id1]
    const res1 = await sync.applyLiveDeletes({ channelId: CHANNEL_A, deletedMessageIds: [id1] });
    expect(res1).toEqual({ forgotten: 0, needsEvidence: [], deferred: [id1], unmatched: [] });
    const after1 = await prisma.conversationHistory.findUniqueOrThrow({ where: { id: row.id } });
    expect(after1.deletedAt).toBeNull();
    expect(after1.content).toBe('chunk one\nchunk two\nchunk three');
    expect(after1.discordMessageId).toEqual([id1, id2, id3]);
    expect(after1.messageMetadata).toEqual({ deletedMessageIds: [id1] });

    // 2nd chunk deleted -> stays live, metadata unions to [id1, id2]
    const res2 = await sync.applyLiveDeletes({ channelId: CHANNEL_A, deletedMessageIds: [id2] });
    expect(res2).toEqual({ forgotten: 0, needsEvidence: [], deferred: [id2], unmatched: [] });
    const after2 = await prisma.conversationHistory.findUniqueOrThrow({ where: { id: row.id } });
    expect(after2.deletedAt).toBeNull();
    expect(after2.messageMetadata).toEqual({ deletedMessageIds: [id1, id2] });

    // 3rd chunk deleted -> forgotten!
    const res3 = await sync.applyLiveDeletes({ channelId: CHANNEL_A, deletedMessageIds: [id3] });
    expect(res3).toEqual({ forgotten: 1, needsEvidence: [], deferred: [], unmatched: [] });
    const after3 = await prisma.conversationHistory.findUniqueOrThrow({ where: { id: row.id } });
    expect(after3.deletedAt).toBeInstanceOf(Date);

    // Idempotency: re-reporting changes nothing
    const res4 = await sync.applyLiveDeletes({
      channelId: CHANNEL_A,
      deletedMessageIds: [id1, id2, id3],
    });
    expect(res4).toEqual({
      forgotten: 0,
      needsEvidence: [],
      deferred: [],
      unmatched: [id1, id2, id3],
    });
  });

  it('T4: forgets 60 deleted assistant replies in one call across two 50+10 batches', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 60; i++) {
      const msgId = idAt(100 + i);
      ids.push(msgId);
      await seedRow({
        role: MessageRole.Assistant,
        discordMessageIds: [msgId],
        content: `reply ${i}`,
        seconds: 100 + i,
      });
    }

    const result = await sync.applyLiveDeletes({ channelId: CHANNEL_A, deletedMessageIds: ids });
    expect(result).toEqual({ forgotten: 60, needsEvidence: [], deferred: [], unmatched: [] });

    const remainingLive = await prisma.conversationHistory.count({
      where: { channelId: CHANNEL_A, deletedAt: null },
    });
    expect(remainingLive).toBe(0);
  });

  it('T5 & T6: requires valid covering evidence for user rows and defers on incomplete or present pages', async () => {
    const userMsgId = idAt(20);
    const row = await seedRow({
      role: MessageRole.User,
      discordMessageIds: [userMsgId],
      seconds: 20,
    });
    const observedBefore = String(
      msToSnowflake(BASE_MS + 20_000 + PROXY_REPOST.REPOST_WINDOW_MS + 1)
    );

    // No evidence -> needsEvidence, stays live
    const noEv = await sync.applyLiveDeletes({
      channelId: CHANNEL_A,
      deletedMessageIds: [userMsgId],
    });
    expect(noEv).toEqual({ forgotten: 0, needsEvidence: [userMsgId], deferred: [], unmatched: [] });

    // Full page (complete: false) that does not reach userMsgId -> deferred
    const shortPage = await sync.applyLiveDeletes({
      channelId: CHANNEL_A,
      deletedMessageIds: [userMsgId],
      evidence: {
        observedBefore,
        complete: false,
        messages: [{ discordMessageId: idAt(25) }],
      },
    });
    expect(shortPage).toEqual({
      forgotten: 0,
      needsEvidence: [],
      deferred: [userMsgId],
      unmatched: [],
    });

    // Empty page with complete: false -> deferred
    const emptyIncomplete = await sync.applyLiveDeletes({
      channelId: CHANNEL_A,
      deletedMessageIds: [userMsgId],
      evidence: { observedBefore, complete: false, messages: [] },
    });
    expect(emptyIncomplete).toEqual({
      forgotten: 0,
      needsEvidence: [],
      deferred: [userMsgId],
      unmatched: [],
    });

    // Page still containing the message -> deferred
    const stillThere = await sync.applyLiveDeletes({
      channelId: CHANNEL_A,
      deletedMessageIds: [userMsgId],
      evidence: {
        observedBefore,
        complete: true,
        messages: [{ discordMessageId: userMsgId }],
      },
    });
    expect(stillThere).toEqual({
      forgotten: 0,
      needsEvidence: [],
      deferred: [userMsgId],
      unmatched: [],
    });

    // Empty page with complete: true and valid window -> forgotten
    const valid = await sync.applyLiveDeletes({
      channelId: CHANNEL_A,
      deletedMessageIds: [userMsgId],
      evidence: { observedBefore, complete: true, messages: [] },
    });
    expect(valid).toEqual({ forgotten: 1, needsEvidence: [], deferred: [], unmatched: [] });
    const after = await prisma.conversationHistory.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.deletedAt).toBeInstanceOf(Date);
  });

  it('T8: moves a PluralKit-reposted row to its copy, defers on unavailable, and shares settledCopies with runSync', async () => {
    const orig1 = idAt(10);
    const copy1 = idAt(11);
    const orig2 = idAt(30);
    const copy2 = idAt(31);
    const row1 = await seedRow({ role: MessageRole.User, discordMessageIds: [orig1], seconds: 10 });
    const row2 = await seedRow({ role: MessageRole.User, discordMessageIds: [orig2], seconds: 30 });

    lookupMock.mockImplementation(async id => {
      if (id === copy1) {
        return { kind: 'found', copyId: copy1, originalId: orig1 };
      }
      if (id === copy2) {
        return { kind: 'unavailable', rateLimited: false };
      }
      return { kind: 'not-found' };
    });

    const observedBefore = String(
      msToSnowflake(BASE_MS + 31_000 + PROXY_REPOST.REPOST_WINDOW_MS + 1)
    );
    const res = await sync.applyLiveDeletes({
      channelId: CHANNEL_A,
      deletedMessageIds: [orig1, orig2],
      evidence: {
        observedBefore,
        complete: true,
        messages: [
          { discordMessageId: copy1, foreignWebhook: { applicationId: PLURALKIT_APP_ID } },
          { discordMessageId: copy2, foreignWebhook: { applicationId: PLURALKIT_APP_ID } },
        ],
      },
    });

    expect(res).toEqual({
      forgotten: 0,
      needsEvidence: [],
      deferred: [orig1, orig2],
      unmatched: [],
    });

    const moved = await prisma.conversationHistory.findUniqueOrThrow({ where: { id: row1.id } });
    expect(moved.deletedAt).toBeNull();
    expect(moved.discordMessageId).toEqual([copy1, orig1]);

    const stayed = await prisma.conversationHistory.findUniqueOrThrow({ where: { id: row2.id } });
    expect(stayed.deletedAt).toBeNull();
    expect(stayed.discordMessageId).toEqual([orig2]);
    expect(lookupMock).toHaveBeenCalledTimes(2);

    // A later runSync on the same ConversationSyncService reuses settledCopies for copy1.
    // Seed a second user row for another character holding orig1 and verify runSync moves it
    // without re-calling PluralKit for copy1.
    await seedRow({
      personalityId: PERSONALITY_B,
      role: MessageRole.User,
      discordMessageIds: [orig1],
      seconds: 10,
    });
    lookupMock.mockClear();
    const syncRes = await sync.runSync(CHANNEL_A, PERSONALITY_B, [
      { id: idAt(0), content: 'earlier', createdAt: at(0) },
      {
        id: copy1,
        content: 'sample text',
        createdAt: at(11),
        foreignWebhook: { applicationId: PLURALKIT_APP_ID },
      },
      { id: idAt(60), content: 'later', createdAt: at(60) },
    ]);
    expect(syncRes).toEqual({ updated: 0, deleted: 0 });
    expect(lookupMock).not.toHaveBeenCalled();
  });

  it('T8b: moved user row ignores original id and judges copy id normally', async () => {
    const orig = idAt(10);
    const copy = idAt(11);
    const row = await seedRow({
      role: MessageRole.User,
      discordMessageIds: [copy, orig],
      seconds: 10,
    });

    const origRes = await sync.applyLiveDeletes({
      channelId: CHANNEL_A,
      deletedMessageIds: [orig],
    });
    expect(origRes).toEqual({ forgotten: 0, needsEvidence: [], deferred: [orig], unmatched: [] });
    const afterOrig = await prisma.conversationHistory.findUniqueOrThrow({ where: { id: row.id } });
    expect(afterOrig.deletedAt).toBeNull();
    expect(afterOrig.messageMetadata).toEqual({});

    // Reporting copy without evidence -> needsEvidence
    const copyNeed = await sync.applyLiveDeletes({
      channelId: CHANNEL_A,
      deletedMessageIds: [copy],
    });
    expect(copyNeed).toEqual({ forgotten: 0, needsEvidence: [copy], deferred: [], unmatched: [] });

    // Reporting copy with valid evidence -> forgotten
    const observedBefore = String(
      msToSnowflake(BASE_MS + 11_000 + PROXY_REPOST.REPOST_WINDOW_MS + 1)
    );
    const copyGone = await sync.applyLiveDeletes({
      channelId: CHANNEL_A,
      deletedMessageIds: [copy],
      evidence: { observedBefore, complete: true, messages: [] },
    });
    expect(copyGone).toEqual({ forgotten: 1, needsEvidence: [], deferred: [], unmatched: [] });
    const afterCopy = await prisma.conversationHistory.findUniqueOrThrow({ where: { id: row.id } });
    expect(afterCopy.deletedAt).toBeInstanceOf(Date);
  });

  it('T9: forgets unpinned memory and pending row, preserves pinned memory, retires facts, and marks digest pending', async () => {
    const triggerId = idAt(10);
    const unpinnedMemId = uuid(100);
    const pinnedMemId = uuid(101);
    const pendingId = uuid(102);
    const factId = uuid(103);

    await seedRow({
      role: MessageRole.User,
      discordMessageIds: [triggerId],
      content: 'delete me',
      seconds: 10,
    });
    await prisma.memory.createMany({
      data: [
        {
          id: unpinnedMemId,
          personaId: PERSONA_ID,
          personalityId: PERSONALITY_A,
          content: '{user}: delete me\n{assistant}: ok',
          senders: [],
          channelId: CHANNEL_A,
          messageIds: [triggerId],
          isLocked: false,
        },
        {
          id: pinnedMemId,
          personaId: PERSONA_ID,
          personalityId: PERSONALITY_A,
          content: '{user}: delete me\n{assistant}: pinned',
          senders: [],
          channelId: CHANNEL_A,
          messageIds: [triggerId],
          isLocked: true,
        },
      ],
    });
    await prisma.pendingMemory.create({
      data: {
        id: pendingId,
        personaId: PERSONA_ID,
        personalityId: PERSONALITY_A,
        text: '{user}: delete me\n{assistant}: pending',
        metadata: { messageIds: [triggerId] },
      },
    });
    await prisma.memoryFact.create({
      data: {
        id: factId,
        personalityId: PERSONALITY_A,
        personaId: PERSONA_ID,
        statement: 'Fact from deleted message',
        tier: 'observed',
        isLocked: false,
        sourceMemoryIds: [unpinnedMemId],
      },
    });
    await prisma.personaPersonalityDigest.create({
      data: {
        id: uuid(104),
        personaId: PERSONA_ID,
        personalityId: PERSONALITY_A,
        sourceRowIds: [],
        digestText: 'Existing digest',
        digestStatus: 'done',
      },
    });

    const observedBefore = String(
      msToSnowflake(BASE_MS + 10_000 + PROXY_REPOST.REPOST_WINDOW_MS + 1)
    );
    const res = await sync.applyLiveDeletes({
      channelId: CHANNEL_A,
      deletedMessageIds: [triggerId],
      evidence: { observedBefore, complete: true, messages: [] },
    });

    expect(res).toEqual({ forgotten: 1, needsEvidence: [], deferred: [], unmatched: [] });
    const unpinned = await prisma.memory.findUniqueOrThrow({ where: { id: unpinnedMemId } });
    const pinned = await prisma.memory.findUniqueOrThrow({ where: { id: pinnedMemId } });
    const pending = await prisma.pendingMemory.findUnique({ where: { id: pendingId } });
    const fact = await prisma.memoryFact.findUniqueOrThrow({ where: { id: factId } });
    const digest = await prisma.personaPersonalityDigest.findFirstOrThrow({
      where: { personaId: PERSONA_ID, personalityId: PERSONALITY_A },
    });

    expect(unpinned.visibility).toBe('deleted');
    expect(pinned.visibility).toBe('normal');
    expect(pending).toBeNull();
    expect(fact.visibility).toBe('deleted');
    expect(digest.digestStatus).toBe('pending');
  });

  describe('stored quotes of unstored deleted messages', () => {
    const OLD_STAMP = new Date('2020-01-01T00:00:00.000Z');

    function quoteOf(discordMessageId: string, content: string): StoredReferencedMessage {
      return {
        discordMessageId,
        sourceChannelId: CHANNEL_A,
        authorUsername: 'otheruser',
        authorDisplayName: 'Other User',
        content,
        timestamp: at(0).toISOString(),
        locationContext: 'test',
      };
    }

    function makeSyncWithHooks() {
      const written: { memoryId: string; content: string }[] = [];
      const enqueued: {
        channelId: string;
        personalityId: string;
        sourceMemoryIds: string[];
      }[] = [];
      const service = new ConversationSyncService(prisma, lookupMock, {
        writeMemoryContent: async (memoryId, content) => {
          written.push({ memoryId, content });
          await prisma.memory.update({
            where: { id: memoryId },
            data: { content, factsExtractedAt: null },
          });
          return true;
        },
        enqueueFactExtraction: async params => {
          enqueued.push(params);
        },
      });
      return { service, written, enqueued };
    }

    it('clears an unstored message quote from another channel and character while keeping surviving quotes, and is idempotent', async () => {
      const unstoredDeletedId = idAt(10);
      const survivingQuotedId = idAt(15);
      const quotingMsgId = idAt(20);
      const deletedText = 'unstored deleted secret text';
      const survivingText = 'surviving sibling quote text';
      const survivingQuote = quoteOf(survivingQuotedId, survivingText);

      const quotingRow = await seedRow({
        channelId: CHANNEL_B,
        personalityId: PERSONALITY_B,
        role: MessageRole.User,
        discordMessageIds: [quotingMsgId],
        content: 'reacting to both quotes',
        seconds: 20,
        messageMetadata: {
          referencedMessages: [survivingQuote, quoteOf(unstoredDeletedId, deletedText)],
        },
      });

      const memId = uuid(200);
      const pendingId = uuid(201);
      await prisma.memory.create({
        data: {
          id: memId,
          personaId: PERSONA_ID,
          personalityId: PERSONALITY_B,
          channelId: CHANNEL_B,
          content: `{user}: reacting to both quotes\n\n[Referenced content: ${survivingText}\n\n${deletedText}]\n{assistant}: Noted.`,
          senders: [],
          messageIds: [quotingMsgId],
        },
      });
      await prisma.pendingMemory.create({
        data: {
          id: pendingId,
          personaId: PERSONA_ID,
          personalityId: PERSONALITY_B,
          text: `{user}: reacting to both quotes\n\n[Referenced content: ${survivingText}\n\n${deletedText}]\n{assistant}: Noted.`,
          metadata: { channelId: CHANNEL_B, messageIds: [quotingMsgId] },
        },
      });

      const { service, written } = makeSyncWithHooks();
      const firstResult = await service.applyLiveDeletes({
        channelId: CHANNEL_A,
        deletedMessageIds: [unstoredDeletedId],
      });

      expect(firstResult).toEqual({
        forgotten: 0,
        needsEvidence: [],
        deferred: [],
        unmatched: [unstoredDeletedId],
      });

      const afterFirstRow = await prisma.conversationHistory.findUniqueOrThrow({
        where: { id: quotingRow.id },
        select: { deletedAt: true, messageMetadata: true },
      });
      expect(afterFirstRow.deletedAt).toBeNull();
      expect(afterFirstRow.messageMetadata).toEqual({ referencedMessages: [survivingQuote] });

      const afterFirstMem = await prisma.memory.findUniqueOrThrow({ where: { id: memId } });
      expect(afterFirstMem.content).toBe(
        `{user}: reacting to both quotes\n\n[Referenced content: ${survivingText}]\n{assistant}: Noted.`
      );
      const afterFirstPending = await prisma.pendingMemory.findUniqueOrThrow({
        where: { id: pendingId },
      });
      expect(afterFirstPending.text).toBe(
        `{user}: reacting to both quotes\n\n[Referenced content: ${survivingText}]\n{assistant}: Noted.`
      );
      expect(written).toHaveLength(1);

      // Search every history row (content + metadata), memory, and pending row for the deleted text.
      const allHistory = await prisma.conversationHistory.findMany({
        select: { content: true, messageMetadata: true },
        take: 100,
      });
      const allMemories = await prisma.memory.findMany({ select: { content: true }, take: 100 });
      const allPendings = await prisma.pendingMemory.findMany({
        select: { text: true },
        take: 100,
      });
      const allTexts = [
        ...allHistory.map(r => `${r.content}\n${JSON.stringify(r.messageMetadata)}`),
        ...allMemories.map(m => m.content),
        ...allPendings.map(p => p.text),
      ];
      expect(allTexts.some(text => text.includes(deletedText))).toBe(false);

      // Re-stamp updated_at to an old sentinel before repeating so any write moves it visibly.
      await prisma.$executeRaw`
        UPDATE conversation_history SET updated_at = ${OLD_STAMP} WHERE id = ${quotingRow.id}::uuid
      `;
      const secondResult = await service.applyLiveDeletes({
        channelId: CHANNEL_A,
        deletedMessageIds: [unstoredDeletedId],
      });

      expect(secondResult).toEqual({
        forgotten: 0,
        needsEvidence: [],
        deferred: [],
        unmatched: [unstoredDeletedId],
      });
      const afterSecondRow = await prisma.conversationHistory.findUniqueOrThrow({
        where: { id: quotingRow.id },
        select: { messageMetadata: true, updatedAt: true },
      });
      expect(afterSecondRow.messageMetadata).toEqual({ referencedMessages: [survivingQuote] });
      expect(afterSecondRow.updatedAt.getTime()).toBe(OLD_STAMP.getTime());
      expect(written).toHaveLength(1);
    });

    it('handles a mixed batch with one stored reply and one unstored quoted message', async () => {
      const storedReplyId = idAt(10);
      const unstoredDeletedId = idAt(12);
      const quotingMsgId = idAt(20);
      const deletedText = 'mixed batch unstored secret';

      const replyRow = await seedRow({
        channelId: CHANNEL_A,
        personalityId: PERSONALITY_A,
        role: MessageRole.Assistant,
        discordMessageIds: [storedReplyId],
        content: 'stored assistant reply',
        seconds: 10,
      });
      const quotingRow = await seedRow({
        channelId: CHANNEL_B,
        personalityId: PERSONALITY_B,
        role: MessageRole.User,
        discordMessageIds: [quotingMsgId],
        content: 'quoting unstored message',
        seconds: 20,
        messageMetadata: {
          referencedMessages: [quoteOf(unstoredDeletedId, deletedText)],
        },
      });
      const memId = uuid(210);
      await prisma.memory.create({
        data: {
          id: memId,
          personaId: PERSONA_ID,
          personalityId: PERSONALITY_B,
          channelId: CHANNEL_B,
          content: `{user}: quoting unstored message\n\n[Referenced content: ${deletedText}]\n{assistant}: Heard.`,
          senders: [],
          messageIds: [quotingMsgId],
        },
      });

      const { service } = makeSyncWithHooks();
      const result = await service.applyLiveDeletes({
        channelId: CHANNEL_A,
        deletedMessageIds: [storedReplyId, unstoredDeletedId],
      });

      expect(result).toEqual({
        forgotten: 1,
        needsEvidence: [],
        deferred: [],
        unmatched: [unstoredDeletedId],
      });
      const afterReply = await prisma.conversationHistory.findUniqueOrThrow({
        where: { id: replyRow.id },
      });
      expect(afterReply.deletedAt).toBeInstanceOf(Date);
      const afterQuoting = await prisma.conversationHistory.findUniqueOrThrow({
        where: { id: quotingRow.id },
      });
      expect(afterQuoting.deletedAt).toBeNull();
      expect(afterQuoting.messageMetadata).toEqual({});
      const afterMem = await prisma.memory.findUniqueOrThrow({ where: { id: memId } });
      expect(afterMem.content).toBe('{user}: quoting unstored message\n{assistant}: Heard.');
    });

    it('finds a quoting row stamped 30 seconds before the unstored deleted message via the lead budget', async () => {
      const unstoredDeletedId = idAt(60);
      const quotingMsgId = idAt(61);
      const quotingRow = await seedRow({
        channelId: CHANNEL_B,
        personalityId: PERSONALITY_B,
        role: MessageRole.User,
        discordMessageIds: [quotingMsgId],
        content: 'clock-skewed quoting row',
        seconds: 30,
        messageMetadata: {
          referencedMessages: [quoteOf(unstoredDeletedId, 'deleted despite clock skew')],
        },
      });

      const result = await sync.applyLiveDeletes({
        channelId: CHANNEL_A,
        deletedMessageIds: [unstoredDeletedId],
      });

      expect(result).toEqual({
        forgotten: 0,
        needsEvidence: [],
        deferred: [],
        unmatched: [unstoredDeletedId],
      });
      const afterQuoting = await prisma.conversationHistory.findUniqueOrThrow({
        where: { id: quotingRow.id },
        select: { messageMetadata: true },
      });
      expect(afterQuoting.messageMetadata).toEqual({});
    });

    it('clears a quote of an unstored PluralKit original id without calling PluralKit lookup', async () => {
      const pkOriginalId = idAt(10);
      const quotingMsgId = idAt(20);
      const quotingRow = await seedRow({
        channelId: CHANNEL_B,
        personalityId: PERSONALITY_B,
        role: MessageRole.User,
        discordMessageIds: [quotingMsgId],
        content: 'quoting a proxied original',
        seconds: 20,
        messageMetadata: {
          referencedMessages: [quoteOf(pkOriginalId, 'pluralkit original quoted text')],
        },
      });

      const result = await sync.applyLiveDeletes({
        channelId: CHANNEL_A,
        deletedMessageIds: [pkOriginalId],
      });

      expect(result).toEqual({
        forgotten: 0,
        needsEvidence: [],
        deferred: [],
        unmatched: [pkOriginalId],
      });
      const afterQuoting = await prisma.conversationHistory.findUniqueOrThrow({
        where: { id: quotingRow.id },
        select: { deletedAt: true, messageMetadata: true },
      });
      expect(afterQuoting.deletedAt).toBeNull();
      expect(afterQuoting.messageMetadata).toEqual({});
      expect(lookupMock).not.toHaveBeenCalled();
    });

    it('retires unlocked derived facts and enqueues fact re-extraction when a quoting memory is rewritten', async () => {
      const unstoredDeletedId = idAt(10);
      const quotingMsgId = idAt(20);
      const deletedText = 'unstored quote carried into extracted fact';

      await seedRow({
        channelId: CHANNEL_B,
        personalityId: PERSONALITY_B,
        role: MessageRole.User,
        discordMessageIds: [quotingMsgId],
        content: 'reacting to quoted message',
        seconds: 20,
        messageMetadata: {
          referencedMessages: [quoteOf(unstoredDeletedId, deletedText)],
        },
      });

      const memId = uuid(220);
      const factId = uuid(221);
      await prisma.memory.create({
        data: {
          id: memId,
          personaId: PERSONA_ID,
          personalityId: PERSONALITY_B,
          channelId: CHANNEL_B,
          content: `{user}: reacting to quoted message\n\n[Referenced content: ${deletedText}]\n{assistant}: Noted.`,
          senders: [],
          messageIds: [quotingMsgId],
          factsExtractedAt: at(25),
        },
      });
      await prisma.memoryFact.create({
        data: {
          id: factId,
          personalityId: PERSONALITY_B,
          personaId: PERSONA_ID,
          statement: 'Fact derived from unstored quoted message',
          tier: 'observed',
          isLocked: false,
          sourceMemoryIds: [memId],
        },
      });

      const { service, enqueued } = makeSyncWithHooks();
      const result = await service.applyLiveDeletes({
        channelId: CHANNEL_A,
        deletedMessageIds: [unstoredDeletedId],
      });

      expect(result).toEqual({
        forgotten: 0,
        needsEvidence: [],
        deferred: [],
        unmatched: [unstoredDeletedId],
      });
      const afterFact = await prisma.memoryFact.findUniqueOrThrow({ where: { id: factId } });
      expect(afterFact.visibility).toBe('deleted');
      expect(enqueued).toEqual([
        {
          channelId: CHANNEL_B,
          personalityId: PERSONALITY_B,
          sourceMemoryIds: [memId],
        },
      ]);
    });

    it('bumps updated_at off an old stamp when stripping a stored quote', async () => {
      const unstoredDeletedId = idAt(10);
      const quotingMsgId = idAt(20);
      const quotingRow = await seedRow({
        channelId: CHANNEL_B,
        personalityId: PERSONALITY_B,
        role: MessageRole.User,
        discordMessageIds: [quotingMsgId],
        content: 'quoting an unstored message',
        seconds: 20,
        messageMetadata: {
          referencedMessages: [quoteOf(unstoredDeletedId, 'quote to strip with timestamp bump')],
        },
      });

      await prisma.$executeRaw`
        UPDATE conversation_history SET updated_at = ${OLD_STAMP} WHERE id = ${quotingRow.id}::uuid
      `;

      const result = await sync.applyLiveDeletes({
        channelId: CHANNEL_A,
        deletedMessageIds: [unstoredDeletedId],
      });

      expect(result).toEqual({
        forgotten: 0,
        needsEvidence: [],
        deferred: [],
        unmatched: [unstoredDeletedId],
      });
      const afterQuoting = await prisma.conversationHistory.findUniqueOrThrow({
        where: { id: quotingRow.id },
        select: { messageMetadata: true, updatedAt: true },
      });
      expect(afterQuoting.messageMetadata).toEqual({});
      expect(afterQuoting.updatedAt.getTime()).toBeGreaterThan(OLD_STAMP.getTime());
    });
  });
});
