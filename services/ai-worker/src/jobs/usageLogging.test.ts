import { describe, it, expect, vi, beforeEach } from 'vitest';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { type JobContext } from '@tzurot/common-types/types/jobs';
import { logGenerationUsage } from './usageLogging.js';

const mockLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
// The module's only export is createLogger, so nothing remains to pass through.
vi.mock('@tzurot/common-types/utils/logger', () => ({
  createLogger: () => mockLogger,
}));

const mockPrisma = {
  user: { findUnique: vi.fn(), updateMany: vi.fn() },
  usageLog: { create: vi.fn() },
};

const context = (overrides: Partial<JobContext> = {}): JobContext => ({
  kind: 'envelope',
  userId: 'author-discord',
  userInternalId: 'author-internal',
  ...overrides,
});

const rerollBy = (payerUserId: string) => ({
  rowId: 'row-1',
  attemptId: 'attempt-1',
  payerUserId,
});

const log = (jobContext: JobContext): Promise<void> =>
  logGenerationUsage({
    prisma: mockPrisma as unknown as PrismaClient,
    context: jobContext,
    personality: { id: 'personality-1', model: 'model-1' },
    metadata: { tokensIn: 3, tokensOut: 4 },
    byok: true,
  });

describe('logGenerationUsage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.user.findUnique.mockResolvedValue({ id: 'operator-internal' });
    mockPrisma.user.updateMany.mockResolvedValue({ count: 0 });
    mockPrisma.usageLog.create.mockResolvedValue({});
  });

  const writtenUserIds = (): unknown[] =>
    mockPrisma.usageLog.create.mock.calls.map(call => call[0].data.userId);

  it('writes the row for the author and stamps them on an ordinary turn', async () => {
    await log(context());

    expect(writtenUserIds()).toEqual(['author-internal']);
    expect(mockPrisma.user.updateMany).toHaveBeenCalledTimes(2);
    expect(mockPrisma.user.findUnique).not.toHaveBeenCalled();
  });

  it('writes and stamps as usual when the author rerolls their own reply', async () => {
    await log(context({ reroll: rerollBy('author-discord') }));

    expect(writtenUserIds()).toEqual(['author-internal']);
    expect(mockPrisma.user.updateMany).toHaveBeenCalledTimes(2);
  });

  it('writes no row and no stamp when the author has no internal id', async () => {
    await log(context({ userInternalId: undefined }));

    expect(mockPrisma.usageLog.create).not.toHaveBeenCalled();
    expect(mockPrisma.user.updateMany).not.toHaveBeenCalled();
  });

  it('writes the payer row, with no stamp, on a reroll by someone else', async () => {
    await log(context({ reroll: rerollBy('operator-discord') }));

    expect(mockPrisma.user.findUnique).toHaveBeenCalledWith({
      where: { discordId: 'operator-discord' },
      select: { id: true },
    });
    expect(writtenUserIds()).toEqual(['operator-internal']);
    expect(mockPrisma.user.updateMany).not.toHaveBeenCalled();
  });

  it('still writes the payer row when the author has no internal id', async () => {
    await log(context({ userInternalId: undefined, reroll: rerollBy('operator-discord') }));

    expect(writtenUserIds()).toEqual(['operator-internal']);
  });

  it('warns and writes no row for an unknown payer, never the author', async () => {
    mockPrisma.user.findUnique.mockResolvedValue(null);

    await log(context({ reroll: rerollBy('operator-discord') }));

    expect(mockPrisma.usageLog.create).not.toHaveBeenCalled();
    expect(mockPrisma.user.updateMany).not.toHaveBeenCalled();
    expect(mockLogger.warn).toHaveBeenCalledWith(
      { userId: 'operator-discord' },
      'Payer has no user row; usage not logged'
    );
  });

  it('resolves without a row when the payer lookup throws', async () => {
    const failure = new Error('db down');
    mockPrisma.user.findUnique.mockRejectedValue(failure);

    await expect(log(context({ reroll: rerollBy('operator-discord') }))).resolves.toBeUndefined();

    expect(mockPrisma.usageLog.create).not.toHaveBeenCalled();
    expect(mockPrisma.user.updateMany).not.toHaveBeenCalled();
    expect(mockLogger.warn).toHaveBeenCalledWith(
      { err: failure, userId: 'operator-discord' },
      'Failed to look up the payer; usage not logged'
    );
  });
});
