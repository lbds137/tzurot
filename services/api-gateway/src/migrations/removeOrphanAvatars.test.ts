/**
 * Orphan avatar sweep tests
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockUnlink, mockGlob, mockFindMany, mockDispose, mockCreatePrisma, mockInfo, mockWarn } =
  vi.hoisted(() => ({
    mockUnlink: vi.fn(),
    mockGlob: vi.fn(),
    mockFindMany: vi.fn(),
    mockDispose: vi.fn(),
    mockCreatePrisma: vi.fn(),
    mockInfo: vi.fn(),
    mockWarn: vi.fn(),
  }));

vi.mock('fs/promises', () => ({
  unlink: mockUnlink,
  glob: mockGlob,
  mkdir: vi.fn(),
}));

vi.mock('@tzurot/common-types/services/poolConfig', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/services/poolConfig')>(
    '@tzurot/common-types/services/poolConfig'
  );
  return {
    ...actual,
    DB_POOL_DEFAULTS: { TRANSIENT_MAX: 5 },
  };
});

vi.mock('@tzurot/common-types/services/prisma', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/services/prisma')>(
    '@tzurot/common-types/services/prisma'
  );
  return {
    ...actual,
    createPrismaClient: mockCreatePrisma,
  };
});

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      info: mockInfo,
      warn: mockWarn,
      error: vi.fn(),
      debug: vi.fn(),
    }),
  };
});

import { removeOrphanAvatars } from './removeOrphanAvatars.js';

const STAMP = 1705827727111;

function listFiles(...files: string[]): void {
  mockGlob.mockImplementation(() =>
    (async function* () {
      yield* files;
    })()
  );
}

function existingSlugs(...slugs: string[]): void {
  mockFindMany.mockResolvedValue(slugs.map(slug => ({ slug })));
}

function removedFiles(): unknown[] {
  return mockUnlink.mock.calls.map(call => call[0] as unknown);
}

function fsError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

describe('removeOrphanAvatars', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockUnlink.mockResolvedValue(undefined);
    mockDispose.mockResolvedValue(undefined);
    mockCreatePrisma.mockReturnValue({
      prisma: { personality: { findMany: mockFindMany } },
      dispose: mockDispose,
    });
  });

  it('removes versioned and legacy orphan files', async () => {
    listFiles(`/data/avatars/g/gone-${STAMP}.png`, '/data/avatars/g/gone.png');
    existingSlugs('cold');

    await removeOrphanAvatars();

    expect(removedFiles()).toEqual([
      `/data/avatars/g/gone-${STAMP}.png`,
      '/data/avatars/g/gone.png',
    ]);
    expect(mockInfo).toHaveBeenCalledWith(
      { files: 2, orphans: 2, removed: 2 },
      'Orphan avatar sweep complete'
    );
  });

  it('keeps the files of an existing character', async () => {
    listFiles(`/data/avatars/c/cold-${STAMP}.png`, '/data/avatars/c/cold.png');
    existingSlugs('cold');

    await removeOrphanAvatars();

    expect(mockUnlink).not.toHaveBeenCalled();
    expect(mockDispose).toHaveBeenCalled();
  });

  it('reads every character slug, with or without avatar data', async () => {
    listFiles(`/data/avatars/c/cold-${STAMP}.png`);
    existingSlugs('cold');

    await removeOrphanAvatars();

    expect(mockCreatePrisma).toHaveBeenCalledWith({ max: 5 });
    expect(mockFindMany).toHaveBeenCalledWith({ select: { slug: true }, take: 100_000 });
    expect(mockGlob).toHaveBeenCalledWith('/data/avatars/*/*.png');
  });

  it('removes only the deleted slug when a longer slug shares its prefix', async () => {
    listFiles(
      `/data/avatars/c/cold-${STAMP}.png`,
      '/data/avatars/c/cold.png',
      `/data/avatars/c/cold-bot-${STAMP}.png`,
      '/data/avatars/c/cold-bot.png'
    );
    existingSlugs('cold-bot');

    await removeOrphanAvatars();

    expect(removedFiles()).toEqual([
      `/data/avatars/c/cold-${STAMP}.png`,
      '/data/avatars/c/cold.png',
    ]);
  });

  it('removes only the deleted slug when a shorter slug is its prefix', async () => {
    listFiles(
      `/data/avatars/c/cold-${STAMP}.png`,
      '/data/avatars/c/cold.png',
      `/data/avatars/c/cold-bot-${STAMP}.png`,
      '/data/avatars/c/cold-bot.png'
    );
    existingSlugs('cold');

    await removeOrphanAvatars();

    expect(removedFiles()).toEqual([
      `/data/avatars/c/cold-bot-${STAMP}.png`,
      '/data/avatars/c/cold-bot.png',
    ]);
  });

  it('compares slugs case-sensitively', async () => {
    listFiles('/data/avatars/m/mybot.png', '/data/avatars/m/MyBot.png');
    existingSlugs('MyBot');

    await removeOrphanAvatars();

    expect(removedFiles()).toEqual(['/data/avatars/m/mybot.png']);
  });

  it('keeps the legacy file of a slug ending in 13 digits', async () => {
    listFiles(`/data/avatars/b/bot-${STAMP}.png`);
    existingSlugs(`bot-${STAMP}`);

    await removeOrphanAvatars();

    expect(mockUnlink).not.toHaveBeenCalled();
  });

  it('keeps a file whose name does not parse to a valid slug', async () => {
    listFiles('/data/avatars/a/a.b.png');
    existingSlugs('cold');

    await removeOrphanAvatars();

    expect(mockUnlink).not.toHaveBeenCalled();
  });

  it('keeps a PNG in a folder that is not a letter folder', async () => {
    listFiles('/data/avatars/Pictures/holiday.png', '/data/avatars/g/gone.png');
    existingSlugs('cold');

    await removeOrphanAvatars();

    expect(removedFiles()).toEqual(['/data/avatars/g/gone.png']);
  });

  it('keeps a PNG in the wrong letter folder', async () => {
    listFiles('/data/avatars/x/gone.png', '/data/avatars/g/gone.png');
    existingSlugs('cold');

    await removeOrphanAvatars();

    expect(removedFiles()).toEqual(['/data/avatars/g/gone.png']);
  });

  it('removes an orphan with an uppercase slug from its lowercase folder', async () => {
    listFiles('/data/avatars/g/Gone.png');
    existingSlugs('cold');

    await removeOrphanAvatars();

    expect(removedFiles()).toEqual(['/data/avatars/g/Gone.png']);
  });

  it('does not read the database when there are no files', async () => {
    listFiles();

    await removeOrphanAvatars();

    expect(mockCreatePrisma).not.toHaveBeenCalled();
    expect(mockFindMany).not.toHaveBeenCalled();
  });

  it('lists the files before reading the slugs', async () => {
    listFiles('/data/avatars/g/gone.png');
    existingSlugs('cold');

    await removeOrphanAvatars();

    expect(mockGlob.mock.invocationCallOrder[0]).toBeLessThan(
      mockFindMany.mock.invocationCallOrder[0]
    );
  });

  it('removes nothing when the database has no characters', async () => {
    listFiles('/data/avatars/g/gone.png');
    existingSlugs();

    await removeOrphanAvatars();

    expect(mockUnlink).not.toHaveBeenCalled();
    expect(mockWarn).toHaveBeenCalled();
    expect(mockDispose).toHaveBeenCalled();
  });

  it('removes nothing when the slug read fills its bound', async () => {
    listFiles('/data/avatars/g/gone.png');
    mockFindMany.mockResolvedValue(Array.from({ length: 100_000 }, (_, i) => ({ slug: `s${i}` })));

    await removeOrphanAvatars();

    expect(mockUnlink).not.toHaveBeenCalled();
    expect(mockWarn).toHaveBeenCalled();
  });

  it('removes nothing and resolves when the slug read rejects', async () => {
    listFiles('/data/avatars/g/gone.png');
    mockFindMany.mockRejectedValue(new Error('Database connection failed'));

    await expect(removeOrphanAvatars()).resolves.toBeUndefined();

    expect(mockUnlink).not.toHaveBeenCalled();
    expect(mockWarn).toHaveBeenCalled();
    expect(mockDispose).toHaveBeenCalled();
  });

  it('resolves when the client cannot be created', async () => {
    listFiles('/data/avatars/g/gone.png');
    mockCreatePrisma.mockImplementation(() => {
      throw new Error('bad url');
    });

    await expect(removeOrphanAvatars()).resolves.toBeUndefined();

    expect(mockUnlink).not.toHaveBeenCalled();
    expect(mockWarn).toHaveBeenCalled();
  });

  it('removes nothing and resolves when disposing the client rejects', async () => {
    listFiles('/data/avatars/g/gone.png');
    existingSlugs('cold');
    mockDispose.mockRejectedValue(new Error('pool'));

    await expect(removeOrphanAvatars()).resolves.toBeUndefined();

    expect(mockUnlink).not.toHaveBeenCalled();
    expect(mockWarn).toHaveBeenCalled();
  });

  it('removes nothing and resolves when listing the files fails', async () => {
    mockGlob.mockImplementation(() => {
      throw fsError('EACCES');
    });

    await expect(removeOrphanAvatars()).resolves.toBeUndefined();

    expect(mockFindMany).not.toHaveBeenCalled();
    expect(mockUnlink).not.toHaveBeenCalled();
    expect(mockWarn).toHaveBeenCalled();
  });

  it('carries on past a failed or already-done unlink', async () => {
    listFiles('/data/avatars/a/aaa.png', '/data/avatars/b/bbb.png', '/data/avatars/d/ddd.png');
    existingSlugs('cold');
    mockUnlink
      .mockRejectedValueOnce(fsError('EACCES'))
      .mockRejectedValueOnce(fsError('ENOENT'))
      .mockResolvedValue(undefined);

    await removeOrphanAvatars();

    expect(mockUnlink).toHaveBeenCalledTimes(3);
    // Only the EACCES failure warns
    expect(mockWarn).toHaveBeenCalledTimes(1);
    expect(mockInfo).toHaveBeenCalledWith(
      { files: 3, orphans: 3, removed: 1 },
      'Orphan avatar sweep complete'
    );
  });
});
