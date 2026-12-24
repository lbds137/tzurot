/**
 * Component test: a user message that PluralKit reposted keeps its history row and
 * its memory, and one that was really deleted is still forgotten.
 *
 * Real chain through `ConversationSyncService.runSync` against PGlite; only the
 * PluralKit lookup and the logger are fakes, and the clock's `Date` is fixed.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';

const { mockWarn } = vi.hoisted(() => ({ mockWarn: vi.fn() }));
vi.mock('@tzurot/common-types/utils/logger', async importOriginal => {
  const actual = await importOriginal<typeof import('@tzurot/common-types/utils/logger')>();
  return {
    ...actual,
    createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: mockWarn, error: vi.fn() }),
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
import { ConversationSyncService } from './ConversationSyncService.js';
import { ConversationHistoryService } from './ConversationHistoryService.js';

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

describe('keeping a reposted user message (component)', () => {
  let prisma: PrismaClient;
  let pglite: PGlite;
  let sync: ConversationSyncService;
  let history: ConversationHistoryService;
  let nextId: number;
  /** When second 0 of the test's channel is. An hour back, so a missing copy is no longer young. */
  let base: number;
  /** What PluralKit answers per copy id; an id without an entry is unknown to it. */
  const answers = new Map<string, ProxyMessageLookupResult>();
  /** The ids PluralKit was asked about, in order. */
  let asked: string[];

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
    await prisma.memory.deleteMany();
    await prisma.pendingMemory.deleteMany();
    await prisma.conversationHistory.deleteMany();
    mockWarn.mockClear();
    answers.clear();
    asked = [];
    nextId = 100;
    base = NOW.getTime() - 60 * 60_000;
    // A new service per test: it remembers settled answers.
    sync = new ConversationSyncService(prisma, async id => {
      asked.push(id);
      return answers.get(id) ?? { kind: 'not-found' };
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  }, 30000);

  /** Store a user message sent at `seconds` for one character; returns its Discord id. */
  async function userRow(seconds: number, personalityId = PERSONALITY): Promise<string> {
    const discordMessageId = idAt(seconds);
    await history.addMessage({
      channelId: CHANNEL,
      personalityId,
      personaId: PERSONA,
      role: MessageRole.User,
      content: STORED_TEXT,
      guildId: null,
      discordMessageId,
      timestamp: at(seconds),
    });
    return discordMessageId;
  }

  async function memoryOf(messageId: string): Promise<string> {
    const id = uuid(nextId++);
    await prisma.memory.create({
      data: {
        id,
        personaId: PERSONA,
        personalityId: PERSONALITY,
        content: `memory ${id}`,
        senders: [],
        channelId: CHANNEL,
        messageIds: [messageId],
      },
    });
    return id;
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

  /** A webhook post by PluralKit at `seconds`, as the snapshot shows it. */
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

  /** Sync a snapshot from second -60 to second 600 that shows these messages between. */
  const syncSeeing = (posts: ObservedSyncMessage[], personalityId = PERSONALITY) =>
    sync.runSync(CHANNEL, personalityId, [plain(-60), ...posts, plain(600)]);

  const rowOf = (discordId: string, personalityId = PERSONALITY) =>
    prisma.conversationHistory.findFirstOrThrow({
      where: { personalityId, discordMessageId: { has: discordId } },
    });
  const visibility = async (id: string) =>
    (await prisma.memory.findUniqueOrThrow({ where: { id } })).visibility;

  /** A stored message at second 0 and its copy a second later, known to PluralKit. */
  async function reposted() {
    const original = await userRow(0);
    const copy = repost(1);
    answers.set(copy.id, { kind: 'found', copyId: copy.id, originalId: original });
    return { original, copy };
  }

  it('forgets the row and its memories once the copy is deleted too', async () => {
    const { original, copy } = await reposted();
    const before = await memoryOf(original);
    await syncSeeing([copy]);
    expect((await rowOf(copy.id)).deletedAt).toBeNull();
    expect(await visibility(before)).toBe('normal');
    // A reply finished after the move still files its memory under the original's id.
    const after = await memoryOf(original);

    const result = await syncSeeing([]);

    expect(result.deleted).toBe(1);
    expect((await rowOf(copy.id)).deletedAt).toBeInstanceOf(Date);
    expect(await visibility(before)).toBe('deleted');
    expect(await visibility(after)).toBe('deleted');
  });

  it('keeps the row live while the lookup is unavailable, and asks again on the next sync', async () => {
    const { original, copy } = await reposted();
    const answer = answers.get(copy.id)!;
    answers.set(copy.id, UNAVAILABLE);

    expect((await syncSeeing([copy])).deleted).toBe(0);
    expect(await rowOf(original)).toMatchObject({ deletedAt: null, discordMessageId: [original] });

    answers.set(copy.id, answer);
    expect((await syncSeeing([copy])).deleted).toBe(0);
    expect((await rowOf(original)).discordMessageId).toEqual([copy.id, original]);
    expect(asked).toEqual([copy.id, copy.id]);
  });

  it('forgets the row when PluralKit does not know an old webhook post', async () => {
    const original = await userRow(0);
    const memory = await memoryOf(original);
    const post = repost(1);

    expect((await syncSeeing([post])).deleted).toBe(1);

    expect((await rowOf(original)).deletedAt).toBeInstanceOf(Date);
    expect(await visibility(memory)).toBe('deleted');
    expect(asked).toEqual([post.id]);
  });

  it('defers while an unknown webhook post is young, and forgets the row once it is not', async () => {
    base = NOW.getTime() - 20_000;
    const original = await userRow(0);
    const post = repost(1);
    // The snapshot reaches past the repost window, so only the post's age defers.
    const snapshot = [plain(-60), post, plain(15)];

    expect((await sync.runSync(CHANNEL, PERSONALITY, snapshot)).deleted).toBe(0);
    expect((await rowOf(original)).deletedAt).toBeNull();

    vi.setSystemTime(at(1).getTime() + PROXY_REPOST.LOOKUP_GRACE_MS);
    expect((await sync.runSync(CHANNEL, PERSONALITY, snapshot)).deleted).toBe(1);
    expect(asked).toEqual([post.id, post.id]);
  });

  it('defers while the copy lies past the snapshot, and keeps the row once it is seen', async () => {
    const { original, copy } = await reposted();

    const early = await sync.runSync(CHANNEL, PERSONALITY, [plain(-60)], copy.id);
    expect(early.deleted).toBe(0);
    expect(asked).toEqual([]);
    expect(await rowOf(original)).toMatchObject({ deletedAt: null, discordMessageId: [original] });

    expect((await syncSeeing([copy])).deleted).toBe(0);
    expect(await rowOf(original)).toMatchObject({
      deletedAt: null,
      discordMessageId: [copy.id, original],
    });
  });

  it('makes no lookup and no write when the same snapshot comes again', async () => {
    const { original, copy } = await reposted();
    await syncSeeing([copy]);
    const moved = await rowOf(original);
    vi.setSystemTime(NOW.getTime() + 60_000);

    expect(await syncSeeing([copy])).toEqual({ updated: 0, deleted: 0 });

    // `updatedAt` included: a write would move it with the clock.
    expect(await rowOf(original)).toEqual(moved);
    expect(asked).toEqual([copy.id]);
  });

  it('leaves the stored text of a moved row alone, without a warning', async () => {
    const { original, copy } = await reposted();
    await syncSeeing([copy]);

    const result = await syncSeeing([{ ...copy, content: 'an edited copy' }]);

    expect(result).toEqual({ updated: 0, deleted: 0 });
    expect(await rowOf(original)).toMatchObject({
      deletedAt: null,
      discordMessageId: [copy.id, original],
      content: STORED_TEXT,
      editedAt: null,
    });
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('leaves a moved row live under a snapshot that ends just before the copy', async () => {
    const { original, copy } = await reposted();
    await syncSeeing([copy]);

    const result = await sync.runSync(CHANNEL, PERSONALITY, [plain(-60)], copy.id);

    expect(result.deleted).toBe(0);
    expect((await rowOf(original)).deletedAt).toBeNull();
  });

  describe('two characters on one message', () => {
    it('moves both rows in one sync', async () => {
      const { original, copy } = await reposted();
      await userRow(0, OTHER_PERSONALITY);

      await syncSeeing([copy]);

      for (const personalityId of [PERSONALITY, OTHER_PERSONALITY]) {
        expect(await rowOf(original, personalityId)).toMatchObject({
          deletedAt: null,
          discordMessageId: [copy.id, original],
        });
      }
    });

    it('keeps a second character’s row that was saved after the move', async () => {
      const { original, copy } = await reposted();
      await syncSeeing([copy]);
      await userRow(0, OTHER_PERSONALITY);

      const result = await syncSeeing([copy], OTHER_PERSONALITY);

      expect(result.deleted).toBe(0);
      expect(await rowOf(original, OTHER_PERSONALITY)).toMatchObject({
        deletedAt: null,
        discordMessageId: [copy.id, original],
      });
    });
  });

  describe('lookup limits', () => {
    it('keeps the row live when its copy is past the per-pass cap, and finds it next time', async () => {
      const original = await userRow(0);
      const posts = Array.from({ length: PROXY_REPOST.MAX_LOOKUPS_PER_PASS + 1 }, (_, i) =>
        repost(i + 1)
      );
      const copy = posts[posts.length - 1];
      answers.set(copy.id, { kind: 'found', copyId: copy.id, originalId: original });

      expect((await syncSeeing(posts)).deleted).toBe(0);
      expect(asked).toEqual(posts.slice(0, -1).map(post => post.id));
      expect(await rowOf(original)).toMatchObject({
        deletedAt: null,
        discordMessageId: [original],
      });

      expect((await syncSeeing(posts)).deleted).toBe(0);
      expect((await rowOf(original)).discordMessageId).toEqual([copy.id, original]);
    });

    it('asks nothing more in the pass after a rate limit', async () => {
      const original = await userRow(0);
      const posts = [repost(1), repost(2), repost(3)];
      answers.set(posts[0].id, RATE_LIMITED);

      expect((await syncSeeing(posts)).deleted).toBe(0);

      expect(asked).toEqual([posts[0].id]);
      expect((await rowOf(original)).deletedAt).toBeNull();
    });

    it('forgets a deleted message with more unrelated webhook posts than one pass may ask about', async () => {
      const original = await userRow(0);
      const posts = [1, 2, 3, 4, 5, 6, 7].map(repost);
      for (const { id } of posts.slice(0, 3)) {
        answers.set(id, { kind: 'found', copyId: id, originalId: idAt(-30) });
      }

      expect((await syncSeeing(posts)).deleted).toBe(0);
      expect(asked).toHaveLength(5);
      expect((await rowOf(original)).deletedAt).toBeNull();

      expect((await syncSeeing(posts)).deleted).toBe(1);
      expect(asked).toEqual(posts.map(post => post.id));
      expect((await rowOf(original)).deletedAt).toBeInstanceOf(Date);
    });
  });

  describe('pending memories', () => {
    it('keeps the pending row of a moved message', async () => {
      const { original, copy } = await reposted();
      await pendingOf(original);

      await syncSeeing([copy]);

      expect(await prisma.pendingMemory.count()).toBe(1);
    });

    it('deletes the pending row of a deleted message', async () => {
      await pendingOf(await userRow(0));

      expect((await syncSeeing([])).deleted).toBe(1);

      expect(await prisma.pendingMemory.count()).toBe(0);
    });
  });
});
