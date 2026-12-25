/**
 * Component test: a deletion found by sync forgets the deleted reply's memory.
 *
 * Real chain through `ConversationSyncService.runSync` against PGlite; only the
 * logger is mocked, to assert what a pass reports.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';

const { mockInfo } = vi.hoisted(() => ({ mockInfo: vi.fn() }));
vi.mock('@tzurot/common-types/utils/logger', async importOriginal => {
  const actual = await importOriginal<typeof import('@tzurot/common-types/utils/logger')>();
  return {
    ...actual,
    createLogger: () => ({ debug: vi.fn(), info: mockInfo, warn: vi.fn(), error: vi.fn() }),
  };
});

import type { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { SYNC_LIMITS } from '@tzurot/common-types/constants/timing';
import { MessageRole } from '@tzurot/common-types/constants/message';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import {
  type MessageMetadata,
  type StoredReferencedMessage,
} from '@tzurot/common-types/types/schemas/message';
import { ConversationSyncService } from './ConversationSyncService.js';
import { ConversationHistoryService } from './ConversationHistoryService.js';
import { removeStoredQuotes } from './messageMetadataMerge.js';
import { unexpectedLookup } from './test/componentTestHelpers.js';

const uuid = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const USER = uuid(1);
const PERSONA = uuid(2);
const PERSONALITY = uuid(3);
const OTHER_PERSONALITY = uuid(5);
const OTHER_PERSONA = uuid(7);
const THIRD_PERSONA = uuid(9);
const FOURTH_PERSONA = uuid(11);
const CHANNEL = '123456789012345678';
const GUILD = '987654321098765432';
const GROUP = uuid(900);
const OTHER_CHANNEL = '223456789012345678';
/** A reply with enough text for its start to tell it from another exchange. */
const LONG_REPLY = 'a long reply '.repeat(10).trim();

const snowflakeAt = (at: Date) => ((BigInt(at.getTime()) - 1420070400000n) << 22n).toString();
const asMemory = (reply: string) => `{user}: hi\n{assistant}: ${reply}`;

interface Exchange {
  triggerId: string;
  replyIds: string[];
  replyText: string;
}

describe('forgetting a deleted reply (component)', () => {
  let prisma: PrismaClient;
  let pglite: PGlite;
  let sync: ConversationSyncService;
  let history: ConversationHistoryService;
  let base: number;
  let nextId: number;
  const known = new Map<string, { content: string; createdAt: Date }>();
  const noLookup = unexpectedLookup();

  const at = (seconds: number) => new Date(base + seconds * 1000);
  const idAt = (seconds: number) => snowflakeAt(at(seconds));

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;

    for (const [userId, personaId, discordId, username] of [
      [USER, PERSONA, '111111111111111111', 'testuser'],
      [uuid(6), OTHER_PERSONA, '222222222222222222', 'otheruser'],
      [uuid(8), THIRD_PERSONA, '333333333333333333', 'thirduser'],
      [uuid(10), FOURTH_PERSONA, '444444444444444444', 'fourthuser'],
    ]) {
      await seedUserWithPersona(prisma, {
        userId,
        personaId,
        discordId,
        username,
        personaName: `${username} persona`,
        personaPreferredName: username,
        personaContent: 'A test persona',
      });
    }
    await prisma.$executeRawUnsafe(`
      INSERT INTO system_prompts (id, name, content, updated_at)
      VALUES ('${uuid(4)}', 'Test Prompt', 'You are a test bot.', NOW())
    `);
    for (const [id, slug] of [
      [PERSONALITY, 'testbot'],
      [OTHER_PERSONALITY, 'otherbot'],
    ]) {
      await prisma.$executeRawUnsafe(`
        INSERT INTO personalities (id, name, slug, system_prompt_id, owner_id, character_info, personality_traits, updated_at)
        VALUES ('${id}', '${slug}', '${slug}', '${uuid(4)}', '${USER}', 'Test bot', 'Helpful', NOW())
      `);
    }

    sync = new ConversationSyncService(prisma, noLookup.lookup);
    history = new ConversationHistoryService(prisma);
  }, 30000);

  beforeEach(async () => {
    for (const table of [
      'memory_facts',
      'memories',
      'pending_memories',
      'persona_personality_digests',
      'conversation_history',
      'sync_tombstones',
    ]) {
      await prisma.$executeRawUnsafe(`DELETE FROM ${table}`);
    }
    mockInfo.mockClear();
    known.clear();
    base = Date.now() - 60 * 60_000;
    nextId = 100;
  });

  // The judge catches a throwing lookup, so an unwanted one shows only in the count.
  afterEach(() => {
    noLookup.assertUnused();
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  }, 30000);

  async function addRow(
    role: MessageRole,
    content: string,
    createdAt: Date,
    discordIds: string[],
    personaId = PERSONA
  ): Promise<void> {
    await history.addMessage({
      channelId: CHANNEL,
      personalityId: PERSONALITY,
      personaId,
      role,
      content,
      guildId: GUILD,
      discordMessageId: discordIds,
      timestamp: createdAt,
    });
    for (const id of discordIds) {
      known.set(id, { content, createdAt });
    }
  }

  /** A user trigger at `seconds` and its reply one second later. */
  async function exchange(
    seconds: number,
    opts: { replyText?: string; replyIds?: string[] } = {}
  ): Promise<Exchange> {
    const replyText = opts.replyText ?? `reply at ${seconds}`;
    const triggerId = idAt(seconds);
    const replyIds = opts.replyIds ?? [idAt(seconds + 1)];
    await addRow(MessageRole.User, `question at ${seconds}`, at(seconds), [triggerId]);
    await addRow(MessageRole.Assistant, replyText, at(seconds + 1), replyIds);
    return { triggerId, replyIds, replyText };
  }

  /** A reply with no user row before it (a weigh-in). */
  async function weighIn(seconds: number, replyText: string): Promise<string> {
    const id = idAt(seconds);
    await addRow(MessageRole.Assistant, replyText, at(seconds), [id]);
    return id;
  }

  /** Sync with exactly these messages visible, plus a newest one the DB lacks. */
  async function syncSeeing(ids: string[], observedBefore?: string, service = sync) {
    const observed = [...ids, idAt(1000)].map(id => ({
      id,
      content: known.get(id)?.content ?? 'unstored message',
      createdAt: known.get(id)?.createdAt ?? at(1000),
    }));
    return service.runSync(CHANNEL, PERSONALITY, observed, observedBefore);
  }

  async function memory(
    content: string,
    opts: {
      messageIds?: string[];
      personaId?: string;
      personalityId?: string;
      isLocked?: boolean;
      chunkGroupId?: string;
      channelId?: string;
    } = {}
  ): Promise<string> {
    const id = uuid(nextId++);
    await prisma.memory.create({
      data: {
        id,
        personaId: PERSONA,
        personalityId: PERSONALITY,
        content,
        senders: [],
        channelId: CHANNEL,
        ...opts,
        messageIds: opts.messageIds ?? [],
      },
    });
    return id;
  }

  async function pending(
    text: string,
    messageIds?: string[],
    channelId = CHANNEL,
    personaId = PERSONA
  ): Promise<string> {
    const id = uuid(nextId++);
    await prisma.pendingMemory.create({
      data: {
        id,
        personaId,
        personalityId: PERSONALITY,
        text,
        metadata: messageIds === undefined ? { channelId } : { channelId, messageIds },
      },
    });
    return id;
  }

  async function fact(sourceMemoryId: string): Promise<string> {
    const id = uuid(nextId++);
    await prisma.$executeRaw`
      INSERT INTO memory_facts
        (id, personality_id, persona_id, statement, salience, valid_from,
         forgotten, visibility, is_locked, tier, source_memory_ids, created_at, updated_at)
      VALUES
        (${id}::uuid, ${PERSONALITY}::uuid, ${PERSONA}::uuid, 'a fact', 0.5, NOW(),
         false, 'normal', false, 'observed', ${[sourceMemoryId]}::text[], NOW(), NOW())
    `;
    return id;
  }

  async function visibility(id: string): Promise<string | undefined> {
    const row = await prisma.memory.findUnique({ where: { id }, select: { visibility: true } });
    return row?.visibility;
  }

  async function factVisibility(id: string): Promise<string | undefined> {
    const rows = await prisma.$queryRaw<{ visibility: string }[]>`
      SELECT visibility FROM memory_facts WHERE id = ${id}::uuid
    `;
    return rows[0]?.visibility;
  }

  async function rowDeletedAt(discordId: string): Promise<Date | null | undefined> {
    const row = await prisma.conversationHistory.findFirst({
      where: { discordMessageId: { has: discordId } },
      select: { deletedAt: true },
    });
    return row?.deletedAt;
  }

  async function pendingIds(): Promise<string[]> {
    const rows = await prisma.pendingMemory.findMany({ select: { id: true }, take: 100 });
    return rows.map(r => r.id).sort();
  }

  /** The fields of each pass summary the deletion logged. */
  function summaries(): Record<string, unknown>[] {
    return mockInfo.mock.calls
      .map(call => call[0] as Record<string, unknown>)
      .filter(fields => 'repliesForgotten' in fields);
  }

  describe('a triggered reply', () => {
    it.each([
      ['an exact match', (reply: string) => [asMemory(reply)], undefined, undefined],
      [
        'a lone match missing the reply’s tail',
        (reply: string) => [asMemory(reply.slice(0, -2))],
        undefined,
        LONG_REPLY,
      ],
      [
        'a whole chunk group',
        (reply: string) => [asMemory(reply), 'second half'],
        GROUP,
        LONG_REPLY,
      ],
    ])('forgets %s and leaves the neighbour and the user row', async (_, contents, group, text) => {
      const first = await exchange(0, { replyText: text });
      const second = await exchange(120);
      const forgotten: string[] = [];
      for (const content of contents(first.replyText)) {
        forgotten.push(
          await memory(content, { messageIds: [first.triggerId], chunkGroupId: group })
        );
      }
      const neighbour = await memory(asMemory(second.replyText), {
        messageIds: [second.triggerId],
      });

      const result = await syncSeeing([first.triggerId, second.triggerId, ...second.replyIds]);

      expect(result.deleted).toBe(1);
      for (const id of forgotten) {
        expect(await visibility(id)).toBe('deleted');
      }
      expect(await visibility(neighbour)).toBe('normal');
      expect(await rowDeletedAt(first.replyIds[0])).toBeInstanceOf(Date);
      expect(await rowDeletedAt(first.triggerId)).toBeNull();
      expect(summaries()).toEqual([
        expect.objectContaining({
          repliesForgotten: 1,
          memoryIds: group === undefined ? forgotten : [],
          chunkGroupIds: group === undefined ? [] : [group],
        }),
      ]);
    });

    it('keeps the memory of the same trigger for another persona or personality', async () => {
      const first = await exchange(0);
      const own = await memory(asMemory(first.replyText), { messageIds: [first.triggerId] });
      const otherPersona = await memory(asMemory(first.replyText), {
        messageIds: [first.triggerId],
        personaId: OTHER_PERSONA,
      });
      const otherPersonality = await memory(asMemory(first.replyText), {
        messageIds: [first.triggerId],
        personalityId: OTHER_PERSONALITY,
      });

      await syncSeeing([first.triggerId]);

      expect(await visibility(own)).toBe('deleted');
      expect(await visibility(otherPersona)).toBe('normal');
      expect(await visibility(otherPersonality)).toBe('normal');
    });

    it('keeps a pinned memory', async () => {
      const first = await exchange(0);
      const pinned = await memory(asMemory(first.replyText), {
        messageIds: [first.triggerId],
        isLocked: true,
      });

      expect((await syncSeeing([first.triggerId])).deleted).toBe(1);

      expect(await visibility(pinned)).toBe('normal');
      expect(summaries()[0]).toMatchObject({ pinnedKept: 1, repliesForgotten: 0 });
    });

    it('keeps a whole chunk group when one chunk is pinned', async () => {
      const first = await exchange(0, { replyText: LONG_REPLY });
      const opts = { messageIds: [first.triggerId], chunkGroupId: GROUP };
      const open = await memory(asMemory(first.replyText), opts);
      const pinned = await memory('second half', { ...opts, isLocked: true });

      await syncSeeing([first.triggerId]);

      expect(await visibility(open)).toBe('normal');
      expect(await visibility(pinned)).toBe('normal');
      expect(summaries()[0]).toMatchObject({ pinnedKept: 1 });
    });

    it('keeps a short lone memory whose text only starts like the reply', async () => {
      const first = await exchange(0);
      const other = await memory(asMemory(`${first.replyText}, and another exchange`), {
        messageIds: [first.triggerId],
      });

      expect((await syncSeeing([first.triggerId])).deleted).toBe(1);

      expect(await visibility(other)).toBe('normal');
    });

    it('leaves every chunk of a pinned group when its user message goes too', async () => {
      const first = await exchange(10, { replyText: LONG_REPLY });
      const second = await exchange(120);
      const opts = { messageIds: [first.triggerId], chunkGroupId: GROUP };
      const open = await memory(asMemory(first.replyText), opts);
      const pinned = await memory('second half', { ...opts, isLocked: true });
      // Not the reply's text, so only the deleted user message reaches it.
      const byMessage = await memory(asMemory('another wording'), {
        messageIds: [first.triggerId],
      });
      // Its user message stays, so only the reply's plan reaches it.
      const planned = await memory(asMemory(second.replyText), {
        messageIds: [second.triggerId],
      });
      known.set(idAt(5), { content: 'unstored message', createdAt: at(5) });

      expect((await syncSeeing([idAt(5), second.triggerId])).deleted).toBe(3);

      expect(await visibility(open)).toBe('normal');
      expect(await visibility(pinned)).toBe('normal');
      expect(await visibility(byMessage)).toBe('deleted');
      expect(await visibility(planned)).toBe('deleted');
    });

    it('keeps a planned chunk group whole when a pin lands before the write', async () => {
      const first = await exchange(0, { replyText: LONG_REPLY });
      const opts = { messageIds: [first.triggerId], chunkGroupId: GROUP };
      const open = await memory(asMemory(first.replyText), opts);
      const later = await memory('second half', opts);
      const racing = new Proxy(prisma, {
        get(target, property) {
          if (property !== '$transaction') {
            return Reflect.get(target, property, target) as unknown;
          }
          return async (
            work: (tx: unknown) => Promise<unknown>,
            options?: { maxWait?: number; timeout?: number }
          ) => {
            await target.memory.update({ where: { id: later }, data: { isLocked: true } });
            return target.$transaction(work, options);
          };
        },
      });

      await syncSeeing(
        [first.triggerId],
        undefined,
        new ConversationSyncService(racing, noLookup.lookup)
      );

      expect(await visibility(open)).toBe('normal');
      expect(await visibility(later)).toBe('normal');
      expect(summaries()[0]).toMatchObject({ chunkGroupIds: [GROUP], memoriesForgotten: 0 });
    });

    it('keeps everything when the match is ambiguous', async () => {
      const first = await exchange(0);
      const a = await memory(asMemory('one wording'), { messageIds: [first.triggerId] });
      const b = await memory(asMemory('another wording'), { messageIds: [first.triggerId] });

      await syncSeeing([first.triggerId]);

      expect(await visibility(a)).toBe('normal');
      expect(await visibility(b)).toBe('normal');
      expect(summaries()[0]).toMatchObject({ ambiguousKept: 1, repliesForgotten: 0 });
    });

    it('forgets a reply whose history text lost a newline and leaves its neighbours', async () => {
      const first = await exchange(0, { replyText: 'part one.part two' });
      const second = await exchange(120);
      const own = await memory(asMemory('part one.\npart two'), { messageIds: [first.triggerId] });
      // Another wording on the same trigger, so only the text match can pick.
      const other = await memory(asMemory('a rerolled wording'), { messageIds: [first.triggerId] });
      const neighbour = await memory(asMemory(second.replyText), {
        messageIds: [second.triggerId],
      });

      await syncSeeing([first.triggerId, second.triggerId, ...second.replyIds]);

      expect(await visibility(own)).toBe('deleted');
      expect(await visibility(other)).toBe('normal');
      expect(await visibility(neighbour)).toBe('normal');
    });

    it('keeps a lone memory of another reply', async () => {
      const first = await exchange(0);
      const unrelated = await memory(asMemory('something unrelated'), {
        messageIds: [first.triggerId],
      });

      expect((await syncSeeing([first.triggerId])).deleted).toBe(1);

      expect(await visibility(unrelated)).toBe('normal');
      expect(summaries()[0]).toMatchObject({ ambiguousKept: 1, repliesForgotten: 0 });
    });

    it('retires the fact of the forgotten memory only', async () => {
      const first = await exchange(0);
      const second = await exchange(120);
      const gone = await memory(asMemory(first.replyText), { messageIds: [first.triggerId] });
      const kept = await memory(asMemory(second.replyText), { messageIds: [second.triggerId] });
      const goneFact = await fact(gone);
      const keptFact = await fact(kept);

      await syncSeeing([first.triggerId, second.triggerId, ...second.replyIds]);

      expect(await factVisibility(goneFact)).toBe('deleted');
      expect(await factVisibility(keptFact)).toBe('normal');
    });

    it('changes nothing when the history write fails, and completes on the next pass', async () => {
      const first = await exchange(0);
      const own = await memory(asMemory(first.replyText), { messageIds: [first.triggerId] });
      const queued = await pending(asMemory(first.replyText), [first.triggerId]);
      await prisma.$executeRawUnsafe(`
        CREATE FUNCTION fail_history_delete() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.deleted_at IS NOT NULL THEN RAISE EXCEPTION 'injected failure'; END IF;
          RETURN NEW;
        END $$
      `);
      await prisma.$executeRawUnsafe(`
        CREATE TRIGGER fail_history_delete BEFORE UPDATE ON conversation_history
        FOR EACH ROW EXECUTE FUNCTION fail_history_delete()
      `);
      try {
        expect((await syncSeeing([first.triggerId])).deleted).toBe(0);

        expect(await visibility(own)).toBe('normal');
        expect(await pendingIds()).toEqual([queued]);
        expect(await rowDeletedAt(first.replyIds[0])).toBeNull();
      } finally {
        await prisma.$executeRawUnsafe(`DROP TRIGGER fail_history_delete ON conversation_history`);
        await prisma.$executeRawUnsafe(`DROP FUNCTION fail_history_delete`);
      }

      expect((await syncSeeing([first.triggerId])).deleted).toBe(1);
      expect(await visibility(own)).toBe('deleted');
      expect(await pendingIds()).toEqual([]);
    });
  });

  describe('which rows are judged', () => {
    it('leaves a reply with one chunk still present', async () => {
      const first = await exchange(0, { replyIds: [idAt(1), idAt(2)] });
      const own = await memory(asMemory(first.replyText), { messageIds: [first.triggerId] });

      const result = await syncSeeing([first.triggerId, first.replyIds[0]]);

      expect(result.deleted).toBe(0);
      expect(await rowDeletedAt(first.replyIds[0])).toBeNull();
      expect(await visibility(own)).toBe('normal');
    });

    it.each([
      ['above the anchor', 500],
      ['above the newest observed message', undefined],
    ])('does not judge a reply with a chunk %s', async (_, anchorSeconds) => {
      const first = await exchange(0, { replyIds: [idAt(1), idAt(2000)] });
      const own = await memory(asMemory(first.replyText), { messageIds: [first.triggerId] });
      const anchor = anchorSeconds === undefined ? undefined : idAt(anchorSeconds);

      const result = await syncSeeing([first.triggerId], anchor);

      expect(result.deleted).toBe(0);
      expect(await rowDeletedAt(first.replyIds[0])).toBeNull();
      expect(await visibility(own)).toBe('normal');
    });

    it('deletes a reply with a chunk older than the snapshot but keeps its memory', async () => {
      const first = await exchange(0, { replyIds: [idAt(1), idAt(3)] });
      const own = await memory(asMemory(first.replyText), { messageIds: [first.triggerId] });
      known.set(idAt(2), { content: 'unstored message', createdAt: at(2) });

      const result = await syncSeeing([idAt(2)]);

      expect(result.deleted).toBe(1);
      expect(await rowDeletedAt(first.replyIds[0])).toBeInstanceOf(Date);
      expect(await visibility(own)).toBe('normal');
      expect(summaries()[0]).toMatchObject({ unobservedKept: 1, repliesForgotten: 0 });
    });

    it('judges nothing from an empty snapshot', async () => {
      const first = await exchange(0);
      const own = await memory(asMemory(first.replyText), { messageIds: [first.triggerId] });

      const result = await sync.runSync(CHANNEL, PERSONALITY, []);

      expect(result.deleted).toBe(0);
      expect(await rowDeletedAt(first.replyIds[0])).toBeNull();
      expect(await visibility(own)).toBe('normal');
    });
  });

  describe('a reply without a trigger', () => {
    let openerId: string;

    beforeEach(async () => {
      openerId = idAt(0);
      // Far enough before the reply that it is not read as its trigger.
      await addRow(MessageRole.User, 'much earlier', at(0), [openerId]);
    });

    it('forgets the single exact match and keeps another reply’s memory', async () => {
      await weighIn(200, 'a weigh-in');
      const own = await memory(asMemory('a weigh-in'));
      const other = await memory(asMemory('something else'));

      expect((await syncSeeing([openerId])).deleted).toBe(1);

      expect(await visibility(own)).toBe('deleted');
      expect(await visibility(other)).toBe('normal');
      expect(summaries()[0]).toMatchObject({ memoryIds: [own] });
    });

    it('forgets a long reply whose history text lost a newline', async () => {
      const start = 'a'.repeat(100);
      await weighIn(200, `${start}tail`);
      const own = await memory(asMemory(`${start}\ntail`));

      await syncSeeing([openerId]);

      expect(await visibility(own)).toBe('deleted');
    });

    it('keeps the same text stored for another channel', async () => {
      await weighIn(200, 'a weigh-in');
      const other = await memory(asMemory('a weigh-in'), { channelId: OTHER_CHANNEL });
      const queued = await pending(asMemory('a weigh-in'), undefined, OTHER_CHANNEL);

      expect((await syncSeeing([openerId])).deleted).toBe(1);

      expect(await visibility(other)).toBe('normal');
      expect(await pendingIds()).toEqual([queued]);
    });

    it('takes its own channel’s rows beside another channel’s twins', async () => {
      await weighIn(200, 'a weigh-in');
      const other = await memory(asMemory('a weigh-in'), { channelId: OTHER_CHANNEL });
      const queued = await pending(asMemory('a weigh-in'), undefined, OTHER_CHANNEL);
      const own = await memory(asMemory('a weigh-in'));
      await pending(asMemory('a weigh-in'));

      await syncSeeing([openerId]);

      expect(await visibility(own)).toBe('deleted');
      expect(await visibility(other)).toBe('normal');
      expect(await pendingIds()).toEqual([queued]);
    });

    it.each([
      ['a backslash', 'see a\\b', 'see ab'],
      ['percent and underscore signs', '100% sure_thing', '100 percent sure-thing'],
    ])('finds a reply holding %s, past lookalikes', async (_, reply, lookalike) => {
      await weighIn(200, reply);
      // A full page of rows that only reading the reply as LIKE syntax would match.
      const lookalikes = [
        await memory(asMemory(lookalike)),
        await memory(asMemory(lookalike)),
        await memory(asMemory(lookalike)),
      ];
      const own = await memory(asMemory(reply));

      await syncSeeing([openerId]);

      expect(await visibility(own)).toBe('deleted');
      for (const id of lookalikes) {
        expect(await visibility(id)).toBe('normal');
      }
    });

    it('keeps two twins', async () => {
      await weighIn(200, 'a weigh-in');
      const a = await memory(asMemory('a weigh-in'));
      const b = await memory(asMemory('a weigh-in'));

      await syncSeeing([openerId]);

      expect(await visibility(a)).toBe('normal');
      expect(await visibility(b)).toBe('normal');
      expect(summaries()[0]).toMatchObject({ ambiguousKept: 1 });
    });

    it('matches nothing for an empty reply', async () => {
      await weighIn(200, '');
      const own = await memory(asMemory(''));

      expect((await syncSeeing([openerId])).deleted).toBe(1);

      expect(await visibility(own)).toBe('normal');
    });

    it.each([
      ['forgets', false, 'deleted'],
      ['keeps, when a chunk without the start is pinned,', true, 'normal'],
    ])('%s the chunk group of a long reply', async (_, locked, expected) => {
      const reply = `${'a'.repeat(100)}${'b'.repeat(100)}`;
      await weighIn(200, reply);
      const head = await memory(asMemory(reply.slice(0, 100)), { chunkGroupId: GROUP });
      const tail = await memory(reply.slice(100), { chunkGroupId: GROUP, isLocked: locked });

      await syncSeeing([openerId]);

      expect(await visibility(head)).toBe(expected);
      expect(await visibility(tail)).toBe(expected);
    });
  });

  describe('a reply that answered several people', () => {
    /** A user message of `personaId` at `seconds`. */
    async function said(seconds: number, personaId: string): Promise<string> {
      const id = idAt(seconds);
      await addRow(MessageRole.User, `question at ${seconds}`, at(seconds), [id], personaId);
      return id;
    }

    it('forgets every answerer’s unpinned memory of it and nothing else', async () => {
      const second = await said(1, OTHER_PERSONA);
      const third = await said(2, THIRD_PERSONA);
      const bystander = await said(3, FOURTH_PERSONA);
      const trigger = await said(4, PERSONA);
      await weighIn(5, 'one reply to all');
      const own = await memory(asMemory('one reply to all'), { messageIds: [trigger] });
      const theirs = await memory(asMemory('one reply to all'), {
        messageIds: [second],
        personaId: OTHER_PERSONA,
      });
      const pinned = await memory(asMemory('one reply to all'), {
        messageIds: [third],
        personaId: THIRD_PERSONA,
        isLocked: true,
      });
      const unrelated = await memory(asMemory('a different reply'), {
        messageIds: [bystander],
        personaId: FOURTH_PERSONA,
      });
      const users = [second, third, bystander, trigger];

      expect((await syncSeeing(users)).deleted).toBe(1);

      expect(await visibility(own)).toBe('deleted');
      expect(await visibility(theirs)).toBe('deleted');
      expect(await visibility(pinned)).toBe('normal');
      expect(await visibility(unrelated)).toBe('normal');
      for (const id of users) {
        expect(await rowDeletedAt(id)).toBeNull();
      }
      expect(summaries()[0]).toMatchObject({ siblingsForgotten: 1, pinnedKept: 1 });
    });

    it('forgets a sibling’s pending row and the memory a retry stores from it', async () => {
      const sibling = await said(1, OTHER_PERSONA);
      const trigger = await said(2, PERSONA);
      await weighIn(3, 'one reply to all');
      await pending(asMemory('one reply to all'), [sibling], CHANNEL, OTHER_PERSONA);
      let stored = '';
      const racing = new Proxy(prisma, {
        get(target, property) {
          if (property !== '$transaction') {
            return Reflect.get(target, property, target) as unknown;
          }
          return async (
            work: (tx: unknown) => Promise<unknown>,
            options?: { maxWait?: number; timeout?: number }
          ) => {
            stored = await memory(asMemory('one reply to all'), {
              messageIds: [sibling],
              personaId: OTHER_PERSONA,
            });
            return target.$transaction(work, options);
          };
        },
      });

      await syncSeeing(
        [sibling, trigger],
        undefined,
        new ConversationSyncService(racing, noLookup.lookup)
      );

      expect(stored).not.toBe('');
      expect(await visibility(stored)).toBe('deleted');
      expect(await pendingIds()).toEqual([]);
      expect(summaries()[0]).toMatchObject({ siblingsForgotten: 2, memoryIds: [stored] });
    });

    /** A reply at `seconds` to `personaId`, stored under that persona. */
    async function answered(seconds: number, personaId: string, text: string): Promise<string> {
      const id = idAt(seconds);
      await addRow(MessageRole.Assistant, text, at(seconds), [id], personaId);
      return id;
    }

    /** The memory `personaId` holds of `reply`, triggered by the message `messageId`. */
    async function heard(reply: string, messageId: string, personaId: string): Promise<string> {
      return memory(asMemory(reply), { messageIds: [messageId], personaId });
    }

    it('forgets a held message’s memory although another reply landed in between', async () => {
      const held = await said(1, OTHER_PERSONA);
      const mention = await said(2, THIRD_PERSONA);
      const mentionReply = await answered(3, THIRD_PERSONA, 'an answer for one');
      const trigger = await said(4, PERSONA);
      await weighIn(5, 'one reply to the pair');
      const theirs = await heard('one reply to the pair', held, OTHER_PERSONA);
      const own = await heard('one reply to the pair', trigger, PERSONA);
      const other = await heard('an answer for one', mention, THIRD_PERSONA);

      expect((await syncSeeing([held, mention, mentionReply, trigger])).deleted).toBe(1);

      expect(await visibility(theirs)).toBe('deleted');
      expect(await visibility(own)).toBe('deleted');
      expect(await visibility(other)).toBe('normal');
    });

    it.each([
      ['before', 2, 3, 4],
      ['after', 4, 2, 3],
    ])(
      'leaves a memory a live reply with the same text, sent %s, could own',
      async (_, twinAt, triggerAt, replyAt) => {
        const other = await said(1, OTHER_PERSONA);
        const twin = await answered(twinAt, OTHER_PERSONA, 'the very same words');
        const trigger = await said(triggerAt, PERSONA);
        await weighIn(replyAt, 'the very same words');
        const theirs = await heard('the very same words', other, OTHER_PERSONA);
        const own = await heard('the very same words', trigger, PERSONA);

        expect((await syncSeeing([other, twin, trigger])).deleted).toBe(1);

        expect(await visibility(theirs)).toBe('normal');
        expect(await visibility(own)).toBe('deleted');
        expect(summaries()[0]).toMatchObject({ ambiguousKept: 1 });
      }
    );

    it('leaves a chunk group a live reply with the same start could own', async () => {
      const twinText = `${LONG_REPLY.slice(0, 80)}but this one ends differently`;
      const other = await said(1, OTHER_PERSONA);
      const twin = await answered(2, OTHER_PERSONA, twinText);
      const trigger = await said(3, PERSONA);
      await weighIn(4, LONG_REPLY);
      const opts = { messageIds: [other], personaId: OTHER_PERSONA, chunkGroupId: GROUP };
      const head = await memory(asMemory(twinText.slice(0, 100)), opts);
      const tail = await memory(twinText.slice(100), opts);
      const own = await heard(LONG_REPLY, trigger, PERSONA);

      expect((await syncSeeing([other, twin, trigger])).deleted).toBe(1);

      expect(await visibility(head)).toBe('normal');
      expect(await visibility(tail)).toBe('normal');
      expect(await visibility(own)).toBe('deleted');
      expect(summaries()[0]).toMatchObject({ ambiguousKept: 1 });
    });

    it('does not count replies deleted in the same pass as live twins', async () => {
      const text = 'said twice over';
      const firstOther = await said(1, OTHER_PERSONA);
      const firstTrigger = await said(2, PERSONA);
      await weighIn(3, text);
      const secondOther = await said(4, THIRD_PERSONA);
      const secondTrigger = await said(5, FOURTH_PERSONA);
      await answered(6, FOURTH_PERSONA, text);
      const memories = [
        await heard(text, firstOther, OTHER_PERSONA),
        await heard(text, firstTrigger, PERSONA),
        await heard(text, secondOther, THIRD_PERSONA),
        await heard(text, secondTrigger, FOURTH_PERSONA),
      ];

      const users = [firstOther, firstTrigger, secondOther, secondTrigger];
      expect((await syncSeeing(users)).deleted).toBe(2);

      for (const id of memories) {
        expect(await visibility(id)).toBe('deleted');
      }
    });

    it('forgets the memory of an answered message that was deleted earlier', async () => {
      const other = await said(1, OTHER_PERSONA);
      const trigger = await said(2, PERSONA);
      await weighIn(3, 'one reply to the pair');
      await prisma.conversationHistory.updateMany({
        where: { discordMessageId: { has: other } },
        data: { deletedAt: new Date() },
      });
      const theirs = await heard('one reply to the pair', other, OTHER_PERSONA);

      expect((await syncSeeing([trigger])).deleted).toBe(1);

      expect(await visibility(theirs)).toBe('deleted');
    });
  });

  describe('pending memories', () => {
    it('deletes the deleted reply’s pending row and no other', async () => {
      const first = await exchange(0);
      const second = await exchange(120);
      await pending(asMemory(first.replyText), [first.triggerId]);
      const unrelated = await pending(asMemory(second.replyText), [second.triggerId]);

      await syncSeeing([first.triggerId, second.triggerId, ...second.replyIds]);

      expect(await pendingIds()).toEqual([unrelated]);
    });

    it('forgets a memory a retry stores between the plan and the commit', async () => {
      const first = await exchange(0);
      await pending(asMemory(first.replyText), [first.triggerId]);
      let stored = '';
      const racing = new Proxy(prisma, {
        get(target, property) {
          if (property !== '$transaction') {
            return Reflect.get(target, property, target) as unknown;
          }
          return async (
            work: (tx: unknown) => Promise<unknown>,
            options?: { maxWait?: number; timeout?: number }
          ) => {
            stored = await memory(asMemory(first.replyText), { messageIds: [first.triggerId] });
            return target.$transaction(work, options);
          };
        },
      });

      await syncSeeing(
        [first.triggerId],
        undefined,
        new ConversationSyncService(racing, noLookup.lookup)
      );

      expect(stored).not.toBe('');
      expect(await visibility(stored)).toBe('deleted');
      expect(await pendingIds()).toEqual([]);
      expect(summaries()[0]).toMatchObject({ repliesForgotten: 1, memoryIds: [stored] });
    });

    it('deletes the pending row when only the user message was deleted', async () => {
      const first = await exchange(10);
      await pending(asMemory(first.replyText), [first.triggerId]);
      // The same message for another persona, whose own row is not deleted here.
      const other = await pending(
        asMemory(first.replyText),
        [first.triggerId],
        CHANNEL,
        OTHER_PERSONA
      );
      known.set(idAt(5), { content: 'unstored message', createdAt: at(5) });

      expect((await syncSeeing([idAt(5), ...first.replyIds])).deleted).toBe(1);

      expect(await rowDeletedAt(first.triggerId)).toBeInstanceOf(Date);
      expect(await pendingIds()).toEqual([other]);
    });
  });

  it('re-queues the digest of the deleted rows’ pair only', async () => {
    const first = await exchange(0);
    for (const [id, personalityId] of [
      [uuid(800), PERSONALITY],
      [uuid(801), OTHER_PERSONALITY],
    ]) {
      await prisma.personaPersonalityDigest.create({
        data: {
          id,
          personaId: PERSONA,
          personalityId,
          digestText: 'a digest',
          digestStatus: 'done',
        },
      });
    }

    await syncSeeing([first.triggerId]);

    const digests = await prisma.personaPersonalityDigest.findMany({
      select: { digestText: true, digestStatus: true },
      orderBy: { id: 'asc' },
      take: 10,
    });
    expect(digests).toEqual([
      { digestText: null, digestStatus: 'pending' },
      { digestText: 'a digest', digestStatus: 'done' },
    ]);
  });

  it('leaves replies past the cap live for the next pass', async () => {
    const openerId = idAt(0);
    await addRow(MessageRole.User, 'much earlier', at(0), [openerId]);
    const total = SYNC_LIMITS.MAX_REPLY_FORGETS_PER_PASS + 1;
    for (let i = 0; i < total; i++) {
      await weighIn(200 + i, `weigh-in ${i}`);
    }

    expect((await syncSeeing([openerId])).deleted).toBe(SYNC_LIMITS.MAX_REPLY_FORGETS_PER_PASS);
    expect(await rowDeletedAt(idAt(200 + total - 1))).toBeNull();

    expect((await syncSeeing([openerId])).deleted).toBe(1);
    expect(await rowDeletedAt(idAt(200 + total - 1))).toBeInstanceOf(Date);
  }, 60000);

  it('neither recounts nor restamps a row already deleted', async () => {
    const first = await exchange(0);
    const rows = await prisma.conversationHistory.findMany({
      select: { id: true },
      orderBy: { createdAt: 'asc' },
      take: 10,
    });
    const [userRow, replyRow] = rows.map(r => r.id);
    await sync.softDeleteMessages([userRow]);
    const firstStamp = await rowDeletedAt(first.triggerId);

    expect(await sync.softDeleteMessages([userRow, replyRow])).toBe(1);

    expect(await rowDeletedAt(first.triggerId)).toEqual(firstStamp);
  });

  describe('stored quotes of deleted messages', () => {
    const OLD_STAMP = new Date('2020-01-01T00:00:00.000Z');

    function quoteOf(discordMessageId: string, content: string): StoredReferencedMessage {
      return {
        discordMessageId,
        sourceChannelId: CHANNEL,
        authorUsername: 'testuser',
        authorDisplayName: 'Test User',
        content,
        timestamp: at(0).toISOString(),
        locationContext: 'test',
      };
    }

    async function addRowWithMeta(opts: {
      role?: MessageRole;
      content: string;
      seconds: number;
      discordIds: string[];
      metadata?: MessageMetadata;
      channelId?: string;
      personalityId?: string;
      personaId?: string;
      guildId?: string | null;
    }): Promise<string> {
      const channelId = opts.channelId ?? CHANNEL;
      const personalityId = opts.personalityId ?? PERSONALITY;
      const createdAt = at(opts.seconds);
      await history.addMessage({
        channelId,
        personalityId,
        personaId: opts.personaId ?? PERSONA,
        role: opts.role ?? MessageRole.User,
        content: opts.content,
        guildId: opts.guildId === undefined ? GUILD : opts.guildId,
        discordMessageId: opts.discordIds,
        timestamp: createdAt,
        messageMetadata: opts.metadata,
      });
      if (channelId === CHANNEL && personalityId === PERSONALITY) {
        for (const id of opts.discordIds) {
          known.set(id, { content: opts.content, createdAt });
        }
      }
      const created = await prisma.conversationHistory.findFirstOrThrow({
        where: { discordMessageId: { has: opts.discordIds[0] } },
        select: { id: true },
      });
      return created.id;
    }

    async function rowMetaAndUpdatedAt(rowId: string) {
      return prisma.conversationHistory.findUniqueOrThrow({
        where: { id: rowId },
        select: { messageMetadata: true, updatedAt: true },
      });
    }

    async function setUpdatedAt(rowId: string, value: Date): Promise<void> {
      await prisma.$executeRaw`
        UPDATE conversation_history SET updated_at = ${value} WHERE id = ${rowId}::uuid
      `;
    }

    it('removes a stored quote of a deleted message through runSync', async () => {
      const openerId = idAt(0);
      const aId = idAt(10);
      const bId = idAt(20);
      await addRow(MessageRole.User, 'opener', at(0), [openerId]);
      await addRow(MessageRole.User, 'message A', at(10), [aId]);
      const bRowId = await addRowWithMeta({
        content: 'reply quoting A',
        seconds: 20,
        discordIds: [bId],
        metadata: { referencedMessages: [quoteOf(aId, 'message A')] },
      });

      const result = await syncSeeing([openerId, bId]);

      expect(result.deleted).toBe(1);
      expect(await rowDeletedAt(aId)).toBeInstanceOf(Date);
      expect(await rowDeletedAt(bId)).toBeNull();
      const { messageMetadata } = await rowMetaAndUpdatedAt(bRowId);
      expect(messageMetadata).toEqual({});
      expect(messageMetadata).not.toHaveProperty('referencedMessages');
      expect(summaries()[0]).toMatchObject({ quotesRemoved: 1 });
    });

    it('keeps remaining quoted messages in their original order when one is deleted', async () => {
      const openerId = idAt(0);
      const c1Id = idAt(5);
      const aId = idAt(10);
      const c2Id = idAt(15);
      const bId = idAt(20);
      await addRow(MessageRole.User, 'opener', at(0), [openerId]);
      await addRow(MessageRole.User, 'message C1', at(5), [c1Id]);
      await addRow(MessageRole.User, 'message A', at(10), [aId]);
      await addRow(MessageRole.User, 'message C2', at(15), [c2Id]);
      const quoteC1 = quoteOf(c1Id, 'message C1');
      const quoteC2 = quoteOf(c2Id, 'message C2');
      const bRowId = await addRowWithMeta({
        content: 'quoting C1, A, and C2',
        seconds: 20,
        discordIds: [bId],
        metadata: { referencedMessages: [quoteC1, quoteOf(aId, 'message A'), quoteC2] },
      });

      expect((await syncSeeing([openerId, c1Id, c2Id, bId])).deleted).toBe(1);

      const { messageMetadata } = await rowMetaAndUpdatedAt(bRowId);
      expect(messageMetadata).toEqual({ referencedMessages: [quoteC1, quoteC2] });
    });

    it('preserves sibling metadata keys when removing the last quote', async () => {
      const openerId = idAt(0);
      const aId = idAt(10);
      const bId = idAt(20);
      await addRow(MessageRole.User, 'opener', at(0), [openerId]);
      await addRow(MessageRole.User, 'message A', at(10), [aId]);
      const bRowId = await addRowWithMeta({
        content: 'forwarded row quoting A',
        seconds: 20,
        discordIds: [bId],
        metadata: {
          isForwarded: true,
          forwardedFrom: { authorName: 'Alice' },
          referencedMessages: [quoteOf(aId, 'message A')],
        },
      });

      expect((await syncSeeing([openerId, bId])).deleted).toBe(1);

      const { messageMetadata } = await rowMetaAndUpdatedAt(bRowId);
      expect(messageMetadata).toEqual({
        isForwarded: true,
        forwardedFrom: { authorName: 'Alice' },
      });
      expect(messageMetadata).not.toHaveProperty('referencedMessages');
    });

    it('leaves a quote of a still-visible message unchanged without moving updated_at', async () => {
      const openerId = idAt(0);
      const aId = idAt(10);
      const cId = idAt(15);
      const bId = idAt(20);
      await addRow(MessageRole.User, 'opener', at(0), [openerId]);
      await addRow(MessageRole.User, 'deleted A', at(10), [aId]);
      await addRow(MessageRole.User, 'visible C', at(15), [cId]);
      const quoteC = quoteOf(cId, 'visible C');
      const bRowId = await addRowWithMeta({
        content: 'quoting visible C only',
        seconds: 20,
        discordIds: [bId],
        metadata: { referencedMessages: [quoteC] },
      });
      await setUpdatedAt(bRowId, OLD_STAMP);

      expect((await syncSeeing([openerId, cId, bId])).deleted).toBe(1);

      const { messageMetadata, updatedAt } = await rowMetaAndUpdatedAt(bRowId);
      expect(messageMetadata).toEqual({ referencedMessages: [quoteC] });
      expect(updatedAt.getTime()).toBe(OLD_STAMP.getTime());
      expect(summaries()[0]).toMatchObject({ quotesRemoved: 0 });
    });

    it('cleans a quote stored on another personality’s row in the same channel', async () => {
      const openerId = idAt(0);
      const aId = idAt(10);
      const bId = idAt(20);
      await addRow(MessageRole.User, 'opener', at(0), [openerId]);
      await addRow(MessageRole.User, 'message A', at(10), [aId]);
      const bRowId = await addRowWithMeta({
        content: 'other bot row quoting A',
        seconds: 20,
        discordIds: [bId],
        personalityId: OTHER_PERSONALITY,
        metadata: { referencedMessages: [quoteOf(aId, 'message A')] },
      });

      expect((await syncSeeing([openerId])).deleted).toBe(1);

      const { messageMetadata } = await rowMetaAndUpdatedAt(bRowId);
      expect(messageMetadata).toEqual({});
      expect(summaries()[0]).toMatchObject({ quotesRemoved: 1 });
    });

    it('cleans a quote stored on a row in another channel', async () => {
      const openerId = idAt(0);
      const aId = idAt(10);
      const bId = idAt(20);
      await addRow(MessageRole.User, 'opener', at(0), [openerId]);
      await addRow(MessageRole.User, 'message A', at(10), [aId]);
      const bRowId = await addRowWithMeta({
        content: 'DM row quoting guild message A',
        seconds: 20,
        discordIds: [bId],
        channelId: OTHER_CHANNEL,
        guildId: null,
        metadata: { referencedMessages: [quoteOf(aId, 'message A')] },
      });

      expect((await syncSeeing([openerId])).deleted).toBe(1);

      const { messageMetadata } = await rowMetaAndUpdatedAt(bRowId);
      expect(messageMetadata).toEqual({});
      expect(summaries()[0]).toMatchObject({ quotesRemoved: 1 });
    });

    it('cleans a quote referencing the second Discord id of a two-message reply', async () => {
      const openerId = idAt(0);
      const bId = idAt(20);
      await addRow(MessageRole.User, 'opener', at(0), [openerId]);
      const first = await exchange(10, { replyIds: [idAt(11), idAt(12)] });
      const bRowId = await addRowWithMeta({
        content: 'quoting second chunk of reply',
        seconds: 20,
        discordIds: [bId],
        metadata: { referencedMessages: [quoteOf(first.replyIds[1], first.replyText)] },
      });

      expect((await syncSeeing([openerId, first.triggerId, bId])).deleted).toBe(1);

      expect(await rowDeletedAt(first.replyIds[0])).toBeInstanceOf(Date);
      const { messageMetadata } = await rowMetaAndUpdatedAt(bRowId);
      expect(messageMetadata).toEqual({});
    });

    it('keeps a stored quote entry that has no discordMessageId', async () => {
      const openerId = idAt(0);
      const aId = idAt(10);
      const bId = idAt(20);
      await addRow(MessageRole.User, 'opener', at(0), [openerId]);
      await addRow(MessageRole.User, 'message A', at(10), [aId]);
      const bRowId = await addRowWithMeta({
        content: 'row with an id-less quote entry',
        seconds: 20,
        discordIds: [bId],
      });
      const idLessEntry = {
        authorUsername: 'legacy',
        authorDisplayName: 'Legacy',
        content: 'kept without id',
        timestamp: at(0).toISOString(),
        locationContext: 'test',
      };
      const rawMetadata = JSON.stringify({
        referencedMessages: [quoteOf(aId, 'message A'), idLessEntry],
      });
      await prisma.$executeRaw`
        UPDATE conversation_history
        SET message_metadata = ${rawMetadata}::jsonb
        WHERE id = ${bRowId}::uuid
      `;

      expect((await syncSeeing([openerId, bId])).deleted).toBe(1);

      const { messageMetadata } = await rowMetaAndUpdatedAt(bRowId);
      expect(messageMetadata).toEqual({ referencedMessages: [idLessEntry] });
    });

    it('does not throw when referencedMessages is not an array', async () => {
      const openerId = idAt(0);
      const aId = idAt(10);
      const corruptId = idAt(15);
      const bId = idAt(20);
      await addRow(MessageRole.User, 'opener', at(0), [openerId]);
      await addRow(MessageRole.User, 'message A', at(10), [aId]);
      const corruptRowId = await addRowWithMeta({
        content: 'corrupt metadata row',
        seconds: 15,
        discordIds: [corruptId],
      });
      await prisma.$executeRaw`
        UPDATE conversation_history
        SET message_metadata = '{"referencedMessages": "not-an-array", "isForwarded": true}'::jsonb
        WHERE id = ${corruptRowId}::uuid
      `;
      const bRowId = await addRowWithMeta({
        content: 'normal row quoting A',
        seconds: 20,
        discordIds: [bId],
        metadata: { referencedMessages: [quoteOf(aId, 'message A')] },
      });

      expect((await syncSeeing([openerId, corruptId, bId])).deleted).toBe(1);

      expect((await rowMetaAndUpdatedAt(corruptRowId)).messageMetadata).toEqual({
        referencedMessages: 'not-an-array',
        isForwarded: true,
      });
      expect((await rowMetaAndUpdatedAt(bRowId)).messageMetadata).toEqual({});
      expect(await removeStoredQuotes(prisma, [corruptRowId], [aId])).toBe(0);
    });

    it('moves updated_at on a row whose stored quote was removed', async () => {
      const openerId = idAt(0);
      const aId = idAt(10);
      const bId = idAt(20);
      await addRow(MessageRole.User, 'opener', at(0), [openerId]);
      await addRow(MessageRole.User, 'message A', at(10), [aId]);
      const bRowId = await addRowWithMeta({
        content: 'row quoting A',
        seconds: 20,
        discordIds: [bId],
        metadata: { referencedMessages: [quoteOf(aId, 'message A')] },
      });
      await setUpdatedAt(bRowId, OLD_STAMP);

      expect((await syncSeeing([openerId, bId])).deleted).toBe(1);

      const { updatedAt } = await rowMetaAndUpdatedAt(bRowId);
      expect(updatedAt.getTime()).toBeGreaterThan(OLD_STAMP.getTime());
    });

    it('cuts deleted quoted text out of quoting exchanges’ memories and pending rows while keeping pinned, chunked, and surviving quotes', async () => {
      const openerId = idAt(0);
      const aId = idAt(10);
      const cId = idAt(15);
      const bId = idAt(20);
      const dmId = idAt(25);
      await addRow(MessageRole.User, 'opener', at(0), [openerId]);
      await addRow(MessageRole.User, 'deleted secret A', at(10), [aId]);
      await addRow(MessageRole.User, 'surviving message C', at(15), [cId]);
      await addRowWithMeta({
        content: 'reacting to A and C',
        seconds: 20,
        discordIds: [bId],
        metadata: {
          referencedMessages: [
            quoteOf(cId, 'surviving message C'),
            quoteOf(aId, 'deleted secret A'),
          ],
        },
      });
      // Cross-channel, cross-personality row quoting A.
      await addRowWithMeta({
        content: 'cross-channel quote of A',
        seconds: 25,
        discordIds: [dmId],
        channelId: OTHER_CHANNEL,
        personalityId: OTHER_PERSONALITY,
        guildId: null,
        metadata: { referencedMessages: [quoteOf(aId, 'deleted secret A')] },
      });

      const memMulti = await memory(
        '{user}: reacting to A and C\n\n[Referenced content: surviving message C\n\ndeleted secret A]\n{assistant}: Good point.',
        { messageIds: [bId] }
      );
      await prisma.memory.update({
        where: { id: memMulti },
        data: { factsExtractedAt: new Date('2026-01-01T00:00:00Z') },
      });
      const memPinned = await memory(
        '{user}: pinned\n\n[Referenced content: deleted secret A]\n{assistant}: Kept.',
        { messageIds: [bId], isLocked: true }
      );
      const memChunked = await memory(
        '{user}: chunked\n\n[Referenced content: deleted secret A]\n{assistant}: Kept.',
        { messageIds: [bId], chunkGroupId: GROUP }
      );
      const memCross = await memory(
        '{user}: cross-channel quote of A\n\n[Referenced content: deleted secret A]\n{assistant}: Interesting.',
        { messageIds: [dmId], personalityId: OTHER_PERSONALITY }
      );
      const pendingB = await pending(
        '{user}: reacting to A and C\n\n[Referenced content: deleted secret A]\n{assistant}: Good point.',
        [bId]
      );
      const activeFactId = await fact(memMulti);

      const written: { memoryId: string; content: string }[] = [];
      const enqueued: {
        channelId: string;
        personalityId: string;
        sourceMemoryIds: string[];
      }[] = [];
      const syncWithHooks = new ConversationSyncService(prisma, noLookup.lookup, {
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

      const result = await syncSeeing([openerId, cId, bId], undefined, syncWithHooks);

      expect(result.deleted).toBe(1);
      expect(written).toEqual(
        expect.arrayContaining([
          {
            memoryId: memMulti,
            content:
              '{user}: reacting to A and C\n\n[Referenced content: surviving message C]\n{assistant}: Good point.',
          },
          {
            memoryId: memCross,
            content: '{user}: cross-channel quote of A\n{assistant}: Interesting.',
          },
        ])
      );
      expect(written).toHaveLength(2);
      const pinnedRow = await prisma.memory.findUniqueOrThrow({ where: { id: memPinned } });
      expect(pinnedRow.content).toContain('deleted secret A');
      const chunkedRow = await prisma.memory.findUniqueOrThrow({ where: { id: memChunked } });
      expect(chunkedRow.content).toContain('deleted secret A');
      expect((await prisma.pendingMemory.findUniqueOrThrow({ where: { id: pendingB } })).text).toBe(
        '{user}: reacting to A and C\n{assistant}: Good point.'
      );
      expect(await factVisibility(activeFactId)).toBe('deleted');
      expect(enqueued).toEqual([
        {
          channelId: CHANNEL,
          personalityId: PERSONALITY,
          sourceMemoryIds: [memMulti],
        },
      ]);
      expect(summaries()[0]).toMatchObject({
        quotesRemoved: 2,
        quoteMemoriesCut: 2,
        quotePendingsCut: 1,
        quoteLockedSkipped: 1,
        quoteChunkedSkipped: 1,
      });
    });
  });
});
