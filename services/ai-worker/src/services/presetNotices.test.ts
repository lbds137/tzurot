/**
 * Unit tests for reply-time preset-change notice loading.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';

const { mockWarn } = vi.hoisted(() => ({
  mockWarn: vi.fn(),
}));

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: mockWarn,
      error: vi.fn(),
    }),
  };
});

import { loadPresetNotices } from './presetNotices.js';

interface NoticeRow {
  id: string;
  llmConfigId: string;
  presetName: string;
  changeKind: string;
  createdAt: Date;
  llmConfig: { isGlobal: boolean };
}

function createMockPrisma() {
  const presetChangeNoticeFindMany = vi.fn().mockResolvedValue([]);
  const presetChangeNoticeDeleteMany = vi.fn().mockResolvedValue({ count: 0 });
  const userFindUnique = vi
    .fn()
    .mockResolvedValue({ defaultLlmConfigId: null, defaultVisionConfigId: null });
  const userPersonalityConfigFindMany = vi.fn().mockResolvedValue([]);
  const personalityDefaultConfigFindMany = vi.fn().mockResolvedValue([]);
  const personalityVisionDefaultConfigFindMany = vi.fn().mockResolvedValue([]);

  const prisma = {
    presetChangeNotice: {
      findMany: presetChangeNoticeFindMany,
      deleteMany: presetChangeNoticeDeleteMany,
    },
    user: { findUnique: userFindUnique },
    userPersonalityConfig: { findMany: userPersonalityConfigFindMany },
    personalityDefaultConfig: { findMany: personalityDefaultConfigFindMany },
    personalityVisionDefaultConfig: { findMany: personalityVisionDefaultConfigFindMany },
  };

  return {
    prisma: prisma as unknown as PrismaClient,
    mocks: {
      presetChangeNoticeFindMany,
      presetChangeNoticeDeleteMany,
      userFindUnique,
      userPersonalityConfigFindMany,
      personalityDefaultConfigFindMany,
      personalityVisionDefaultConfigFindMany,
    },
  };
}

function makeRow(overrides: Partial<NoticeRow> & { id: string; llmConfigId: string }): NoticeRow {
  return {
    presetName: 'Shared Preset',
    changeKind: 'updated',
    createdAt: new Date('2026-12-25T12:00:00Z'),
    llmConfig: { isGlobal: true },
    ...overrides,
  };
}

describe('loadPresetNotices', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns {} without querying when userInternalId is undefined', async () => {
    const { prisma, mocks } = createMockPrisma();

    await expect(loadPresetNotices(prisma, undefined)).resolves.toEqual({});
    expect(mocks.presetChangeNoticeFindMany).not.toHaveBeenCalled();
  });

  it('returns {} without pick-surface queries when no pending rows exist', async () => {
    const { prisma, mocks } = createMockPrisma();

    await expect(loadPresetNotices(prisma, 'user-1')).resolves.toEqual({});
    expect(mocks.presetChangeNoticeFindMany).toHaveBeenCalledWith({
      where: { userId: 'user-1' },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 50,
      include: { llmConfig: { select: { isGlobal: true } } },
    });
    expect(mocks.userFindUnique).not.toHaveBeenCalled();
  });

  it('deletes un-picked, re-shared unshared, and unknown-kind rows without showing them', async () => {
    const { prisma, mocks } = createMockPrisma();
    mocks.presetChangeNoticeFindMany.mockResolvedValue([
      makeRow({ id: 'n-unpicked', llmConfigId: 'cfg-unpicked', presetName: 'Dropped' }),
      makeRow({
        id: 'n-reshared',
        llmConfigId: 'cfg-picked',
        presetName: 'Reshared',
        changeKind: 'unshared',
        llmConfig: { isGlobal: true },
      }),
      makeRow({
        id: 'n-unknown',
        llmConfigId: 'cfg-picked',
        presetName: 'Unknown',
        changeKind: 'bogus',
      }),
      makeRow({
        id: 'n-live',
        llmConfigId: 'cfg-picked',
        presetName: 'Still Used',
        changeKind: 'updated',
        llmConfig: { isGlobal: true },
      }),
    ]);
    mocks.userFindUnique.mockResolvedValue({
      defaultLlmConfigId: 'cfg-picked',
      defaultVisionConfigId: null,
    });

    const result = await loadPresetNotices(prisma, 'user-1');

    expect(mocks.presetChangeNoticeDeleteMany).toHaveBeenCalledWith({
      where: { id: { in: ['n-unpicked', 'n-reshared', 'n-unknown'] } },
    });
    expect(result).toEqual({
      presetNotices: [{ presetName: 'Still Used', changeKind: 'updated' }],
      presetNoticeIds: ['n-live'],
    });
  });

  it('returns {} after deleting when every pending row is stale', async () => {
    const { prisma, mocks } = createMockPrisma();
    mocks.presetChangeNoticeFindMany.mockResolvedValue([
      makeRow({ id: 'n-stale', llmConfigId: 'cfg-gone' }),
    ]);

    await expect(loadPresetNotices(prisma, 'user-1')).resolves.toEqual({});
    expect(mocks.presetChangeNoticeDeleteMany).toHaveBeenCalledWith({
      where: { id: { in: ['n-stale'] } },
    });
  });

  it('recognizes picks across all six surfaces', async () => {
    const { prisma, mocks } = createMockPrisma();
    mocks.presetChangeNoticeFindMany.mockResolvedValue([
      makeRow({ id: 'n-1', llmConfigId: 'cfg-user-vision', presetName: 'Vision' }),
      makeRow({ id: 'n-2', llmConfigId: 'cfg-up-vision', presetName: 'CharVision' }),
      makeRow({
        id: 'n-3',
        llmConfigId: 'cfg-pers-vision',
        presetName: 'OwnerVision',
        changeKind: 'unshared',
        llmConfig: { isGlobal: false },
      }),
    ]);
    mocks.userFindUnique.mockResolvedValue({
      defaultLlmConfigId: null,
      defaultVisionConfigId: 'cfg-user-vision',
    });
    mocks.userPersonalityConfigFindMany.mockResolvedValue([
      { llmConfigId: null, visionConfigId: 'cfg-up-vision' },
    ]);
    mocks.personalityVisionDefaultConfigFindMany.mockResolvedValue([
      { llmConfigId: 'cfg-pers-vision' },
    ]);

    const result = await loadPresetNotices(prisma, 'user-1');

    expect(mocks.presetChangeNoticeDeleteMany).not.toHaveBeenCalled();
    expect(result).toEqual({
      presetNotices: [
        { presetName: 'Vision', changeKind: 'updated' },
        { presetName: 'CharVision', changeKind: 'updated' },
        { presetName: 'OwnerVision', changeKind: 'unshared' },
      ],
      presetNoticeIds: ['n-1', 'n-2', 'n-3'],
    });
  });

  it('groups by (llmConfigId, changeKind) in row order, names by newest row, and caps at 3 groups', async () => {
    const { prisma, mocks } = createMockPrisma();
    mocks.presetChangeNoticeFindMany.mockResolvedValue([
      makeRow({
        id: 'g1-old',
        llmConfigId: 'cfg-1',
        presetName: 'Alpha Old',
        changeKind: 'updated',
      }),
      makeRow({ id: 'g2-only', llmConfigId: 'cfg-2', presetName: 'Beta', changeKind: 'updated' }),
      makeRow({
        id: 'g1-new',
        llmConfigId: 'cfg-1',
        presetName: 'Alpha New',
        changeKind: 'updated',
      }),
      makeRow({
        id: 'g3-only',
        llmConfigId: 'cfg-3',
        presetName: 'Gamma',
        changeKind: 'unshared',
        llmConfig: { isGlobal: false },
      }),
      makeRow({
        id: 'g4-deferred',
        llmConfigId: 'cfg-4',
        presetName: 'Delta',
        changeKind: 'updated',
      }),
    ]);
    mocks.personalityDefaultConfigFindMany.mockResolvedValue([
      { llmConfigId: 'cfg-1' },
      { llmConfigId: 'cfg-2' },
      { llmConfigId: 'cfg-3' },
      { llmConfigId: 'cfg-4' },
    ]);

    const result = await loadPresetNotices(prisma, 'user-1');

    expect(result).toEqual({
      presetNotices: [
        { presetName: 'Alpha New', changeKind: 'updated' },
        { presetName: 'Beta', changeKind: 'updated' },
        { presetName: 'Gamma', changeKind: 'unshared' },
      ],
      // Only ids of the 3 shown groups; g4-deferred stays pending for the next reply.
      presetNoticeIds: ['g1-old', 'g1-new', 'g2-only', 'g3-only'],
    });
  });

  it('fails open on database errors, logging err and userInternalId', async () => {
    const { prisma, mocks } = createMockPrisma();
    const dbErr = new Error('connection lost');
    mocks.presetChangeNoticeFindMany.mockRejectedValue(dbErr);

    await expect(loadPresetNotices(prisma, 'user-err')).resolves.toEqual({});
    expect(mockWarn).toHaveBeenCalledWith(
      { err: dbErr, userInternalId: 'user-err' },
      expect.any(String)
    );
  });
});
