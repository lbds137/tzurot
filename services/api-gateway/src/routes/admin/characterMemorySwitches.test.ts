/**
 * Tests for PATCH /admin/settings/character-memory-switches: the per-character
 * delta merge, the refusals that write nothing, the lost-race retry and the
 * invalidation that follows a committed write.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { ADMIN_SETTINGS_SINGLETON_ID } from '@tzurot/common-types/schemas/api/adminSettings';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import type { SystemSettingsCacheInvalidationService } from '@tzurot/cache-invalidation';
import { handleUpdateCharacterMemorySwitches } from './characterMemorySwitches.js';
import type { RouteDeps } from '../routeDeps.js';

const MOCK_USER_UUID = '550e8400-e29b-41d4-a716-446655440000';
const CHARACTER_ID = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const OTHER_ID = 'b1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const ROW_UPDATED_AT = new Date('2026-07-12T10:00:00.000Z');

function createMockPrisma(): {
  adminSettings: { upsert: ReturnType<typeof vi.fn>; updateMany: ReturnType<typeof vi.fn> };
  personality: { findUnique: ReturnType<typeof vi.fn>; findMany: ReturnType<typeof vi.fn> };
  user: { findFirst: ReturnType<typeof vi.fn> };
} {
  return {
    adminSettings: { upsert: vi.fn(), updateMany: vi.fn() },
    personality: { findUnique: vi.fn(), findMany: vi.fn() },
    user: { findFirst: vi.fn() },
  };
}

function settingsRow(bag: Record<string, unknown>, updatedAt = ROW_UPDATED_AT) {
  return { id: ADMIN_SETTINGS_SINGLETON_ID, systemSettings: bag, updatedAt };
}

describe('PATCH character memory switches', () => {
  let mockPrisma: ReturnType<typeof createMockPrisma>;
  let mockInvalidation: { invalidateKeys: ReturnType<typeof vi.fn> };
  let app: express.Express;

  function send(body: Record<string, unknown>): request.Test {
    return request(app).patch('/switches').send(body);
  }

  /** The bag handed to the nth conditional write. */
  function writtenBag(call = 0): Record<string, unknown> {
    return mockPrisma.adminSettings.updateMany.mock.calls[call][0].data.systemSettings;
  }

  function storeBag(bag: Record<string, unknown>): void {
    mockPrisma.adminSettings.upsert.mockResolvedValue(settingsRow(bag));
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma = createMockPrisma();
    mockPrisma.user.findFirst.mockResolvedValue({ id: MOCK_USER_UUID });
    mockPrisma.personality.findUnique.mockResolvedValue({ id: CHARACTER_ID });
    mockPrisma.adminSettings.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.personality.findMany.mockResolvedValue([{ id: CHARACTER_ID }, { id: OTHER_ID }]);
    storeBag({});
    mockInvalidation = { invalidateKeys: vi.fn().mockResolvedValue(undefined) };

    const deps = {
      prisma: mockPrisma as unknown as PrismaClient,
      systemSettingsInvalidation:
        mockInvalidation as unknown as SystemSettingsCacheInvalidationService,
    } as unknown as RouteDeps;
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as express.Request & { userId: string }).userId = 'owner-discord-id';
      next();
    });
    app.patch('/switches', handleUpdateCharacterMemorySwitches(deps));
  });

  it.each([
    [{ condensed: 'on' }, { condensed: 'on' }],
    [{ condensed: 'off' }, { condensed: 'off' }],
    [{ recap: 'on' }, { recap: 'on' }],
    [{ recap: 'off' }, { recap: 'off' }],
  ])('sets %o on a character with no entry', async (change, entry) => {
    const res = await send({ personalityId: CHARACTER_ID, ...change });

    expect(res.status).toBe(200);
    expect(writtenBag().characterMemorySwitches).toEqual({ [CHARACTER_ID]: entry });
  });

  it.each([
    [{ condensed: 'off' }, { condensed: 'off', recap: 'on' }],
    [{ condensed: 'automatic' }, { recap: 'on' }],
    [{ recap: 'off' }, { condensed: 'on', recap: 'off' }],
    [{ recap: 'default' }, { condensed: 'on' }],
  ])('applies %o and leaves the sibling switch alone', async (change, entry) => {
    storeBag({ characterMemorySwitches: { [CHARACTER_ID]: { condensed: 'on', recap: 'on' } } });

    await send({ personalityId: CHARACTER_ID, ...change });

    expect(writtenBag().characterMemorySwitches).toEqual({ [CHARACTER_ID]: entry });
  });

  it('preserves every other bag key and every other character', async () => {
    storeBag({
      futureKey: 'preserved',
      archivePromotionEnabled: false,
      characterMemorySwitches: { [OTHER_ID]: { condensed: 'off' } },
    });

    await send({ personalityId: CHARACTER_ID, recap: 'on' });

    expect(writtenBag()).toEqual({
      futureKey: 'preserved',
      archivePromotionEnabled: false,
      characterMemorySwitches: {
        [OTHER_ID]: { condensed: 'off' },
        [CHARACTER_ID]: { recap: 'on' },
      },
    });
  });

  it('removes the entry when the last choice is cleared, storing an empty map', async () => {
    storeBag({ characterMemorySwitches: { [CHARACTER_ID]: { condensed: 'on' } } });

    await send({ personalityId: CHARACTER_ID, condensed: 'automatic' });

    expect(writtenBag().characterMemorySwitches).toEqual({});
  });

  it('guards the write on the row it read and records who wrote it', async () => {
    await send({ personalityId: CHARACTER_ID, recap: 'on' });

    expect(mockPrisma.adminSettings.updateMany).toHaveBeenCalledWith({
      where: { id: ADMIN_SETTINGS_SINGLETON_ID, updatedAt: ROW_UPDATED_AT },
      data: {
        systemSettings: { characterMemorySwitches: { [CHARACTER_ID]: { recap: 'on' } } },
        updatedBy: MOCK_USER_UUID,
      },
    });
  });

  it('stores an uppercase personality id in lowercase', async () => {
    await send({ personalityId: CHARACTER_ID.toUpperCase(), recap: 'on' });

    expect(mockPrisma.personality.findUnique).toHaveBeenCalledWith({
      where: { id: CHARACTER_ID },
      select: { id: true },
    });
    expect(writtenBag().characterMemorySwitches).toEqual({ [CHARACTER_ID]: { recap: 'on' } });
  });

  it.each([
    ['an empty body', {}],
    ['a body with no switch', { personalityId: CHARACTER_ID }],
    ['an unknown field', { personalityId: CHARACTER_ID, recap: 'on', extra: 1 }],
  ])('rejects %s with 400', async (_label, body) => {
    const res = await send(body);

    expect(res.status).toBe(400);
    expect(mockPrisma.adminSettings.updateMany).not.toHaveBeenCalled();
  });

  it('answers 404 for an unknown personality and writes nothing', async () => {
    mockPrisma.personality.findUnique.mockResolvedValue(null);

    const res = await send({ personalityId: CHARACTER_ID, recap: 'on' });

    expect(res.status).toBe(404);
    expect(mockPrisma.adminSettings.updateMany).not.toHaveBeenCalled();
    expect(mockInvalidation.invalidateKeys).not.toHaveBeenCalled();
  });

  it('MEM-ARCH-040: refuses a malformed stored map without writing', async () => {
    storeBag({ characterMemorySwitches: { [OTHER_ID]: { condensed: 'sometimes' } } });

    const res = await send({ personalityId: CHARACTER_ID, recap: 'on' });

    expect(res.status).toBe(409);
    expect(res.body.message).toContain('characterMemorySwitches');
    expect(mockPrisma.adminSettings.updateMany).not.toHaveBeenCalled();
    expect(mockInvalidation.invalidateKeys).not.toHaveBeenCalled();
  });

  it('MEM-ARCH-040: drops the entries of characters that no longer exist and keeps the rest', async () => {
    const DEAD_ID = 'c1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
    storeBag({
      characterMemorySwitches: {
        [OTHER_ID]: { condensed: 'off' },
        [DEAD_ID]: { recap: 'off' },
      },
    });

    await send({ personalityId: CHARACTER_ID, recap: 'on' });

    expect(mockPrisma.personality.findMany).toHaveBeenCalledWith({
      where: { id: { in: [OTHER_ID, DEAD_ID] } },
      select: { id: true },
      take: 2,
    });
    expect(writtenBag().characterMemorySwitches).toEqual({
      [OTHER_ID]: { condensed: 'off' },
      [CHARACTER_ID]: { recap: 'on' },
    });
  });

  it('refuses a stored map whose keys differ only by case', async () => {
    storeBag({
      characterMemorySwitches: {
        [OTHER_ID]: { condensed: 'off' },
        [OTHER_ID.toUpperCase()]: { condensed: 'on' },
      },
    });

    const res = await send({ personalityId: CHARACTER_ID, recap: 'on' });

    expect(res.status).toBe(409);
    expect(mockPrisma.adminSettings.updateMany).not.toHaveBeenCalled();
  });

  it('answers 200 after a write beside a malformed other key, keeping it stored', async () => {
    storeBag({ recentDaysDigestEnabled: 'yes' });

    const res = await send({ personalityId: CHARACTER_ID, recap: 'on' });

    expect(res.status).toBe(200);
    expect(writtenBag().recentDaysDigestEnabled).toBe('yes');
    expect(res.body.systemSettings).not.toHaveProperty('recentDaysDigestEnabled');
  });

  it('re-applies the change to the fresh bag after a lost race', async () => {
    mockPrisma.adminSettings.upsert
      .mockResolvedValueOnce(settingsRow({}))
      .mockResolvedValue(settingsRow({ futureKey: 'arrived' }, new Date('2026-07-12T11:00:00Z')));
    mockPrisma.adminSettings.updateMany.mockResolvedValueOnce({ count: 0 });

    const res = await send({ personalityId: CHARACTER_ID, recap: 'on' });

    expect(res.status).toBe(200);
    expect(writtenBag(1)).toEqual({
      futureKey: 'arrived',
      characterMemorySwitches: { [CHARACTER_ID]: { recap: 'on' } },
    });
  });

  it('gives up with 409 after three lost races', async () => {
    mockPrisma.adminSettings.updateMany.mockResolvedValue({ count: 0 });

    const res = await send({ personalityId: CHARACTER_ID, recap: 'on' });

    expect(res.status).toBe(409);
    expect(mockPrisma.adminSettings.updateMany).toHaveBeenCalledTimes(3);
    expect(mockInvalidation.invalidateKeys).not.toHaveBeenCalled();
  });

  it('invalidates exactly the switch map after a committed write', async () => {
    await send({ personalityId: CHARACTER_ID, recap: 'on' });

    expect(mockInvalidation.invalidateKeys).toHaveBeenCalledWith(['characterMemorySwitches']);
  });

  it('still answers 200 when the invalidation fails', async () => {
    mockInvalidation.invalidateKeys.mockRejectedValue(new Error('redis down'));

    const res = await send({ personalityId: CHARACTER_ID, recap: 'on' });

    expect(res.status).toBe(200);
  });
});
