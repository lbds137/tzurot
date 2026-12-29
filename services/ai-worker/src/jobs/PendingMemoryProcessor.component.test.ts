/**
 * Component test: the deleted-turn guard on the retry path (PGlite).
 *
 * A pending row whose trigger history row was soft-deleted is not stored by the
 * retry. The history rows and pending rows are real; the vector store is mocked.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { PendingMemoryProcessor } from './PendingMemoryProcessor.js';
import type { PgvectorMemoryAdapter } from '../services/PgvectorMemoryAdapter.js';
import { PrismaClient } from '@tzurot/common-types/services/prisma';

// Mock common-types: silence the logger. The PGlite-backed PrismaClient is
// injected into the processor via its constructor.
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    }),
  };
});

describe('PendingMemoryProcessor (PGlite, deleted-turn guard)', () => {
  let pglite: PGlite;
  let prisma: PrismaClient;

  // Test fixture IDs
  const testUserId = '00000000-0000-0000-0000-000000000011';
  const testPersonalityId = '00000000-0000-0000-0000-000000000012';
  const testPersonaId = '00000000-0000-0000-0000-000000000013';
  const testChannelId = '123456789012345679';
  const triggerMessageId = '810000000000000043';
  const pendingId = '00000000-0000-0000-0000-000000000021';
  const historyRowId = '00000000-0000-0000-0000-000000000022';

  beforeAll(async () => {
    pglite = createTestPGlite();
    const schemaSql = loadPGliteSchema();
    await pglite.exec(schemaSql);
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;
  }, 30000);

  beforeEach(async () => {
    // Clear tables. History rows reference the persona, so they go first; the
    // user delete cascades the persona in the same statement.
    await prisma.pendingMemory.deleteMany();
    await prisma.conversationHistory.deleteMany();
    await prisma.personality.deleteMany();
    await prisma.user.deleteMany();

    await seedUserWithPersona(prisma, {
      userId: testUserId,
      personaId: testPersonaId,
      discordId: '111111111111111112',
      username: 'testuser',
      personaName: 'TestPersona',
      personaContent: 'Test persona content',
    });

    await prisma.personality.create({
      data: {
        id: testPersonalityId,
        name: 'TestPersonality',
        slug: 'test-personality',
        ownerId: testUserId,
        characterInfo: 'A test personality',
        personalityTraits: 'Helpful',
      },
    });
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  }, 30000);

  /** A pending row for the turn, retry-eligible, with the trigger id in its metadata. */
  async function seedPendingTurn(): Promise<void> {
    await prisma.pendingMemory.create({
      data: {
        id: pendingId,
        personaId: testPersonaId,
        personalityId: testPersonalityId,
        text: '{user}: Hello\n{assistant}: Hi there!',
        metadata: {
          personaId: testPersonaId,
          personalityId: testPersonalityId,
          canonScope: 'personal',
          createdAt: Date.now(),
          channelId: testChannelId,
          messageIds: [triggerMessageId],
        },
        attempts: 0,
      },
    });
  }

  /** The trigger's history row, soft-deleted or live. */
  async function seedTriggerHistoryRow(deleted: boolean): Promise<void> {
    await prisma.conversationHistory.create({
      data: {
        id: historyRowId,
        channelId: testChannelId,
        personalityId: testPersonalityId,
        personaId: testPersonaId,
        role: 'user',
        content: 'the trigger message',
        discordMessageId: [triggerMessageId],
        deletedAt: deleted ? new Date('2026-01-02T00:00:00Z') : null,
      },
    });
  }

  function mockAdapter(): PgvectorMemoryAdapter & { addMemory: ReturnType<typeof vi.fn> } {
    return {
      addMemory: vi.fn().mockResolvedValue(['mem-1']),
    } as unknown as PgvectorMemoryAdapter & { addMemory: ReturnType<typeof vi.fn> };
  }

  it('does not store a turn whose trigger was soft-deleted: pending row gone, counted as skipped', async () => {
    await seedPendingTurn();
    await seedTriggerHistoryRow(true);
    const adapter = mockAdapter();
    const processor = new PendingMemoryProcessor(prisma, adapter);

    const stats = await processor.processPendingMemories();

    expect(adapter.addMemory).not.toHaveBeenCalled();
    expect(await prisma.pendingMemory.count()).toBe(0);
    expect(stats).toEqual({ processed: 1, succeeded: 0, failed: 0, skipped: 1 });
  });

  it('stores a live turn: the insert is called once and the pending row is removed', async () => {
    await seedPendingTurn();
    await seedTriggerHistoryRow(false);
    const adapter = mockAdapter();
    const processor = new PendingMemoryProcessor(prisma, adapter);

    const stats = await processor.processPendingMemories();

    expect(adapter.addMemory).toHaveBeenCalledTimes(1);
    expect(adapter.addMemory).toHaveBeenCalledWith(expect.anything(), {
      pendingMemoryId: pendingId,
    });
    expect(await prisma.pendingMemory.count()).toBe(0);
    expect(stats).toEqual({ processed: 1, succeeded: 1, failed: 0, skipped: 0 });
  });

  it('drops a pending row when its user and persona have been deleted', async () => {
    await seedPendingTurn();
    await prisma.user.delete({ where: { id: testUserId } });
    const adapter = mockAdapter();
    const processor = new PendingMemoryProcessor(prisma, adapter);

    const stats = await processor.processPendingMemories();

    expect(adapter.addMemory).not.toHaveBeenCalled();
    expect(stats).toEqual({ processed: 1, succeeded: 0, failed: 0, skipped: 1 });
    expect(await prisma.pendingMemory.count()).toBe(0);
  });
});
