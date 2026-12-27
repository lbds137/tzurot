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
import { moveRowsToCopy } from './proxyReposts.js';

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
  let onLookup: ((id: string) => Promise<void>) | null;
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
    onLookup = null;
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
        if (onLookup !== null) {
          await onLookup(id);
        }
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
    messageId: string,
    personalityId = PERSONALITY
  ): Promise<{ memoryId: string; factId: string }> {
    const memoryId = uuid(nextId++);
    const factId = uuid(nextId++);
    await prisma.memory.create({
      data: {
        id: memoryId,
        personaId: PERSONA,
        personalityId,
        content: `memory ${memoryId}`,
        senders: [],
        channelId: CHANNEL,
        messageIds: [messageId],
      },
    });
    await prisma.memoryFact.create({
      data: {
        id: factId,
        personalityId,
        personaId: PERSONA,
        statement: 'Fact from deferred message',
        tier: 'observed',
        isLocked: false,
        sourceMemoryIds: [memoryId],
      },
    });
    return { memoryId, factId };
  }

  async function pendingOf(messageId: string, personalityId = PERSONALITY): Promise<void> {
    await prisma.pendingMemory.create({
      data: {
        id: uuid(nextId++),
        personaId: PERSONA,
        personalityId,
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

  it('prunes 10 ruled-out candidates on sweep 1 for a 12-candidate head row and settles it on sweep 2', async () => {
    const original = await userRow(0);
    const row = await rowOf(original);
    const candidates = Array.from({ length: PROXY_REPOST.DEFERRED_SWEEP_MAX_LOOKUPS + 2 }, (_, i) =>
      idAt(i + 1)
    );
    const matchingCopy = candidates[candidates.length - 1];
    answers.set(matchingCopy, { kind: 'found', copyId: matchingCopy, originalId: original });

    await prisma.$executeRaw`
      UPDATE conversation_history
      SET message_metadata = ${JSON.stringify({
        proxyRepostDeferral: {
          deferredAt: NOW.toISOString(),
          deferredMessageId: original,
          candidateCopyIds: candidates,
          copyMayFollow: false,
        },
      })}::jsonb
      WHERE id = ${row.id}::uuid
    `;

    // Sweep 1 checks the first 10 candidates (all not-found), prunes them, and stops at budget.
    const sweep1 = await sync.settleDeferredRows(NOW.getTime() + 60 * 60_000);
    expect(sweep1).toEqual({
      scanned: 1,
      kept: 0,
      forgotten: 0,
      stillDeferred: 1,
      cleared: 0,
    });
    const afterSweep1 = await rowOf(original);
    expect(
      (afterSweep1.messageMetadata as { proxyRepostDeferral?: { candidateCopyIds: string[] } })
        ?.proxyRepostDeferral?.candidateCopyIds
    ).toEqual(candidates.slice(PROXY_REPOST.DEFERRED_SWEEP_MAX_LOOKUPS));

    // Sweep 2 checks the remaining 2 candidates, finds matchingCopy, and moves the row.
    const sweep2 = await sync.settleDeferredRows(NOW.getTime() + 2 * 60 * 60_000);
    expect(sweep2).toEqual({
      scanned: 1,
      kept: 1,
      forgotten: 0,
      stillDeferred: 0,
      cleared: 0,
    });
    const afterSweep2 = await rowOf(original);
    expect(afterSweep2.discordMessageId).toEqual([matchingCopy, original]);
    expect(
      (afterSweep2.messageMetadata as Record<string, unknown> | null)?.proxyRepostDeferral
    ).toBeUndefined();
  });

  it('preserves a row, its memory, and pending memory when moveRowsToCopy runs concurrently during sweep judgment', async () => {
    const original = await userRow(0);
    const { memoryId } = await memoryWithFactOf(original);
    await pendingOf(original);
    const copy = repost(1);

    // Defer the row inside the 10s repost window.
    await sync.runSync(CHANNEL, PERSONALITY, [plain(-60)], idAt(5));

    // While the 24h sweep is judging `original`, a concurrent sync/live-delete moves the row to `copy`.
    let movedConcurrently = false;
    onLookup = async () => {
      if (!movedConcurrently) {
        movedConcurrently = true;
        await moveRowsToCopy(prisma, {
          channelId: CHANNEL,
          originalId: original,
          copyId: copy.id,
        });
      }
    };

    const settled = await sync.settleDeferredRows(
      NOW.getTime() + PROXY_REPOST.DEFERRED_SETTLE_AFTER_MS
    );

    expect(settled.forgotten).toBe(0);
    const survivor = await rowOf(original);
    expect(survivor.deletedAt).toBeNull();
    expect(survivor.discordMessageId).toEqual([copy.id, original]);
    expect((await prisma.memory.findUniqueOrThrow({ where: { id: memoryId } })).visibility).toBe(
      'normal'
    );
    expect(await prisma.pendingMemory.count()).toBe(1);
  });

  it('safely ignores live user rows carrying non-object JSONB or NULL message_metadata', async () => {
    const arrMsg = await userRow(1);
    const strMsg = await userRow(2);
    const nullMsg = await userRow(3);
    const arrRow = await rowOf(arrMsg);
    const strRow = await rowOf(strMsg);
    const nullRow = await rowOf(nullMsg);

    await prisma.$executeRaw`
      UPDATE conversation_history SET message_metadata = '[]'::jsonb WHERE id = ${arrRow.id}::uuid
    `;
    await prisma.$executeRaw`
      UPDATE conversation_history SET message_metadata = '"str"'::jsonb WHERE id = ${strRow.id}::uuid
    `;
    await prisma.$executeRaw`
      UPDATE conversation_history SET message_metadata = NULL WHERE id = ${nullRow.id}::uuid
    `;

    const settled = await sync.settleDeferredRows(NOW.getTime() + 60_000);
    expect(settled).toEqual({
      scanned: 0,
      kept: 0,
      forgotten: 0,
      stillDeferred: 0,
      cleared: 0,
    });
  });

  it('counts kept=1 and cleared=1 when two sibling personality rows for the same message are both deferred in one batch', async () => {
    const original = await userRow(0, { personalityId: PERSONALITY });
    await userRow(0, { personalityId: OTHER_PERSONALITY });
    const copy = repost(1);
    answers.set(copy.id, UNAVAILABLE);

    // Both personalities defer the same original Discord message.
    await syncSeeing([copy], PERSONALITY);
    await syncSeeing([copy], OTHER_PERSONALITY);

    answers.set(copy.id, { kind: 'found', copyId: copy.id, originalId: original });
    const settled = await sync.settleDeferredRows(NOW.getTime() + 60 * 60_000);

    expect(settled).toEqual({
      scanned: 2,
      kept: 1,
      forgotten: 0,
      stillDeferred: 0,
      cleared: 1,
    });
    for (const personalityId of [PERSONALITY, OTHER_PERSONALITY]) {
      const moved = await rowOf(original, personalityId);
      expect(moved.discordMessageId).toEqual([copy.id, original]);
      expect(
        (moved.messageMetadata as Record<string, unknown> | null)?.proxyRepostDeferral
      ).toBeUndefined();
    }
  });

  it.each([
    ['matched candidate row first, empty copyMayFollow row second', true],
    ['empty copyMayFollow row first, matched candidate row second', false],
  ] as const)(
    'preserves both characters rows, memories, and pending memories in one 24h+ sweep when sibling rows hold different candidates (%s)',
    async (_label, candidateRowFirst) => {
      const original = await userRow(0, { personalityId: PERSONALITY });
      await userRow(0, { personalityId: OTHER_PERSONALITY });
      const copy = repost(1);
      const memA = await memoryWithFactOf(original, PERSONALITY);
      const memB = await memoryWithFactOf(original, OTHER_PERSONALITY);
      await pendingOf(original, PERSONALITY);
      await pendingOf(original, OTHER_PERSONALITY);

      const rowA = await rowOf(original, PERSONALITY);
      const rowB = await rowOf(original, OTHER_PERSONALITY);
      const earlier = new Date(NOW.getTime() - 1_000).toISOString();
      const later = NOW.toISOString();

      await prisma.$executeRaw`
        UPDATE conversation_history
        SET message_metadata = ${JSON.stringify({
          proxyRepostDeferral: {
            deferredAt: candidateRowFirst ? earlier : later,
            deferredMessageId: original,
            candidateCopyIds: [copy.id],
            copyMayFollow: false,
          },
        })}::jsonb
        WHERE id = ${rowA.id}::uuid
      `;
      await prisma.$executeRaw`
        UPDATE conversation_history
        SET message_metadata = ${JSON.stringify({
          proxyRepostDeferral: {
            deferredAt: candidateRowFirst ? later : earlier,
            deferredMessageId: original,
            candidateCopyIds: [],
            copyMayFollow: true,
          },
        })}::jsonb
        WHERE id = ${rowB.id}::uuid
      `;

      // PluralKit knows the copy id, while originalId returns not-found (so row B alone would judge 'gone' at 24h).
      answers.set(copy.id, { kind: 'found', copyId: copy.id, originalId: original });

      const settled = await sync.settleDeferredRows(
        NOW.getTime() + PROXY_REPOST.DEFERRED_SETTLE_AFTER_MS
      );

      expect(settled.forgotten).toBe(0);
      expect(settled.kept).toBe(1);
      for (const personalityId of [PERSONALITY, OTHER_PERSONALITY]) {
        const moved = await rowOf(original, personalityId);
        expect(moved.deletedAt).toBeNull();
        expect(moved.discordMessageId).toEqual([copy.id, original]);
        expect(
          (moved.messageMetadata as Record<string, unknown> | null)?.proxyRepostDeferral
        ).toBeUndefined();
      }
      expect(
        (await prisma.memory.findUniqueOrThrow({ where: { id: memA.memoryId } })).visibility
      ).toBe('normal');
      expect(
        (await prisma.memory.findUniqueOrThrow({ where: { id: memB.memoryId } })).visibility
      ).toBe('normal');
      expect(await prisma.pendingMemory.count()).toBe(2);
    }
  );

  it('rotates past 10 <24h copyMayFollow rows via lastCheckedAt so row 11 settles on sweep 2', async () => {
    const count = PROXY_REPOST.DEFERRED_SWEEP_MAX_LOOKUPS;
    const originals: string[] = [];
    for (let i = 0; i < count + 1; i++) {
      const orig = await userRow(i * 2);
      originals.push(orig);
      const row = await rowOf(orig);
      await prisma.$executeRaw`
        UPDATE conversation_history
        SET message_metadata = ${JSON.stringify({
          proxyRepostDeferral: {
            deferredAt: new Date(NOW.getTime() + i * 1_000).toISOString(),
            deferredMessageId: orig,
            candidateCopyIds: [],
            copyMayFollow: true,
          },
        })}::jsonb
        WHERE id = ${row.id}::uuid
      `;
    }

    const row11Original = originals[count];
    const row11Copy = idAt(count * 2 + 1);
    answers.set(row11Original, { kind: 'found', copyId: row11Copy, originalId: row11Original });

    // Sweep 1 checks rows 1..10 (all not-found), stamps lastCheckedAt on them, and leaves row 11 untouched.
    const sweep1Time = NOW.getTime() + 60 * 60_000;
    const sweep1 = await sync.settleDeferredRows(sweep1Time);
    expect(sweep1).toEqual({
      scanned: count + 1,
      kept: 0,
      forgotten: 0,
      stillDeferred: count + 1,
      cleared: 0,
    });
    expect(asked).toEqual(originals.slice(0, count));
    for (const orig of originals.slice(0, count)) {
      const row = await rowOf(orig);
      expect(
        (row.messageMetadata as { proxyRepostDeferral?: { lastCheckedAt?: string } })
          ?.proxyRepostDeferral?.lastCheckedAt
      ).toBe(new Date(sweep1Time).toISOString());
    }
    expect(
      (
        (await rowOf(row11Original)).messageMetadata as {
          proxyRepostDeferral?: { lastCheckedAt?: string };
        }
      )?.proxyRepostDeferral?.lastCheckedAt
    ).toBeUndefined();

    // Sweep 2 checks unchecked row 11 FIRST, finds its copy, and settles it.
    asked = [];
    const sweep2Time = NOW.getTime() + 2 * 60 * 60_000;
    const sweep2 = await sync.settleDeferredRows(sweep2Time);
    expect(asked[0]).toBe(row11Original);
    expect(sweep2).toEqual({
      scanned: count + 1,
      kept: 1,
      forgotten: 0,
      stillDeferred: count,
      cleared: 0,
    });
    const moved11 = await rowOf(row11Original);
    expect(moved11.deletedAt).toBeNull();
    expect(moved11.discordMessageId).toEqual([row11Copy, row11Original]);
    expect(
      (moved11.messageMetadata as Record<string, unknown> | null)?.proxyRepostDeferral
    ).toBeUndefined();
  });

  it('leaves updated_at unchanged when a sweep stamps lastCheckedAt or prunes ruled-out candidates', async () => {
    const stampOnlyOrig = await userRow(0);
    const pruneOrig = await userRow(10);
    const ruledOutCopy = idAt(11);
    const historicalUpdatedAt = new Date('2026-06-01T08:00:00.000Z');

    const stampRow = await rowOf(stampOnlyOrig);
    const pruneRow = await rowOf(pruneOrig);
    await prisma.$executeRaw`
      UPDATE conversation_history
      SET message_metadata = ${JSON.stringify({
        proxyRepostDeferral: {
          deferredAt: NOW.toISOString(),
          deferredMessageId: stampOnlyOrig,
          candidateCopyIds: [],
          copyMayFollow: true,
        },
      })}::jsonb,
          updated_at = ${historicalUpdatedAt}
      WHERE id = ${stampRow.id}::uuid
    `;
    await prisma.$executeRaw`
      UPDATE conversation_history
      SET message_metadata = ${JSON.stringify({
        proxyRepostDeferral: {
          deferredAt: NOW.toISOString(),
          deferredMessageId: pruneOrig,
          candidateCopyIds: [ruledOutCopy],
          copyMayFollow: true,
        },
      })}::jsonb,
          updated_at = ${historicalUpdatedAt}
      WHERE id = ${pruneRow.id}::uuid
    `;

    const sweepTime = NOW.getTime() + 60 * 60_000;
    const summary = await sync.settleDeferredRows(sweepTime);
    expect(summary).toEqual({
      scanned: 2,
      kept: 0,
      forgotten: 0,
      stillDeferred: 2,
      cleared: 0,
    });

    const afterStamp = await prisma.conversationHistory.findUniqueOrThrow({
      where: { id: stampRow.id },
      select: { updatedAt: true, messageMetadata: true },
    });
    const afterPrune = await prisma.conversationHistory.findUniqueOrThrow({
      where: { id: pruneRow.id },
      select: { updatedAt: true, messageMetadata: true },
    });
    expect(afterStamp.updatedAt.toISOString()).toBe(historicalUpdatedAt.toISOString());
    expect(
      (afterStamp.messageMetadata as { proxyRepostDeferral?: { lastCheckedAt?: string } })
        ?.proxyRepostDeferral?.lastCheckedAt
    ).toBe(new Date(sweepTime).toISOString());
    expect(afterPrune.updatedAt.toISOString()).toBe(historicalUpdatedAt.toISOString());
    expect(
      (
        afterPrune.messageMetadata as {
          proxyRepostDeferral?: { lastCheckedAt?: string; candidateCopyIds?: string[] };
        }
      )?.proxyRepostDeferral
    ).toMatchObject({
      lastCheckedAt: new Date(sweepTime).toISOString(),
      candidateCopyIds: [],
    });
  });

  it('protects a row without deferredMessageId when a concurrent move lands before forgetDeletedMessages', async () => {
    const original = await userRow(0);
    const copy = idAt(1);
    const { memoryId } = await memoryWithFactOf(original);
    const row = await rowOf(original);
    // Corrupt deferral lacks deferredMessageId; fallback guard must use row.discordMessageId[0].
    await prisma.$executeRaw`
      UPDATE conversation_history
      SET message_metadata = ${JSON.stringify({
        proxyRepostDeferral: { deferredAt: 'not-a-date' },
      })}::jsonb
      WHERE id = ${row.id}::uuid
    `;

    // Simulate a concurrent move that updates discordMessageId without removing the corrupt key
    // during the sweep's lookup, before the locked recheck runs.
    onLookup = async () => {
      await prisma.conversationHistory.update({
        where: { id: row.id },
        data: { discordMessageId: [copy, original] },
      });
    };

    const settledAt = row.createdAt.getTime() + PROXY_REPOST.DEFERRED_SETTLE_AFTER_MS + 60_000;
    const summary = await sync.settleDeferredRows(settledAt);
    expect(summary.forgotten).toBe(0);

    const after = await rowOf(original);
    expect(after.deletedAt).toBeNull();
    expect(after.discordMessageId).toEqual([copy, original]);
    expect((await prisma.memory.findUniqueOrThrow({ where: { id: memoryId } })).visibility).toBe(
      'normal'
    );
  });
});
