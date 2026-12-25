/**
 * Component test: editing an assistant reply over REAL PGLite.
 *
 * Pins the access gate (a mocked prisma can only show that SOME filter was
 * passed) and the memory rewrite's scoping, including the shared-trigger case
 * where one user message produced replies from two personalities.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { Response } from 'express';
import { type PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import type { AuthenticatedRequest } from '../../types.js';
import type { RouteDeps } from '../routeDeps.js';

const OWNER_USER = '8d4f2a88-0000-4000-8000-00000000f001';
const OWNER_PERSONA = '8d4f2a88-0000-4000-8000-00000000f002';
const PERSONALITY_A = '8d4f2a88-0000-4000-8000-00000000f003';
const PERSONALITY_B = '8d4f2a88-0000-4000-8000-00000000f004';
const SYSTEM_PROMPT = '8d4f2a88-0000-4000-8000-00000000f005';
const OTHER_USER = '8d4f2a88-0000-4000-8000-00000000f006';
const OTHER_PERSONA = '8d4f2a88-0000-4000-8000-00000000f007';

const OWNER_DISCORD = '900000000000000081';
const OTHER_DISCORD = '900000000000000082';

const CHANNEL = '123456789012345678';
const TRIGGER_DISCORD_ID = '333333333333333333';
const REPLY_A_DISCORD_ID = '444444444444444441';
const REPLY_B_DISCORD_ID = '444444444444444442';

const TRIGGER_ROW = '8d4f2a88-0000-4000-8000-00000000f101';
const REPLY_A_ROW = '8d4f2a88-0000-4000-8000-00000000f102';
const REPLY_B_ROW = '8d4f2a88-0000-4000-8000-00000000f103';
const MEMORY_A = '8d4f2a88-0000-4000-8000-00000000f201';
const MEMORY_B = '8d4f2a88-0000-4000-8000-00000000f202';
const KNOWLEDGE_A = '8d4f2a88-0000-4000-8000-00000000f203';
const PENDING_A = '8d4f2a88-0000-4000-8000-00000000f301';
const PENDING_UNRELATED = '8d4f2a88-0000-4000-8000-00000000f302';

const TRIGGER_TIME = new Date('2026-06-04T12:00:00.000Z');
const REPLY_A_TIME = new Date('2026-06-04T12:00:05.000Z');
const REPLY_B_TIME = new Date('2026-06-04T12:00:06.000Z');

const { mockIsBotOwner } = vi.hoisted(() => ({ mockIsBotOwner: vi.fn(() => false) }));

vi.mock('@tzurot/common-types/utils/ownerMiddleware', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/ownerMiddleware')>(
    '@tzurot/common-types/utils/ownerMiddleware'
  );
  return { ...actual, isBotOwner: mockIsBotOwner };
});

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  };
});

import {
  handleCheckEditAssistantMessage,
  handleEditAssistantMessage,
  handleGetEditableMessage,
} from './historyEdit.js';
import { planRerollMemoryRemoval } from './rerollMemoryPlan.js';

describe('edit assistant reply (component, PGLite)', () => {
  let pglite: PGlite;
  let prisma: PrismaClient;

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;

    await seedUserWithPersona(prisma, {
      userId: OWNER_USER,
      personaId: OWNER_PERSONA,
      discordId: OWNER_DISCORD,
      username: 'edituser',
      personaName: 'Edit Persona',
      personaPreferredName: 'Editor',
      personaContent: 'The editing persona',
    });
    await seedUserWithPersona(prisma, {
      userId: OTHER_USER,
      personaId: OTHER_PERSONA,
      discordId: OTHER_DISCORD,
      username: 'otheredit',
      personaName: 'Other Persona',
      personaPreferredName: 'Otherer',
      personaContent: 'A different persona',
    });
    await prisma.$executeRaw`
      INSERT INTO system_prompts (id, name, content, updated_at)
      VALUES (${SYSTEM_PROMPT}::uuid, 'E Prompt', 'You are an edit bot.', NOW())
    `;
    await prisma.$executeRaw`
      INSERT INTO personalities (id, name, display_name, slug, system_prompt_id, character_info, personality_traits, owner_id, updated_at)
      VALUES (${PERSONALITY_A}::uuid, 'EBotA', 'E Bot A', 'ebot-a', ${SYSTEM_PROMPT}::uuid, 'A character', 'Thoughtful', ${OWNER_USER}::uuid, NOW()),
             (${PERSONALITY_B}::uuid, 'EBotB', 'E Bot B', 'ebot-b', ${SYSTEM_PROMPT}::uuid, 'B character', 'Quiet', ${OWNER_USER}::uuid, NOW())
    `;
  }, 60_000);

  afterAll(async () => {
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.$executeRaw`DELETE FROM pending_memories`;
    await prisma.$executeRaw`DELETE FROM memories`;
    await prisma.$executeRaw`DELETE FROM conversation_history`;
    await prisma.$executeRaw`DELETE FROM persona_personality_digests`;
    mockIsBotOwner.mockReturnValue(false);

    // One user message answered by two personalities (a shared trigger).
    await prisma.conversationHistory.createMany({
      data: [
        {
          id: TRIGGER_ROW,
          channelId: CHANNEL,
          personalityId: PERSONALITY_A,
          personaId: OWNER_PERSONA,
          role: 'user',
          content: 'hi',
          discordMessageId: [TRIGGER_DISCORD_ID],
          createdAt: TRIGGER_TIME,
        },
        {
          id: REPLY_A_ROW,
          channelId: CHANNEL,
          personalityId: PERSONALITY_A,
          personaId: OWNER_PERSONA,
          role: 'assistant',
          content: 'OLD-A',
          discordMessageId: [REPLY_A_DISCORD_ID],
          createdAt: REPLY_A_TIME,
        },
        {
          id: REPLY_B_ROW,
          channelId: CHANNEL,
          personalityId: PERSONALITY_B,
          personaId: OWNER_PERSONA,
          role: 'assistant',
          content: 'OLD-B',
          discordMessageId: [REPLY_B_DISCORD_ID],
          createdAt: REPLY_B_TIME,
        },
      ],
    });
    // Personality B's own trigger row (same Discord message, separate history).
    await prisma.conversationHistory.create({
      data: {
        id: '8d4f2a88-0000-4000-8000-00000000f104',
        channelId: CHANNEL,
        personalityId: PERSONALITY_B,
        personaId: OWNER_PERSONA,
        role: 'user',
        content: 'hi',
        discordMessageId: [TRIGGER_DISCORD_ID],
        createdAt: new Date('2026-06-04T12:00:00.500Z'),
      },
    });
    await prisma.memory.createMany({
      data: [
        {
          id: MEMORY_A,
          personaId: OWNER_PERSONA,
          personalityId: PERSONALITY_A,
          content: '{user}: hi\n{assistant}: OLD-A',
          messageIds: [TRIGGER_DISCORD_ID],
          senders: ['edituser'],
        },
        {
          id: MEMORY_B,
          personaId: OWNER_PERSONA,
          personalityId: PERSONALITY_B,
          content: '{user}: hi\n{assistant}: OLD-B',
          messageIds: [TRIGGER_DISCORD_ID],
          senders: ['edituser'],
        },
      ],
    });
  });

  function deps(): RouteDeps {
    return { prisma } as unknown as RouteDeps;
  }

  async function patch(userId: string, messageId: string, body: Record<string, unknown>) {
    const req = {
      userId,
      params: { messageId },
      body,
      query: {},
    } as unknown as AuthenticatedRequest;
    const json = vi.fn().mockReturnThis();
    const status = vi.fn().mockReturnThis();
    await handleEditAssistantMessage(deps())(
      req,
      { status, json } as unknown as Response,
      () => undefined
    );
    return { json, status };
  }

  async function content(table: 'conversation_history' | 'memories', id: string) {
    const rows =
      table === 'memories'
        ? await prisma.$queryRaw<
            { content: string }[]
          >`SELECT content FROM memories WHERE id = ${id}::uuid`
        : await prisma.$queryRaw<
            { content: string }[]
          >`SELECT content FROM conversation_history WHERE id = ${id}::uuid`;
    return rows[0].content;
  }

  it('404s a non-owner and leaves the row unchanged', async () => {
    const { status } = await patch(OTHER_DISCORD, REPLY_A_DISCORD_ID, {
      rowId: REPLY_A_ROW,
      content: 'HACKED',
      discordMessageIds: [REPLY_A_DISCORD_ID],
    });

    expect(status).toHaveBeenCalledWith(404);
    expect(await content('conversation_history', REPLY_A_ROW)).toBe('OLD-A');
    expect(await content('memories', MEMORY_A)).toBe('{user}: hi\n{assistant}: OLD-A');
  });

  it('updates the row for the persona owner', async () => {
    const { json } = await patch(OWNER_DISCORD, REPLY_A_DISCORD_ID, {
      rowId: REPLY_A_ROW,
      content: 'NEW-A',
      discordMessageIds: [REPLY_A_DISCORD_ID, '444444444444444449'],
    });

    expect(json).toHaveBeenCalledWith({ edited: true, memory: { kind: 'synced' } });
    const rows = await prisma.conversationHistory.findMany({
      where: { id: REPLY_A_ROW },
      select: { content: true, discordMessageId: true, editedAt: true },
      take: 1,
    });
    expect(rows[0].content).toBe('NEW-A');
    expect(rows[0].discordMessageId).toEqual([REPLY_A_DISCORD_ID, '444444444444444449']);
    expect(rows[0].editedAt).not.toBeNull();
  });

  it('clears the recap that used the edited row', async () => {
    const recap = await prisma.personaPersonalityDigest.create({
      data: {
        id: '8d4f2a88-0000-4000-8000-00000000f401',
        personaId: OWNER_PERSONA,
        personalityId: PERSONALITY_A,
        digestText: 'recap',
        digestStatus: 'done',
        sourceRowIds: [REPLY_A_ROW],
      },
    });

    await patch(OWNER_DISCORD, REPLY_A_DISCORD_ID, {
      rowId: REPLY_A_ROW,
      content: 'NEW-A',
      discordMessageIds: [REPLY_A_DISCORD_ID],
    });

    const stored = await prisma.personaPersonalityDigest.findUniqueOrThrow({
      where: { id: recap.id },
    });
    expect(stored.digestText).toBeNull();
    expect(stored.digestStatus).toBe('pending');
  });

  it('leaves the privacy mode and marks of the edited row unchanged', async () => {
    const stored = {
      turnMode: { usesPast: false, leavesTrace: false, knowsYou: true },
      incognito: true,
      incognitoKind: 'session',
    };
    await prisma.$executeRaw`UPDATE conversation_history SET message_metadata = ${JSON.stringify(stored)}::jsonb WHERE id = ${REPLY_A_ROW}::uuid`;

    await patch(OWNER_DISCORD, REPLY_A_DISCORD_ID, {
      rowId: REPLY_A_ROW,
      content: 'NEW-A',
      discordMessageIds: [REPLY_A_DISCORD_ID],
    });

    const row = await prisma.conversationHistory.findUniqueOrThrow({
      where: { id: REPLY_A_ROW },
      select: { content: true, messageMetadata: true },
    });
    expect(row).toEqual({ content: 'NEW-A', messageMetadata: stored });
  });

  it('rewrites only the edited personality memory when two share a trigger', async () => {
    await patch(OWNER_DISCORD, REPLY_A_DISCORD_ID, {
      rowId: REPLY_A_ROW,
      content: 'NEW-A',
      discordMessageIds: [REPLY_A_DISCORD_ID],
    });

    expect(await content('memories', MEMORY_A)).toBe('{user}: hi\n{assistant}: NEW-A');
    expect(await content('memories', MEMORY_B)).toBe('{user}: hi\n{assistant}: OLD-B');
  });

  async function pendingText(id: string) {
    const rows = await prisma.pendingMemory.findMany({
      where: { id },
      select: { text: true },
      take: 1,
    });
    return rows[0].text;
  }

  async function seedPending(id: string, personalityId: string, messageIds: string[]) {
    await prisma.pendingMemory.create({
      data: {
        id,
        personaId: OWNER_PERSONA,
        personalityId,
        text: '{user}: hi\n{assistant}: OLD-A',
        metadata: { messageIds },
      },
    });
  }

  it('rewrites the pending memory matched through metadata.messageIds', async () => {
    await prisma.memory.deleteMany({ where: { id: MEMORY_A } });
    await seedPending(PENDING_A, PERSONALITY_A, [TRIGGER_DISCORD_ID]);
    await seedPending(PENDING_UNRELATED, PERSONALITY_A, ['555555555555555555']);

    const { json } = await patch(OWNER_DISCORD, REPLY_A_DISCORD_ID, {
      rowId: REPLY_A_ROW,
      content: 'NEW-A',
      discordMessageIds: [REPLY_A_DISCORD_ID],
    });

    expect(json).toHaveBeenCalledWith({ edited: true, memory: { kind: 'synced' } });
    expect(await pendingText(PENDING_A)).toBe('{user}: hi\n{assistant}: NEW-A');
    expect(await pendingText(PENDING_UNRELATED)).toBe('{user}: hi\n{assistant}: OLD-A');
  });

  it('edit-check and PATCH agree for a user-part-block memory and a reply ending in a bracket', async () => {
    const stored = '{user}: hi\n\n[Referenced content: a quote]\n{assistant}: OLD-A';
    await prisma.memory.update({ where: { id: MEMORY_A }, data: { content: stored } });
    const reply = '*smiles* [waves]';

    const checkReq = {
      userId: OWNER_DISCORD,
      params: { messageId: REPLY_A_DISCORD_ID },
      body: { rowId: REPLY_A_ROW, content: reply },
      query: {},
    } as unknown as AuthenticatedRequest;
    const checkJson = vi.fn().mockReturnThis();
    await handleCheckEditAssistantMessage(deps())(
      checkReq,
      { status: vi.fn().mockReturnThis(), json: checkJson } as unknown as Response,
      () => undefined
    );
    expect(checkJson).toHaveBeenCalledWith(
      expect.objectContaining({ rowId: REPLY_A_ROW, memorySync: { kind: 'sync' } })
    );

    const { json } = await patch(OWNER_DISCORD, REPLY_A_DISCORD_ID, {
      rowId: REPLY_A_ROW,
      content: reply,
      discordMessageIds: [REPLY_A_DISCORD_ID],
    });

    expect(json).toHaveBeenCalledWith({ edited: true, memory: { kind: 'synced' } });
    expect(await content('memories', MEMORY_A)).toBe(
      '{user}: hi\n\n[Referenced content: a quote]\n{assistant}: *smiles* [waves]'
    );
  });

  describe('coalesced reply answering two users', () => {
    const SIBLING_TRIGGER_ROW = '8d4f2a88-0000-4000-8000-00000000f105';
    const SIBLING_MEMORY = '8d4f2a88-0000-4000-8000-00000000f204';
    const SIBLING_PENDING = '8d4f2a88-0000-4000-8000-00000000f303';
    const SIBLING_DISCORD_ID = '666666666666666666';

    beforeEach(async () => {
      // The other user's message, answered by the same reply (coalesced).
      await prisma.conversationHistory.create({
        data: {
          id: SIBLING_TRIGGER_ROW,
          channelId: CHANNEL,
          personalityId: PERSONALITY_A,
          personaId: OTHER_PERSONA,
          role: 'user',
          content: 'yo',
          discordMessageId: [SIBLING_DISCORD_ID],
          createdAt: new Date('2026-06-04T12:00:03.000Z'),
        },
      });
      await prisma.memory.create({
        data: {
          id: SIBLING_MEMORY,
          personaId: OTHER_PERSONA,
          personalityId: PERSONALITY_A,
          content: '{user}: yo\n{assistant}: OLD-A',
          messageIds: [SIBLING_DISCORD_ID],
          senders: ['otheredit'],
        },
      });
    });

    async function check(reply: string) {
      const json = vi.fn().mockReturnThis();
      await handleCheckEditAssistantMessage(deps())(
        {
          userId: OWNER_DISCORD,
          params: { messageId: REPLY_A_DISCORD_ID },
          body: { rowId: REPLY_A_ROW, content: reply },
          query: {},
        } as unknown as AuthenticatedRequest,
        { status: vi.fn().mockReturnThis(), json } as unknown as Response,
        () => undefined
      );
      return json;
    }

    it('rewrites the other user memory and pending row along with the editor', async () => {
      await prisma.pendingMemory.create({
        data: {
          id: SIBLING_PENDING,
          personaId: OTHER_PERSONA,
          personalityId: PERSONALITY_A,
          text: '{user}: yo\n{assistant}: OLD-A',
          metadata: { messageIds: [SIBLING_DISCORD_ID] },
        },
      });

      const { json } = await patch(OWNER_DISCORD, REPLY_A_DISCORD_ID, {
        rowId: REPLY_A_ROW,
        content: 'NEW-A',
        discordMessageIds: [REPLY_A_DISCORD_ID],
      });

      expect(json).toHaveBeenCalledWith({ edited: true, memory: { kind: 'synced' } });
      expect(await content('memories', MEMORY_A)).toBe('{user}: hi\n{assistant}: NEW-A');
      expect(await content('memories', SIBLING_MEMORY)).toBe('{user}: yo\n{assistant}: NEW-A');
      expect(await pendingText(SIBLING_PENDING)).toBe('{user}: yo\n{assistant}: NEW-A');
      expect(await content('memories', MEMORY_B)).toBe('{user}: hi\n{assistant}: OLD-B');
    });

    describe("the editor's own earlier message under one reply", () => {
      const EARLIER_TRIGGER_ROW = '8d4f2a88-0000-4000-8000-00000000f107';
      const EARLIER_MEMORY = '8d4f2a88-0000-4000-8000-00000000f205';
      const EARLIER_DISCORD_ID = '888888888888888888';

      beforeEach(async () => {
        // m1 (earlier) then the primary trigger m2 (TRIGGER_ROW), one reply after.
        await prisma.conversationHistory.create({
          data: {
            id: EARLIER_TRIGGER_ROW,
            channelId: CHANNEL,
            personalityId: PERSONALITY_A,
            personaId: OWNER_PERSONA,
            role: 'user',
            content: 'hello first',
            discordMessageId: [EARLIER_DISCORD_ID],
            createdAt: new Date('2026-06-04T11:59:58.000Z'),
          },
        });
        await prisma.memory.create({
          data: {
            id: EARLIER_MEMORY,
            personaId: OWNER_PERSONA,
            personalityId: PERSONALITY_A,
            content: '{user}: hello first\n{assistant}: OLD-A',
            messageIds: [EARLIER_DISCORD_ID],
            senders: ['edituser'],
          },
        });
      });

      it('rewrites the memory keyed on the earlier trigger as well as the primary one', async () => {
        const { json } = await patch(OWNER_DISCORD, REPLY_A_DISCORD_ID, {
          rowId: REPLY_A_ROW,
          content: 'NEW-A',
          discordMessageIds: [REPLY_A_DISCORD_ID],
        });

        expect(json).toHaveBeenCalledWith({ edited: true, memory: { kind: 'synced' } });
        expect(await content('memories', MEMORY_A)).toBe('{user}: hi\n{assistant}: NEW-A');
        expect(await content('memories', EARLIER_MEMORY)).toBe(
          '{user}: hello first\n{assistant}: NEW-A'
        );
      });

      it('refuses the edit-check with locked when the earlier memory is locked', async () => {
        await prisma.memory.update({ where: { id: EARLIER_MEMORY }, data: { isLocked: true } });

        const json = await check('NEW-A');

        expect(json).toHaveBeenCalledWith(
          expect.objectContaining({ memorySync: { kind: 'blocked', reason: 'locked' } })
        );
      });
    });

    it('refuses the edit-check when the other user memory is locked', async () => {
      await prisma.memory.update({ where: { id: SIBLING_MEMORY }, data: { isLocked: true } });

      const json = await check('NEW-A');

      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({ memorySync: { kind: 'blocked', reason: 'other-locked' } })
      );
      expect(await content('memories', SIBLING_MEMORY)).toBe('{user}: yo\n{assistant}: OLD-A');
    });

    it('leaves a sibling memory of a different reply alone, even when locked', async () => {
      await prisma.memory.update({
        where: { id: SIBLING_MEMORY },
        data: { content: '{user}: yo\n{assistant}: SOMETHING ELSE', isLocked: true },
      });

      const json = await check('NEW-A');
      expect(json).toHaveBeenCalledWith(expect.objectContaining({ memorySync: { kind: 'sync' } }));

      await patch(OWNER_DISCORD, REPLY_A_DISCORD_ID, {
        rowId: REPLY_A_ROW,
        content: 'NEW-A',
        discordMessageIds: [REPLY_A_DISCORD_ID],
      });
      expect(await content('memories', SIBLING_MEMORY)).toBe(
        '{user}: yo\n{assistant}: SOMETHING ELSE'
      );
    });

    it('ignores another user trigger that predates the personality previous reply', async () => {
      // The previous reply went to the other user, so it is not this edit's trigger pairing.
      await prisma.conversationHistory.create({
        data: {
          id: '8d4f2a88-0000-4000-8000-00000000f106',
          channelId: CHANNEL,
          personalityId: PERSONALITY_A,
          personaId: OTHER_PERSONA,
          role: 'assistant',
          content: 'EARLIER',
          discordMessageId: ['777777777777777777'],
          createdAt: new Date('2026-06-04T12:00:04.000Z'),
        },
      });

      const json = await check('NEW-A');

      expect(json).toHaveBeenCalledWith(expect.objectContaining({ memorySync: { kind: 'sync' } }));
      await patch(OWNER_DISCORD, REPLY_A_DISCORD_ID, {
        rowId: REPLY_A_ROW,
        content: 'NEW-A',
        discordMessageIds: [REPLY_A_DISCORD_ID],
      });
      expect(await content('memories', SIBLING_MEMORY)).toBe('{user}: yo\n{assistant}: OLD-A');
    });
  });

  it('ignores a non-memory row that shares the trigger id', async () => {
    await prisma.memory.create({
      data: {
        id: KNOWLEDGE_A,
        personaId: OWNER_PERSONA,
        personalityId: PERSONALITY_A,
        content: '{user}: hi\n{assistant}: KNOWLEDGE',
        messageIds: [TRIGGER_DISCORD_ID],
        senders: ['edituser'],
        type: 'knowledge',
      },
    });

    const { json } = await patch(OWNER_DISCORD, REPLY_A_DISCORD_ID, {
      rowId: REPLY_A_ROW,
      content: 'NEW-A',
      discordMessageIds: [REPLY_A_DISCORD_ID],
    });

    expect(json).toHaveBeenCalledWith({ edited: true, memory: { kind: 'synced' } });
    expect(await content('memories', MEMORY_A)).toBe('{user}: hi\n{assistant}: NEW-A');
    expect(await content('memories', KNOWLEDGE_A)).toBe('{user}: hi\n{assistant}: KNOWLEDGE');
  });

  it('refuses stale edit-check and PATCH after a reroll commits, while allowing edit-after-reroll on the new row', async () => {
    const REROLLED_ROW = '8d4f2a88-0000-4000-8000-00000000f199';
    const REROLLED_MEMORY = '8d4f2a88-0000-4000-8000-00000000f299';
    // Simulate a reroll commit replacing REPLY_A_ROW on the same Discord message id.
    await prisma.conversationHistory.update({
      where: { id: REPLY_A_ROW },
      data: { deletedAt: new Date('2026-06-04T12:01:00.000Z') },
    });
    await prisma.conversationHistory.create({
      data: {
        id: REROLLED_ROW,
        channelId: CHANNEL,
        personalityId: PERSONALITY_A,
        personaId: OWNER_PERSONA,
        role: 'assistant',
        content: 'REROLLED-A',
        discordMessageId: [REPLY_A_DISCORD_ID],
        createdAt: REPLY_A_TIME,
      },
    });
    await prisma.memory.delete({ where: { id: MEMORY_A } });
    await prisma.memory.create({
      data: {
        id: REROLLED_MEMORY,
        personaId: OWNER_PERSONA,
        personalityId: PERSONALITY_A,
        content: '{user}: hi\n{assistant}: REROLLED-A',
        messageIds: [TRIGGER_DISCORD_ID],
        senders: ['edituser'],
      },
    });

    // Stale edit-check with the pre-reroll rowId is refused with 409 ROW_CHANGED.
    const checkStatus = vi.fn().mockReturnThis();
    const checkJson = vi.fn().mockReturnThis();
    await handleCheckEditAssistantMessage(deps())(
      {
        userId: OWNER_DISCORD,
        params: { messageId: REPLY_A_DISCORD_ID },
        body: { rowId: REPLY_A_ROW, content: 'STALE-EDIT' },
        query: {},
      } as unknown as AuthenticatedRequest,
      { status: checkStatus, json: checkJson } as unknown as Response,
      () => undefined
    );
    expect(checkStatus).toHaveBeenCalledWith(409);
    expect(checkJson).toHaveBeenCalledWith(expect.objectContaining({ code: 'ROW_CHANGED' }));

    // Stale PATCH with the pre-reroll rowId is refused and leaves the rerolled row & memory intact.
    const stalePatch = await patch(OWNER_DISCORD, REPLY_A_DISCORD_ID, {
      rowId: REPLY_A_ROW,
      content: 'STALE-EDIT',
      discordMessageIds: [REPLY_A_DISCORD_ID],
    });
    expect(stalePatch.status).toHaveBeenCalledWith(409);
    expect(stalePatch.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'ROW_CHANGED' }));
    expect(await content('conversation_history', REROLLED_ROW)).toBe('REROLLED-A');
    expect(await content('memories', REROLLED_MEMORY)).toBe('{user}: hi\n{assistant}: REROLLED-A');

    // Fresh edit-after-reroll carrying the replacement rowId succeeds cleanly.
    const freshPatch = await patch(OWNER_DISCORD, REPLY_A_DISCORD_ID, {
      rowId: REROLLED_ROW,
      content: 'EDITED-AFTER-REROLL',
      discordMessageIds: [REPLY_A_DISCORD_ID],
    });
    expect(freshPatch.json).toHaveBeenCalledWith({ edited: true, memory: { kind: 'synced' } });
    expect(await content('conversation_history', REROLLED_ROW)).toBe('EDITED-AFTER-REROLL');
    expect(await content('memories', REROLLED_MEMORY)).toBe(
      '{user}: hi\n{assistant}: EDITED-AFTER-REROLL'
    );
  });

  describe('untriggered personal weigh-in replies', () => {
    const WEIGH_IN_CHANNEL = '123456789012345690';
    const WEIGH_IN_ROW = '8d4f2a88-0000-4000-8000-00000000f501';
    const WEIGH_IN_DISCORD_ID = '444444444444444480';
    const WEIGH_IN_MEMORY = '8d4f2a88-0000-4000-8000-00000000f601';
    const WEIGH_IN_MEMORY_DUP = '8d4f2a88-0000-4000-8000-00000000f602';
    const WEIGH_IN_PENDING = '8d4f2a88-0000-4000-8000-00000000f701';
    const WEIGH_IN_TIME = new Date('2026-06-05T09:00:00.000Z');

    async function getEditable(userId: string, messageId: string) {
      const req = {
        userId,
        params: { messageId },
        body: {},
        query: {},
      } as unknown as AuthenticatedRequest;
      const json = vi.fn().mockReturnThis();
      const status = vi.fn().mockReturnThis();
      await handleGetEditableMessage(deps())(
        req,
        { status, json } as unknown as Response,
        () => undefined
      );
      return { json, status };
    }

    async function editCheck(userId: string, messageId: string, rowId: string, reply: string) {
      const req = {
        userId,
        params: { messageId },
        body: { rowId, content: reply },
        query: {},
      } as unknown as AuthenticatedRequest;
      const json = vi.fn().mockReturnThis();
      const status = vi.fn().mockReturnThis();
      await handleCheckEditAssistantMessage(deps())(
        req,
        { status, json } as unknown as Response,
        () => undefined
      );
      return { json, status };
    }

    beforeEach(async () => {
      await prisma.conversationHistory.create({
        data: {
          id: WEIGH_IN_ROW,
          channelId: WEIGH_IN_CHANNEL,
          personalityId: PERSONALITY_A,
          personaId: OWNER_PERSONA,
          role: 'assistant',
          content: 'WEIGH-IN-OLD',
          discordMessageId: [WEIGH_IN_DISCORD_ID],
          createdAt: WEIGH_IN_TIME,
        },
      });
      await prisma.memory.create({
        data: {
          id: WEIGH_IN_MEMORY,
          personaId: OWNER_PERSONA,
          personalityId: PERSONALITY_A,
          channelId: WEIGH_IN_CHANNEL,
          content: '{user}: nudge\n{assistant}: WEIGH-IN-OLD',
          messageIds: [],
          senders: ['edituser'],
          createdAt: new Date(WEIGH_IN_TIME.getTime() + 5_000),
        },
      });
    });

    it('syncs the untriggered memory and pending row across GET, edit-check, and PATCH', async () => {
      await prisma.pendingMemory.create({
        data: {
          id: WEIGH_IN_PENDING,
          personaId: OWNER_PERSONA,
          personalityId: PERSONALITY_A,
          text: '{user}: nudge\n{assistant}: WEIGH-IN-OLD',
          metadata: { channelId: WEIGH_IN_CHANNEL, messageIds: [] },
          createdAt: new Date(WEIGH_IN_TIME.getTime() + 5_000),
        },
      });

      const getRes = await getEditable(OWNER_DISCORD, WEIGH_IN_DISCORD_ID);
      expect(getRes.json).toHaveBeenCalledWith(
        expect.objectContaining({
          rowId: WEIGH_IN_ROW,
          memorySync: { kind: 'sync' },
        })
      );

      const checkRes = await editCheck(
        OWNER_DISCORD,
        WEIGH_IN_DISCORD_ID,
        WEIGH_IN_ROW,
        'WEIGH-IN-NEW'
      );
      expect(checkRes.json).toHaveBeenCalledWith(
        expect.objectContaining({
          rowId: WEIGH_IN_ROW,
          memorySync: { kind: 'sync' },
        })
      );

      const patchRes = await patch(OWNER_DISCORD, WEIGH_IN_DISCORD_ID, {
        rowId: WEIGH_IN_ROW,
        content: 'WEIGH-IN-NEW',
        discordMessageIds: [WEIGH_IN_DISCORD_ID],
      });
      expect(patchRes.json).toHaveBeenCalledWith({ edited: true, memory: { kind: 'synced' } });
      expect(await content('conversation_history', WEIGH_IN_ROW)).toBe('WEIGH-IN-NEW');
      expect(await content('memories', WEIGH_IN_MEMORY)).toBe(
        '{user}: nudge\n{assistant}: WEIGH-IN-NEW'
      );
      expect(await pendingText(WEIGH_IN_PENDING)).toBe('{user}: nudge\n{assistant}: WEIGH-IN-NEW');
    });

    it('blocks locked on a locked untriggered weigh-in memory', async () => {
      await prisma.memory.update({ where: { id: WEIGH_IN_MEMORY }, data: { isLocked: true } });

      const { json } = await editCheck(
        OWNER_DISCORD,
        WEIGH_IN_DISCORD_ID,
        WEIGH_IN_ROW,
        'WEIGH-IN-NEW'
      );
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({ memorySync: { kind: 'blocked', reason: 'locked' } })
      );
    });

    it('blocks ambiguous when two untriggered memories have identical reply text', async () => {
      await prisma.memory.create({
        data: {
          id: WEIGH_IN_MEMORY_DUP,
          personaId: OWNER_PERSONA,
          personalityId: PERSONALITY_A,
          channelId: WEIGH_IN_CHANNEL,
          content: '{user}: second nudge\n{assistant}: WEIGH-IN-OLD',
          messageIds: [],
          senders: ['edituser'],
          createdAt: new Date(WEIGH_IN_TIME.getTime() + 10_000),
        },
      });

      const { json } = await editCheck(
        OWNER_DISCORD,
        WEIGH_IN_DISCORD_ID,
        WEIGH_IN_ROW,
        'WEIGH-IN-NEW'
      );
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({ memorySync: { kind: 'blocked', reason: 'ambiguous' } })
      );
    });

    it('blocks reply-off-template for an unrewritable new reply on an untriggered weigh-in', async () => {
      const { json } = await editCheck(
        OWNER_DISCORD,
        WEIGH_IN_DISCORD_ID,
        WEIGH_IN_ROW,
        'bad\n{assistant}: injected'
      );
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({ memorySync: { kind: 'blocked', reason: 'reply-off-template' } })
      );
    });

    it('rewrites only the weigh-in memory when preceded within 60s by a completed exchange of the same persona', async () => {
      const afterTurnRow = '8d4f2a88-0000-4000-8000-00000000f502';
      const afterTurnDiscordId = '444444444444444481';
      const afterTurnMemory = '8d4f2a88-0000-4000-8000-00000000f603';
      const afterTurnTime = new Date(REPLY_A_TIME.getTime() + 20_000);

      await prisma.conversationHistory.create({
        data: {
          id: afterTurnRow,
          channelId: CHANNEL,
          personalityId: PERSONALITY_A,
          personaId: OWNER_PERSONA,
          role: 'assistant',
          content: 'WEIGH-IN-AFTER-TURN',
          discordMessageId: [afterTurnDiscordId],
          createdAt: afterTurnTime,
        },
      });
      await prisma.memory.create({
        data: {
          id: afterTurnMemory,
          personaId: OWNER_PERSONA,
          personalityId: PERSONALITY_A,
          channelId: CHANNEL,
          content: '{user}: nudge\n{assistant}: WEIGH-IN-AFTER-TURN',
          messageIds: [],
          senders: ['edituser'],
          createdAt: new Date(afterTurnTime.getTime() + 5_000),
        },
      });

      const checkRes = await editCheck(
        OWNER_DISCORD,
        afterTurnDiscordId,
        afterTurnRow,
        'WEIGH-IN-AFTER-TURN-NEW'
      );
      expect(checkRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ memorySync: { kind: 'sync' } })
      );

      const patchRes = await patch(OWNER_DISCORD, afterTurnDiscordId, {
        rowId: afterTurnRow,
        content: 'WEIGH-IN-AFTER-TURN-NEW',
        discordMessageIds: [afterTurnDiscordId],
      });
      expect(patchRes.json).toHaveBeenCalledWith({ edited: true, memory: { kind: 'synced' } });
      expect(await content('memories', afterTurnMemory)).toBe(
        '{user}: nudge\n{assistant}: WEIGH-IN-AFTER-TURN-NEW'
      );
      expect(await content('memories', MEMORY_A)).toBe('{user}: hi\n{assistant}: OLD-A');
    });

    it('rewrites the weigh-in memory when preceded within 60s by an unanswered user row of the same persona', async () => {
      const unansweredChannel = '123456789012345691';
      const unansweredUserRow = '8d4f2a88-0000-4000-8000-00000000f503';
      const weighInAfterUnansweredRow = '8d4f2a88-0000-4000-8000-00000000f504';
      const weighInAfterUnansweredDiscordId = '444444444444444482';
      const weighInAfterUnansweredMemory = '8d4f2a88-0000-4000-8000-00000000f604';
      const userTime = new Date('2026-06-05T10:00:00.000Z');
      const weighInTime = new Date(userTime.getTime() + 20_000);

      await prisma.conversationHistory.createMany({
        data: [
          {
            id: unansweredUserRow,
            channelId: unansweredChannel,
            personalityId: PERSONALITY_A,
            personaId: OWNER_PERSONA,
            role: 'user',
            content: 'hello unanswered',
            discordMessageId: ['999999999999999901'],
            createdAt: userTime,
          },
          {
            id: weighInAfterUnansweredRow,
            channelId: unansweredChannel,
            personalityId: PERSONALITY_A,
            personaId: OWNER_PERSONA,
            role: 'assistant',
            content: 'WEIGH-IN-UNANSWERED',
            discordMessageId: [weighInAfterUnansweredDiscordId],
            createdAt: weighInTime,
          },
        ],
      });
      await prisma.memory.create({
        data: {
          id: weighInAfterUnansweredMemory,
          personaId: OWNER_PERSONA,
          personalityId: PERSONALITY_A,
          channelId: unansweredChannel,
          content: '{user}: nudge\n{assistant}: WEIGH-IN-UNANSWERED',
          messageIds: [],
          senders: ['edituser'],
          createdAt: new Date(weighInTime.getTime() + 5_000),
        },
      });

      const checkRes = await editCheck(
        OWNER_DISCORD,
        weighInAfterUnansweredDiscordId,
        weighInAfterUnansweredRow,
        'WEIGH-IN-UNANSWERED-NEW'
      );
      expect(checkRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ memorySync: { kind: 'sync' } })
      );

      const patchRes = await patch(OWNER_DISCORD, weighInAfterUnansweredDiscordId, {
        rowId: weighInAfterUnansweredRow,
        content: 'WEIGH-IN-UNANSWERED-NEW',
        discordMessageIds: [weighInAfterUnansweredDiscordId],
      });
      expect(patchRes.json).toHaveBeenCalledWith({ edited: true, memory: { kind: 'synced' } });
      expect(await content('memories', weighInAfterUnansweredMemory)).toBe(
        '{user}: nudge\n{assistant}: WEIGH-IN-UNANSWERED-NEW'
      );
    });

    it('leaves a later unrelated weigh-in memory with identical text untouched on Edit and Reroll of a memory-less triggered reply', async () => {
      const hazardChannel = '123456789012345692';
      const u1RowId = '8d4f2a88-0000-4000-8000-00000000f505';
      const r1RowId = '8d4f2a88-0000-4000-8000-00000000f506';
      const r2RowId = '8d4f2a88-0000-4000-8000-00000000f507';
      const m2Id = '8d4f2a88-0000-4000-8000-00000000f605';
      const r1DiscordId = '444444444444444483';
      const r2DiscordId = '444444444444444484';
      const t0 = new Date('2026-06-05T11:00:00.000Z');
      const r1Time = new Date(t0.getTime() + 2_000);
      const r2Time = new Date(t0.getTime() + 5 * 60_000);

      await prisma.conversationHistory.createMany({
        data: [
          {
            id: u1RowId,
            channelId: hazardChannel,
            personalityId: PERSONALITY_A,
            personaId: OWNER_PERSONA,
            role: 'user',
            content: 'quick question',
            discordMessageId: ['999999999999999902'],
            createdAt: t0,
          },
          {
            id: r1RowId,
            channelId: hazardChannel,
            personalityId: PERSONALITY_A,
            personaId: OWNER_PERSONA,
            role: 'assistant',
            content: 'Yes.',
            discordMessageId: [r1DiscordId],
            createdAt: r1Time,
          },
          {
            id: r2RowId,
            channelId: hazardChannel,
            personalityId: PERSONALITY_A,
            personaId: OWNER_PERSONA,
            role: 'assistant',
            content: 'Yes.',
            discordMessageId: [r2DiscordId],
            createdAt: r2Time,
          },
        ],
      });
      await prisma.memory.create({
        data: {
          id: m2Id,
          personaId: OWNER_PERSONA,
          personalityId: PERSONALITY_A,
          channelId: hazardChannel,
          content: '{user}: nudge\n{assistant}: Yes.',
          messageIds: [],
          senders: ['edituser'],
          createdAt: new Date(r2Time.getTime() + 5_000),
        },
      });

      const r1Row = {
        id: r1RowId,
        content: 'Yes.',
        channelId: hazardChannel,
        personaId: OWNER_PERSONA,
        personalityId: PERSONALITY_A,
        createdAt: r1Time,
      };
      expect(await planRerollMemoryRemoval(prisma, r1Row)).toEqual({ kind: 'none' });

      const checkRes = await editCheck(OWNER_DISCORD, r1DiscordId, r1RowId, 'No.');
      expect(checkRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ rowId: r1RowId, memorySync: { kind: 'none' } })
      );

      const patchRes = await patch(OWNER_DISCORD, r1DiscordId, {
        rowId: r1RowId,
        content: 'No.',
        discordMessageIds: [r1DiscordId],
      });
      expect(patchRes.json).toHaveBeenCalledWith({ edited: true, memory: { kind: 'none' } });
      expect(await content('conversation_history', r1RowId)).toBe('No.');
      expect(await content('memories', m2Id)).toBe('{user}: nudge\n{assistant}: Yes.');
    });

    it('keeps Edit unblocked for a blank-content reply with no trigger while keeping Reroll blocked as ambiguous', async () => {
      const blankChannel = '123456789012345693';
      const blankRowId = '8d4f2a88-0000-4000-8000-00000000f508';
      const blankDiscordId = '444444444444444485';
      const unrelatedMemoryId = '8d4f2a88-0000-4000-8000-00000000f606';
      const blankTime = new Date('2026-06-05T12:00:00.000Z');

      await prisma.conversationHistory.create({
        data: {
          id: blankRowId,
          channelId: blankChannel,
          personalityId: PERSONALITY_A,
          personaId: OWNER_PERSONA,
          role: 'assistant',
          content: '',
          discordMessageId: [blankDiscordId],
          createdAt: blankTime,
        },
      });
      await prisma.memory.create({
        data: {
          id: unrelatedMemoryId,
          personaId: OWNER_PERSONA,
          personalityId: PERSONALITY_A,
          channelId: blankChannel,
          content: '{user}: nudge\n{assistant}: OTHER-REPLY',
          messageIds: [],
          senders: ['edituser'],
          createdAt: new Date(blankTime.getTime() + 5_000),
        },
      });

      const blankRow = {
        id: blankRowId,
        content: '',
        channelId: blankChannel,
        personaId: OWNER_PERSONA,
        personalityId: PERSONALITY_A,
        createdAt: blankTime,
      };
      expect(await planRerollMemoryRemoval(prisma, blankRow)).toEqual({
        kind: 'blocked',
        reason: 'ambiguous',
      });

      const getRes = await getEditable(OWNER_DISCORD, blankDiscordId);
      expect(getRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ rowId: blankRowId, memorySync: { kind: 'none' } })
      );

      const checkRes = await editCheck(OWNER_DISCORD, blankDiscordId, blankRowId, 'FILLED-IN');
      expect(checkRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ rowId: blankRowId, memorySync: { kind: 'none' } })
      );

      const patchRes = await patch(OWNER_DISCORD, blankDiscordId, {
        rowId: blankRowId,
        content: 'FILLED-IN',
        discordMessageIds: [blankDiscordId],
      });
      expect(patchRes.json).toHaveBeenCalledWith({ edited: true, memory: { kind: 'none' } });
      expect(await content('conversation_history', blankRowId)).toBe('FILLED-IN');
      expect(await content('memories', unrelatedMemoryId)).toBe(
        '{user}: nudge\n{assistant}: OTHER-REPLY'
      );
    });
  });
});
