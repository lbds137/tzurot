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
});
