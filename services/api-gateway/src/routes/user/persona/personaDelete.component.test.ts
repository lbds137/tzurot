/**
 * Route-level component test for persona delete-impact preview and atomic
 * persona deletion over the REAL mounted gateway surface (conformance harness:
 * generated mounts, real auth middleware, PGLite, mock Redis).
 *
 * Verifies:
 * 1. GET /api/user/persona/:id/delete-impact counts only live rows
 *    (`deletedAt: null` messages, `visibility: 'normal'` memories,
 *    `visibility: 'normal' && isLocked: true` pinned memories) scoped strictly
 *    to the requested persona.
 * 2. DELETE /api/user/persona/:id cascades the persona's history, memories
 *    (including locked memories), and facts AND deletes orphaned
 *    `pending_memories` rows (including rows with `conversationHistoryId: null`),
 *    while leaving other personas' rows untouched.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import {
  DeletePersonaResponseSchema,
  PersonaDeleteImpactResponseSchema,
} from '@tzurot/common-types/schemas/api/persona';
import {
  buildConformanceHarness,
  authHeaders,
  type ConformanceHarness,
} from '../../conformance/fixtures/harness.js';
import { createPersona, createPersonality } from '../../conformance/fixtures/seedHelpers.js';

const TARGET_LIVE_MSG_1 = '11111111-1111-4111-8111-111111110001';
const TARGET_LIVE_MSG_2 = '11111111-1111-4111-8111-111111110002';
const TARGET_DELETED_MSG = '11111111-1111-4111-8111-111111110003';
const OTHER_LIVE_MSG = '11111111-1111-4111-8111-111111110004';

const TARGET_MEM_UNLOCKED_1 = '11111111-1111-4111-8111-111111110101';
const TARGET_MEM_UNLOCKED_2 = '11111111-1111-4111-8111-111111110102';
const TARGET_MEM_LOCKED = '11111111-1111-4111-8111-111111110103';
const TARGET_MEM_DELETED_UNLOCKED = '11111111-1111-4111-8111-111111110104';
const TARGET_MEM_DELETED_LOCKED = '11111111-1111-4111-8111-111111110105';
const OTHER_MEM_LOCKED = '11111111-1111-4111-8111-111111110106';

const TARGET_FACT = '11111111-1111-4111-8111-111111110201';
const OTHER_FACT = '11111111-1111-4111-8111-111111110202';

const TARGET_PENDING_LINKED = '11111111-1111-4111-8111-111111110301';
const TARGET_PENDING_ORPHAN = '11111111-1111-4111-8111-111111110302';
const OTHER_PENDING_ORPHAN = '11111111-1111-4111-8111-111111110303';

describe('persona delete impact and cleanup (component, real mounts over PGLite)', () => {
  let harness: ConformanceHarness;
  let targetPersonaId: string;
  let otherPersonaId: string;

  beforeAll(async () => {
    harness = await buildConformanceHarness();
    const { ctx } = harness;
    const { prisma } = ctx;

    const personality = await createPersonality(ctx, 'persona-delete-test-char');
    const targetPersona = await createPersona(ctx, 'Target Delete Persona');
    const otherPersona = await createPersona(ctx, 'Other Survivor Persona');
    targetPersonaId = targetPersona.id;
    otherPersonaId = otherPersona.id;

    // Seed conversation_history rows: 2 live + 1 soft-deleted for target, 1 live for other.
    await prisma.conversationHistory.createMany({
      data: [
        {
          id: TARGET_LIVE_MSG_1,
          channelId: '100000000000000001',
          personalityId: personality.id,
          personaId: targetPersonaId,
          role: 'user',
          content: 'Live message 1',
          deletedAt: null,
        },
        {
          id: TARGET_LIVE_MSG_2,
          channelId: '100000000000000001',
          personalityId: personality.id,
          personaId: targetPersonaId,
          role: 'assistant',
          content: 'Live message 2',
          deletedAt: null,
        },
        {
          id: TARGET_DELETED_MSG,
          channelId: '100000000000000001',
          personalityId: personality.id,
          personaId: targetPersonaId,
          role: 'user',
          content: 'Soft-deleted message',
          deletedAt: new Date('2026-01-01T00:00:00.000Z'),
        },
        {
          id: OTHER_LIVE_MSG,
          channelId: '100000000000000001',
          personalityId: personality.id,
          personaId: otherPersonaId,
          role: 'user',
          content: 'Other persona live message',
          deletedAt: null,
        },
      ],
    });

    // Seed memories: 2 live unlocked + 1 live locked + 2 soft-deleted (1 locked) for target,
    // plus 1 live locked for other.
    await prisma.memory.createMany({
      data: [
        {
          id: TARGET_MEM_UNLOCKED_1,
          personaId: targetPersonaId,
          personalityId: personality.id,
          content: 'Target live unlocked 1',
          messageIds: [],
          senders: [],
          visibility: 'normal',
          isLocked: false,
        },
        {
          id: TARGET_MEM_UNLOCKED_2,
          personaId: targetPersonaId,
          personalityId: personality.id,
          content: 'Target live unlocked 2',
          messageIds: [],
          senders: [],
          visibility: 'normal',
          isLocked: false,
        },
        {
          id: TARGET_MEM_LOCKED,
          personaId: targetPersonaId,
          personalityId: personality.id,
          content: 'Target live pinned',
          messageIds: [],
          senders: [],
          visibility: 'normal',
          isLocked: true,
        },
        {
          id: TARGET_MEM_DELETED_UNLOCKED,
          personaId: targetPersonaId,
          personalityId: personality.id,
          content: 'Target soft-deleted unlocked',
          messageIds: [],
          senders: [],
          visibility: 'deleted',
          isLocked: false,
        },
        {
          id: TARGET_MEM_DELETED_LOCKED,
          personaId: targetPersonaId,
          personalityId: personality.id,
          content: 'Target soft-deleted locked',
          messageIds: [],
          senders: [],
          visibility: 'deleted',
          isLocked: true,
        },
        {
          id: OTHER_MEM_LOCKED,
          personaId: otherPersonaId,
          personalityId: personality.id,
          content: 'Other persona pinned memory',
          messageIds: [],
          senders: [],
          visibility: 'normal',
          isLocked: true,
        },
      ],
    });

    // Seed memory_facts for target and other.
    await prisma.memoryFact.createMany({
      data: [
        {
          id: TARGET_FACT,
          personaId: targetPersonaId,
          personalityId: personality.id,
          statement: 'Target persona likes tea.',
        },
        {
          id: OTHER_FACT,
          personaId: otherPersonaId,
          personalityId: personality.id,
          statement: 'Other persona likes coffee.',
        },
      ],
    });

    // Seed pending_memories: one linked to conversationHistory, one with
    // conversationHistoryId: null (would orphan without explicit deletePendings),
    // and one belonging to otherPersona.
    await prisma.pendingMemory.createMany({
      data: [
        {
          id: TARGET_PENDING_LINKED,
          conversationHistoryId: TARGET_LIVE_MSG_1,
          personaId: targetPersonaId,
          personalityId: personality.id,
          text: 'Linked pending memory for target',
          metadata: {},
        },
        {
          id: TARGET_PENDING_ORPHAN,
          conversationHistoryId: null,
          personaId: targetPersonaId,
          personalityId: personality.id,
          text: 'Unlinked pending memory for target',
          metadata: {},
        },
        {
          id: OTHER_PENDING_ORPHAN,
          conversationHistoryId: null,
          personaId: otherPersonaId,
          personalityId: personality.id,
          text: 'Unlinked pending memory for other',
          metadata: {},
        },
      ],
    });
  });

  afterAll(async () => {
    await harness.cleanup();
  });

  it('GET /api/user/persona/:id/delete-impact returns only live counts scoped to that persona', async () => {
    const res = await request(harness.app)
      .get(`/api/user/persona/${targetPersonaId}/delete-impact`)
      .set(authHeaders());

    expect(res.status).toBe(200);
    const parsed = PersonaDeleteImpactResponseSchema.parse(res.body);
    expect(parsed).toEqual({
      messages: 2,
      memories: 3,
      lockedMemories: 1,
    });
  });

  it('GET /api/user/persona/:id/delete-impact returns 404 when requested by a different user', async () => {
    const res = await request(harness.app)
      .get(`/api/user/persona/${targetPersonaId}/delete-impact`)
      .set({
        'X-User-Id': '90000000000000000002',
        'X-User-Username': encodeURIComponent('other-tester'),
        'X-User-DisplayName': encodeURIComponent('Other Tester'),
      });

    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: 'NOT_FOUND' });
  });

  it('DELETE /api/user/persona/:id deletes cascaded rows and orphaned pending_memories without touching other personas', async () => {
    const res = await request(harness.app)
      .delete(`/api/user/persona/${targetPersonaId}`)
      .set(authHeaders());

    expect(res.status).toBe(200);
    expect(DeletePersonaResponseSchema.parse(res.body)).toEqual({
      message: 'Persona deleted',
    });

    const { prisma } = harness.ctx;

    // Target persona and all its cascaded + pending rows are gone.
    expect(await prisma.persona.findUnique({ where: { id: targetPersonaId } })).toBeNull();
    expect(await prisma.conversationHistory.count({ where: { personaId: targetPersonaId } })).toBe(
      0
    );
    expect(await prisma.memory.count({ where: { personaId: targetPersonaId } })).toBe(0);
    expect(await prisma.memoryFact.count({ where: { personaId: targetPersonaId } })).toBe(0);
    expect(await prisma.pendingMemory.count({ where: { personaId: targetPersonaId } })).toBe(0);

    // Other persona and all of its rows (including pending_memories) remain intact.
    expect(await prisma.persona.findUnique({ where: { id: otherPersonaId } })).not.toBeNull();
    expect(await prisma.conversationHistory.count({ where: { personaId: otherPersonaId } })).toBe(
      1
    );
    expect(await prisma.memory.count({ where: { personaId: otherPersonaId } })).toBe(1);
    expect(await prisma.memoryFact.count({ where: { personaId: otherPersonaId } })).toBe(1);
    expect(
      await prisma.pendingMemory.findUnique({ where: { id: OTHER_PENDING_ORPHAN } })
    ).not.toBeNull();
  });
});
