import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { DiagnosticCollector } from '../../../../services/DiagnosticCollector.js';
import { storeDiagnosticLog } from './diagnosticStorage.js';

const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  debug: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('@tzurot/common-types/utils/logger', () => ({
  createLogger: () => mockLogger,
}));

function collectorWith(payload: object): DiagnosticCollector {
  return { finalize: vi.fn().mockReturnValue(payload) } as unknown as DiagnosticCollector;
}

const PAYLOAD = {
  meta: {
    requestId: 'req-1',
    triggerMessageId: 'msg-1',
    personalityId: 'pers-1',
    userId: 'user-1',
    guildId: 'guild-1',
    channelId: 'chan-1',
  },
  timing: { totalDurationMs: 1234 },
};

describe('storeDiagnosticLog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('writes the finalized payload with meta fields as columns when user exists (fire-and-forget)', async () => {
    const findUnique = vi.fn().mockResolvedValue({ id: 'u-1' });
    const create = vi.fn().mockResolvedValue({});
    const prisma = {
      user: { findUnique },
      llmDiagnosticLog: { create },
    } as unknown as PrismaClient;

    storeDiagnosticLog(prisma, collectorWith(PAYLOAD), 'glm-4.5-air', 'zai-coding');
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));

    expect(findUnique).toHaveBeenCalledWith({
      where: { discordId: 'user-1' },
      select: { id: true },
    });
    expect(create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        requestId: 'req-1',
        personalityId: 'pers-1',
        model: 'glm-4.5-air',
        provider: 'zai-coding',
        durationMs: 1234,
      }),
    });
  });

  it('skips llmDiagnosticLog.create when the user has been deleted', async () => {
    const findUnique = vi.fn().mockResolvedValue(null);
    const create = vi.fn().mockResolvedValue({});
    const prisma = {
      user: { findUnique },
      llmDiagnosticLog: { create },
    } as unknown as PrismaClient;

    storeDiagnosticLog(prisma, collectorWith(PAYLOAD), 'glm-4.5-air', 'zai-coding');
    await vi.waitFor(() =>
      expect(mockLogger.info).toHaveBeenCalledWith(
        { requestId: 'req-1' },
        'User no longer exists; skipping diagnostic log'
      )
    );

    expect(findUnique).toHaveBeenCalledWith({
      where: { discordId: 'user-1' },
      select: { id: true },
    });
    expect(create).not.toHaveBeenCalled();
  });

  it('skips llmDiagnosticLog.create and swallows error when user lookup rejects', async () => {
    const findUnique = vi.fn().mockRejectedValue(new Error('db down'));
    const create = vi.fn().mockResolvedValue({});
    const prisma = {
      user: { findUnique },
      llmDiagnosticLog: { create },
    } as unknown as PrismaClient;

    expect(() =>
      storeDiagnosticLog(prisma, collectorWith(PAYLOAD), 'model', 'openrouter')
    ).not.toThrow();
    await vi.waitFor(() =>
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.objectContaining({ requestId: 'req-1' }),
        'Failed to store diagnostic log'
      )
    );

    expect(create).not.toHaveBeenCalled();
  });

  it('swallows a DB failure without throwing (the response must not be blocked)', async () => {
    const findUnique = vi.fn().mockResolvedValue({ id: 'u-1' });
    const create = vi.fn().mockRejectedValue(new Error('db down'));
    const prisma = {
      user: { findUnique },
      llmDiagnosticLog: { create },
    } as unknown as PrismaClient;

    expect(() =>
      storeDiagnosticLog(prisma, collectorWith(PAYLOAD), 'model', 'openrouter')
    ).not.toThrow();
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
  });
});
