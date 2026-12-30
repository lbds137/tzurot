import { describe, it, expect, vi } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import {
  EXPORT_PAGE_SIZE,
  FEEDBACK_EXPORT_OMIT,
  buildPersonalityDirectory,
  fetchAncillarySections,
  sweepGuildInfos,
  type ExportCharacter,
} from './AccountExportQueries.js';

function emptyModel(): { findMany: ReturnType<typeof vi.fn> } {
  return { findMany: vi.fn().mockResolvedValue([]) };
}

function makeAncillaryPrisma(): Record<string, { findMany?: ReturnType<typeof vi.fn> }> {
  return {
    userPersonalityConfig: emptyModel(),
    userPersonaHistoryConfig: emptyModel(),
    llmConfig: emptyModel(),
    ttsConfig: emptyModel(),
    personalityAlias: emptyModel(),
    userApiKey: emptyModel(),
    userCredential: emptyModel(),
    usageLog: { groupBy: vi.fn().mockResolvedValue([]) } as never,
    userFeedback: emptyModel(),
    importJob: emptyModel(),
    exportJob: emptyModel(),
    releaseDeliveryLog: emptyModel(),
    userGuildInfo: emptyModel(),
  };
}

describe('sweepGuildInfos', () => {
  it('cursor-paginates past EXPORT_PAGE_SIZE using guildId ascending', async () => {
    const pageOne = Array.from({ length: EXPORT_PAGE_SIZE }, (_, i) => ({
      userId: 'user-1',
      guildId: `guild-${String(i).padStart(4, '0')}`,
      roles: [],
      displayColor: null,
      joinedAt: null,
      observedAt: new Date('2026-01-01T00:00:00.000Z'),
    }));
    const pageTwo = [
      {
        userId: 'user-1',
        guildId: 'guild-1000',
        roles: ['Member'],
        displayColor: '#112233',
        joinedAt: null,
        observedAt: new Date('2026-01-02T00:00:00.000Z'),
      },
    ];
    const findMany = vi.fn().mockResolvedValueOnce(pageOne).mockResolvedValueOnce(pageTwo);
    const prisma = { userGuildInfo: { findMany } } as unknown as PrismaClient;

    const rows = await sweepGuildInfos(prisma, 'user-1');

    expect(rows).toHaveLength(EXPORT_PAGE_SIZE + 1);
    expect(findMany).toHaveBeenCalledTimes(2);
    expect(findMany).toHaveBeenNthCalledWith(1, {
      where: { userId: 'user-1' },
      orderBy: { guildId: 'asc' },
      take: EXPORT_PAGE_SIZE,
    });
    expect(findMany).toHaveBeenNthCalledWith(2, {
      where: { userId: 'user-1', guildId: { gt: 'guild-0999' } },
      orderBy: { guildId: 'asc' },
      take: EXPORT_PAGE_SIZE,
    });
  });

  it('returns an empty array in a single query when the user has no guild info rows', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const prisma = { userGuildInfo: { findMany } } as unknown as PrismaClient;

    const rows = await sweepGuildInfos(prisma, 'user-1');

    expect(rows).toEqual([]);
    expect(findMany).toHaveBeenCalledTimes(1);
  });
});

describe('fetchAncillarySections', () => {
  it('queries personalityAlias scoped to userId and defensively filters out any null userId row', async () => {
    const prisma = makeAncillaryPrisma();
    const now = new Date('2026-01-01T00:00:00.000Z');
    prisma.personalityAlias.findMany?.mockResolvedValue([
      {
        id: 'alias-personal',
        alias: 'az',
        personalityId: 'char-1',
        userId: 'user-1',
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'alias-global-unexpected',
        alias: 'global-az',
        personalityId: 'char-2',
        userId: null,
        createdAt: now,
        updatedAt: now,
      },
    ]);

    const result = await fetchAncillarySections(prisma as unknown as PrismaClient, 'user-1');

    expect(prisma.personalityAlias.findMany).toHaveBeenCalledWith({
      where: { userId: 'user-1' },
      take: EXPORT_PAGE_SIZE,
      orderBy: { id: 'asc' },
    });
    expect(result.personalAliases).toEqual([
      {
        id: 'alias-personal',
        alias: 'az',
        personalityId: 'char-1',
        userId: 'user-1',
        createdAt: now,
        updatedAt: now,
      },
    ]);
  });

  it('fetches guildInfos via sweepGuildInfos', async () => {
    const prisma = makeAncillaryPrisma();
    const observedAt = new Date('2026-01-01T00:00:00.000Z');
    prisma.userGuildInfo.findMany?.mockResolvedValue([
      {
        userId: 'user-1',
        guildId: 'guild-1',
        roles: ['Mod'],
        displayColor: '#336699',
        joinedAt: null,
        observedAt,
      },
    ]);

    const result = await fetchAncillarySections(prisma as unknown as PrismaClient, 'user-1');

    expect(prisma.userGuildInfo.findMany).toHaveBeenCalledWith({
      where: { userId: 'user-1' },
      orderBy: { guildId: 'asc' },
      take: EXPORT_PAGE_SIZE,
    });
    expect(result.guildInfos).toEqual([
      {
        userId: 'user-1',
        guildId: 'guild-1',
        roles: ['Mod'],
        displayColor: '#336699',
        joinedAt: null,
        observedAt,
      },
    ]);
  });

  it('omits ownerChannelMessageId when querying userFeedback', async () => {
    const prisma = makeAncillaryPrisma();

    await fetchAncillarySections(prisma as unknown as PrismaClient, 'user-1');

    expect(prisma.userFeedback.findMany).toHaveBeenCalledWith({
      where: { userId: 'user-1' },
      omit: FEEDBACK_EXPORT_OMIT,
      take: EXPORT_PAGE_SIZE,
      orderBy: { id: 'asc' },
    });
  });
});

describe('buildPersonalityDirectory', () => {
  it('resolves missing personality ids and falls back to unknown-<id8> for unresolved ids', async () => {
    const findMany = vi.fn().mockResolvedValue([{ id: 'char-found', name: 'Nyx', slug: 'nyx' }]);
    const prisma = { personality: { findMany } } as unknown as PrismaClient;
    const owned = [{ id: 'char-owned', name: 'Azura', slug: 'azura' }] as ExportCharacter[];

    const directory = await buildPersonalityDirectory(prisma, owned, [
      'char-owned',
      'char-found',
      'deadbeef-1111-2222-3333-444444444444',
    ]);

    expect(findMany).toHaveBeenCalledWith({
      where: { id: { in: ['char-found', 'deadbeef-1111-2222-3333-444444444444'] } },
      select: { id: true, name: true, slug: true },
      take: EXPORT_PAGE_SIZE,
      orderBy: { id: 'asc' },
    });
    expect(directory).toEqual([
      { id: 'char-owned', name: 'Azura', slug: 'azura' },
      { id: 'char-found', name: 'Nyx', slug: 'nyx' },
      {
        id: 'deadbeef-1111-2222-3333-444444444444',
        name: 'Unknown character',
        slug: 'unknown-deadbeef',
      },
    ]);
  });

  it('skips querying the database when every referenced id is already owned', async () => {
    const findMany = vi.fn();
    const prisma = { personality: { findMany } } as unknown as PrismaClient;
    const owned = [{ id: 'char-owned', name: 'Azura', slug: 'azura' }] as ExportCharacter[];

    const directory = await buildPersonalityDirectory(prisma, owned, ['char-owned']);

    expect(findMany).not.toHaveBeenCalled();
    expect(directory).toEqual([{ id: 'char-owned', name: 'Azura', slug: 'azura' }]);
  });
});
