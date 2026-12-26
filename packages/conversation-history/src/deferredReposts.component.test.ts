/**
 * Component test: deferred PluralKit-missing user rows persist deferral
 * metadata, settle without needing a Discord snapshot, share a 429 cooldown,
 * keep reposted rows and their memories, and forget unanswered rows at 24h.
 *
 * Real chain through `ConversationSyncService` (`runSync`, `applyLiveDeletes`,
 * `settleDeferredRows`) against PGlite; only the PluralKit lookup, edit hooks,
 * and logger are fakes, and the clock's `Date` is controlled.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';

vi.mock('@tzurot/common-types/utils/logger', async importOriginal => {
  const actual = await importOriginal<typeof import('@tzurot/common-types/utils/logger')>();
  return {
    ...actual,
    createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  };
});

import type { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { MessageRole } from '@tzurot/common-types/constants/message';
import { PLURALKIT_APP_ID } from '@tzurot/common-types/constants/proxyBots';
import { PROXY_REPOST } from '@tzurot/common-types/constants/timing';
import type { ObservedSyncMessage } from '@tzurot/common-types/services/conversationSyncDiff';
import type { ProxyMessageLookupResult } from '@tzurot/common-types/services/pluralKitMessageLookup';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import { ConversationHistoryService } from './ConversationHistoryService.js';
import { ConversationSyncService } from './ConversationSyncService.js';
import { type ConversationSyncEditHooks } from './memoryEditPropagation.js';

const uuid = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const USER = uuid(1);
const PERSONA = uuid(2);
const PERSONALITY = uuid(3);
const OTHER_PERSONALITY = uuid(5);
const CHANNEL = '123456789012345678';
const NOW = new Date('2026-06-01T12:00:00.000Z');
const STORED_TEXT = 'lu: hello there';

const UNAVAILABLE: ProxyMessageLookupResult = { kind: 'unavailable', rateLimited: false };
const RATE_LIMITED: ProxyMessageLookupResult = { kind: 'unavailable', rateLimited: true };

const snowflakeAt = (at: Date) => ((BigInt(at.getTime()) - 1420070400000n) << 22n).toString();

describe('settling deferred PluralKit-missing user rows (component)', () => {
  let prisma: PrismaClient;
  let pglite: PGlite;
  let sync: ConversationSyncService;
  let history: ConversationHistoryService;
  let nextId: number;
  let base: number;
  const answers = new Map<string, ProxyMessageLookupResult>();
  let asked: string[];
  let editHooks: {
    writeMemoryContent: ReturnType<typeof vi.fn<ConversationSyncEditHooks['writeMemoryContent']>>;
    enqueueFactExtraction: ReturnType<
      typeof vi.fn<NonNullable<ConversationSyncEditHooks['enqueueFactExtraction']>>
    >;
  };

  const at = (seconds: number) => new Date(base + seconds * 1000);
  const idAt = (seconds: number) => snowflakeAt(at(seconds));

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;
    await seedUserWithPersona(prisma, {
      userId: USER,
      personaId: PERSONA,
      discordId: '111111111111111111',
    });
    for (const [id, slug] of [
      [PERSONALITY, 'testbot'],
      [OTHER_PERSONALITY, 'otherbot'],
    ]) {
      await prisma.$executeRaw`
        INSERT INTO personalities
          (id, name, slug, character_info, personality_traits, owner_id, updated_at)
        VALUES (${id}::uuid, ${slug}, ${slug}, 'info', 'traits', ${USER}::uuid, NOW())
      `;
    }
    history = new ConversationHistoryService(prisma);
  }, 30000);

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    await prisma.memoryFact.deleteMany();
    await prisma.memory.deleteMany();
    await prisma.pendingMemory.deleteMany();
    await prisma.conversationHistory.deleteMany();
    answers.clear();
    asked = [];
    nextId = 200;
    base = NOW.getTime() - 60 * 60_000;
    editHooks = {
      writeMemoryContent: vi.fn().mockResolvedValue(true),
      enqueueFactExtraction: vi.fn().mockResolvedValue(undefined),
    };
    sync = new ConversationSyncService(
      prisma,
      async id => {
        asked.push(id);
        return answers.get(id) ?? { kind: 'not-found' };
      },
      editHooks
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  }, 30000);

  async function userRow(
    seconds: number,
    options: { personalityId?: string; messageMetadata?: Record<string, unknown> } = {}
  ): Promise<string> {
    const discordMessageId = idAt(seconds);
    await history.addMessage({
      channelId: CHANNEL,
      personalityId: options.personalityId ?? PERSONALITY,
      personaId: PERSONA,
      role: MessageRole.User,
      content: STORED_TEXT,
      guildId: null,
      discordMessageId,
      timestamp: at(seconds),
      ...(options.messageMetadata !== undefined && { messageMetadata: options.messageMetadata }),
    });
    return discordMessageId;
  }

  async function memoryWithFactOf(
    messageId: string
  ): Promise<{ memoryId: string; factId: string }> {
    const memoryId = uuid(nextId++);
    const factId = uuid(nextId++);
    await prisma.memory.create({
      data: {
        id: memoryId,
        personaId: PERSONA,
        personalityId: PERSONALITY,
        content: `memory ${memoryId}`,
        senders: [],
        channelId: CHANNEL,
        messageIds: [messageId],
      },
    });
    await prisma.memoryFact.create({
      data: {
        id: factId,
        personalityId: PERSONALITY,
        personaId: PERSONA,
        statement: 'Fact from deferred message',
        tier: 'observed',
        isLocked: false,
        sourceMemoryIds: [memoryId],
      },
    });
    return { memoryId, factId };
  }

  async function pendingOf(messageId: string): Promise<void> {
    await prisma.pendingMemory.create({
      data: {
        id: uuid(nextId++),
        personaId: PERSONA,
        personalityId: PERSONALITY,
        text: 'waiting',
        metadata: { channelId: CHANNEL, messageIds: [messageId] },
      },
    });
  }

  const repost = (seconds: number): ObservedSyncMessage => ({
    id: idAt(seconds),
    content: 'hello there',
    createdAt: at(seconds),
    foreignWebhook: { applicationId: PLURALKIT_APP_ID },
  });
  const plain = (seconds: number): ObservedSyncMessage => ({
    id: idAt(seconds),
    content: 'unstored message',
    createdAt: at(seconds),
  });
  const syncSeeing = (posts: ObservedSyncMessage[], personalityId = PERSONALITY) =>
    sync.runSync(CHANNEL, personalityId, [plain(-60), ...posts, plain(600)]);
  const rowOf = (discordId: string, personalityId = PERSONALITY) =>
    prisma.conversationHistory.findFirstOrThrow({
      where: { personalityId, discordMessageId: { has: discordId } },
    });

  it('persists deferral metadata, preserves earliest deferredAt, merges candidates, and clears copyMayFollow on a full-window pass', async () => {
    const original = await userRow(0, { messageMetadata: { incognito: true } });
    const copy1 = repost(1);
    const copy2 = repost(2);
    answers.set(copy1.id, UNAVAILABLE);
    answers.set(copy2.id, UNAVAILABLE);

    // First sync ends inside the 10s repost window -> copyMayFollow: true, candidateCopyIds: [copy1].
    await sync.runSync(CHANNEL, PERSONALITY, [plain(-60), copy1], idAt(5));
    const firstRow = await rowOf(original);
    expect(firstRow.messageMetadata).toEqual({
      incognito: true,
      proxyRepostDeferral: {
        deferredAt: NOW.toISOString(),
        deferredMessageId: original,
        candidateCopyIds: [copy1.id],
        copyMayFollow: true,
      },
    });

    // 10 minutes later, a full-window sync sees copy1 and copy2 -> preserves earliest deferredAt,
    // merges candidateCopyIds, and latches copyMayFollow to false.
    vi.setSystemTime(NOW.getTime() + 10 * 60_000);
    await syncSeeing([copy1, copy2]);
    const secondRow = await rowOf(original);
    expect(secondRow.messageMetadata).toEqual({
      incognito: true,
      proxyRepostDeferral: {
        deferredAt: NOW.toISOString(),
        deferredMessageId: original,
        candidateCopyIds: [copy1.id, copy2.id],
        copyMayFollow: false,
      },
    });
  });

  it('settles via stored candidateCopyIds with NO snapshot when PluralKit later answers found, clearing deferral atomically', async () => {
    const original = await userRow(0, { messageMetadata: { incognito: false } });
    await userRow(0, { personalityId: OTHER_PERSONALITY });
    const { memoryId } = await memoryWithFactOf(original);
    await pendingOf(original);
    const copy = repost(1);
    answers.set(copy.id, UNAVAILABLE);

    expect((await syncSeeing([copy])).deleted).toBe(0);
    expect((await rowOf(original)).messageMetadata as Record<string, unknown>).toHaveProperty(
      'proxyRepostDeferral'
    );

    // Message leaves fetched history; later PluralKit recovers and answers found.
    answers.set(copy.id, { kind: 'found', copyId: copy.id, originalId: original });
    const settled = await sync.settleDeferredRows(NOW.getTime() + 60 * 60_000);

    expect(settled).toEqual({
      scanned: 1,
      kept: 1,
      forgotten: 0,
      stillDeferred: 0,
      cleared: 0,
    });
    for (const personalityId of [PERSONALITY, OTHER_PERSONALITY]) {
      const moved = await rowOf(original, personalityId);
      expect(moved.deletedAt).toBeNull();
      expect(moved.discordMessageId).toEqual([copy.id, original]);
      expect(
        (moved.messageMetadata as Record<string, unknown> | null)?.proxyRepostDeferral
      ).toBeUndefined();
    }
    // Sibling metadata key survived clearing proxyRepostDeferral.
    expect((await rowOf(original)).messageMetadata).toEqual({ incognito: false });
    expect((await prisma.memory.findUniqueOrThrow({ where: { id: memoryId } })).visibility).toBe(
      'normal'
    );
    expect(await prisma.pendingMemory.count()).toBe(1);
  });

  it('keeps an unanswered row live at 23h59m and forgets row, memory, pending memory, and facts at >=24h', async () => {
    const original = await userRow(0);
    const { memoryId, factId } = await memoryWithFactOf(original);
    await pendingOf(original);

    // Snapshot ends inside the 10s window so the row is deferred with copyMayFollow: true.
    await sync.runSync(CHANNEL, PERSONALITY, [plain(-60)], idAt(5));

    // At 23h59m: PluralKit still gives 404 for originalId -> must NOT forget before 24h.
    const almost24h = NOW.getTime() + PROXY_REPOST.DEFERRED_SETTLE_AFTER_MS - 60_000;
    const beforeLimit = await sync.settleDeferredRows(almost24h);
    expect(beforeLimit).toEqual({
      scanned: 1,
      kept: 0,
      forgotten: 0,
      stillDeferred: 1,
      cleared: 0,
    });
    expect((await rowOf(original)).deletedAt).toBeNull();
    expect((await prisma.memory.findUniqueOrThrow({ where: { id: memoryId } })).visibility).toBe(
      'normal'
    );
    expect(await prisma.pendingMemory.count()).toBe(1);

    // At exactly 24h: still unanswered -> forgotten along with memory, pending memory, and facts.
    const at24h = NOW.getTime() + PROXY_REPOST.DEFERRED_SETTLE_AFTER_MS;
    const settled = await sync.settleDeferredRows(at24h);
    expect(settled).toEqual({
      scanned: 1,
      kept: 0,
      forgotten: 1,
      stillDeferred: 0,
      cleared: 0,
    });
    expect((await rowOf(original)).deletedAt).toBeInstanceOf(Date);
    expect((await prisma.memory.findUniqueOrThrow({ where: { id: memoryId } })).visibility).toBe(
      'deleted'
    );
    expect(await prisma.pendingMemory.count()).toBe(0);
    const fact = await prisma.memoryFact.findUniqueOrThrow({ where: { id: factId } });
    expect(fact.visibility).toBe('deleted');
  });

  it('forgets immediately before 24h when copyMayFollow is false and all candidate copies are ruled out', async () => {
    const original = await userRow(0);
    const { memoryId } = await memoryWithFactOf(original);
    const post = repost(1);
    answers.set(post.id, UNAVAILABLE);

    // Full-window sync defers because PluralKit was unavailable, with copyMayFollow: false.
    await syncSeeing([post]);

    // 5 minutes later PluralKit returns 404 for the old webhook post -> definitively deleted immediately.
    answers.delete(post.id);
    const settled = await sync.settleDeferredRows(NOW.getTime() + 5 * 60_000);

    expect(settled).toEqual({
      scanned: 1,
      kept: 0,
      forgotten: 1,
      stillDeferred: 0,
      cleared: 0,
    });
    expect((await rowOf(original)).deletedAt).toBeInstanceOf(Date);
    expect((await prisma.memory.findUniqueOrThrow({ where: { id: memoryId } })).visibility).toBe(
      'deleted'
    );
  });

  it('settles via originalId lookup when copyMayFollow was true and PluralKit later answers found', async () => {
    const original = await userRow(0);
    const copy = repost(1);

    // Early snapshot ends inside 10s repost window -> deferred with no candidates and copyMayFollow: true.
    await sync.runSync(CHANNEL, PERSONALITY, [plain(-60)], idAt(5));

    answers.set(original, { kind: 'found', copyId: copy.id, originalId: original });
    const settled = await sync.settleDeferredRows(NOW.getTime() + 5 * 60_000);

    expect(settled).toEqual({
      scanned: 1,
      kept: 1,
      forgotten: 0,
      stillDeferred: 0,
      cleared: 0,
    });
    expect((await rowOf(original)).discordMessageId).toEqual([copy.id, original]);
  });

  it('shares deferral persistence and 429 cooldown across runSync, applyLiveDeletes, and settleDeferredRows', async () => {
    const original = await userRow(0);
    const post = repost(1);
    answers.set(post.id, RATE_LIMITED);

    // applyLiveDeletes hits 429 -> defers row and sets shared cooldown.
    const liveResult = await sync.applyLiveDeletes({
      channelId: CHANNEL,
      deletedMessageIds: [original],
      evidence: {
        observedBefore: idAt(600),
        complete: true,
        messages: [
          {
            discordMessageId: post.id,
            foreignWebhook: { applicationId: PLURALKIT_APP_ID },
          },
        ],
      },
    });
    expect(liveResult.deferred).toEqual([original]);
    expect(asked).toEqual([post.id]);
    expect((await rowOf(original)).messageMetadata as Record<string, unknown>).toHaveProperty(
      'proxyRepostDeferral'
    );

    // Within cooldown: runSync and settleDeferredRows make zero lookups.
    vi.setSystemTime(NOW.getTime() + PROXY_REPOST.RATE_LIMIT_COOLDOWN_MS - 1_000);
    await syncSeeing([post]);
    await sync.settleDeferredRows(NOW.getTime() + PROXY_REPOST.RATE_LIMIT_COOLDOWN_MS - 1_000);
    expect(asked).toEqual([post.id]);

    // After cooldown: settleDeferredRows asks again and resolves the row.
    answers.set(post.id, { kind: 'found', copyId: post.id, originalId: original });
    const afterCooldown = NOW.getTime() + PROXY_REPOST.RATE_LIMIT_COOLDOWN_MS;
    const settled = await sync.settleDeferredRows(afterCooldown);
    expect(settled).toEqual({
      scanned: 1,
      kept: 1,
      forgotten: 0,
      stillDeferred: 0,
      cleared: 0,
    });
    expect(asked).toEqual([post.id, post.id]);
  });

  it('does not mistakenly clear an already-moved row that was later deleted on Discord', async () => {
    const original = await userRow(0);
    const copy = repost(1);
    answers.set(copy.id, { kind: 'found', copyId: copy.id, originalId: original });
    await syncSeeing([copy]);
    expect((await rowOf(original)).discordMessageId).toEqual([copy.id, original]);

    // Later the copy itself is deleted and deferred (snapshot ended inside 10s window of copy).
    await sync.runSync(CHANNEL, PERSONALITY, [plain(-60)], idAt(5));
    const deferred = await rowOf(original);
    expect(
      (deferred.messageMetadata as { proxyRepostDeferral?: { deferredMessageId?: string } })
        ?.proxyRepostDeferral?.deferredMessageId
    ).toBe(copy.id);

    // At 24h, settleDeferredRows forgets it rather than clearing it as rescued.
    const settled = await sync.settleDeferredRows(
      NOW.getTime() + PROXY_REPOST.DEFERRED_SETTLE_AFTER_MS
    );
    expect(settled).toEqual({
      scanned: 1,
      kept: 0,
      forgotten: 1,
      stillDeferred: 0,
      cleared: 0,
    });
    expect((await rowOf(original)).deletedAt).toBeInstanceOf(Date);
  });
});
