import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';

/**
 * Queue inspection tests.
 *
 * Mocks BullMQ, Redis helpers, chalk, and Railway CLI calls to cover the
 * `inspectQueue` export, printed output (queue name, environment, and the
 * paused state in stats display), Railway env lookup, and missing-Redis-URL
 * error handling without a live Redis connection.
 */

const { mockGetJobCounts, mockIsPaused, mockYellow, mockDim } = vi.hoisted(() => ({
  mockGetJobCounts: vi.fn().mockResolvedValue({
    waiting: 0,
    active: 0,
    completed: 0,
    failed: 0,
    delayed: 0,
  }),
  mockIsPaused: vi.fn().mockResolvedValue(false),
  mockYellow: vi.fn((s: string) => s),
  mockDim: vi.fn((s: string) => s),
}));

// Mock chalk
vi.mock('chalk', () => ({
  default: {
    cyan: Object.assign((s: string) => s, { bold: (s: string) => s }),
    green: (s: string) => s,
    yellow: mockYellow,
    red: (s: string) => s,
    dim: mockDim,
  },
}));

// Simple queue mock - constructible so `new Queue(...)` succeeds and stats display runs
vi.mock('bullmq', () => ({
  Queue: vi.fn(function MockQueue() {
    return {
      getJobCounts: mockGetJobCounts,
      isPaused: mockIsPaused,
      getFailed: vi.fn().mockResolvedValue([]),
      getActive: vi.fn().mockResolvedValue([]),
      close: vi.fn().mockResolvedValue(undefined),
    };
  }),
}));
vi.mock('@tzurot/common-types/utils/redis', () => ({
  parseRedisUrl: vi.fn(() => ({ host: 'localhost', port: 6379 })),
  createBullMQRedisConfig: vi.fn(config => ({ ...config, maxRetriesPerRequest: null })),
}));
vi.mock('node:child_process', () => ({
  execFileSync: vi.fn().mockReturnValue(JSON.stringify({ REDIS_URL: 'redis://localhost:6379' })),
}));

import { inspectQueue } from './queue.js';

describe('inspectQueue', () => {
  let consoleLogSpy: MockInstance;
  let consoleErrorSpy: MockInstance;
  let originalExitCode: typeof process.exitCode;
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    originalExitCode = process.exitCode;
    process.exitCode = undefined;
    originalEnv = { ...process.env };
    process.env.REDIS_URL = 'redis://localhost:6379';
    mockGetJobCounts.mockClear();
    mockIsPaused.mockReset();
    mockIsPaused.mockResolvedValue(false);
    mockYellow.mockClear();
    mockDim.mockClear();
  });

  afterEach(() => {
    consoleLogSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    process.exitCode = originalExitCode;
    process.env = originalEnv;
  });

  it('should export inspectQueue function', () => {
    expect(typeof inspectQueue).toBe('function');
  });

  describe('basic output', () => {
    it('should display queue name', async () => {
      await inspectQueue({ env: 'local' });

      const output = consoleLogSpy.mock.calls.flat().join(' ');
      expect(output).toContain('ai-requests');
    });

    it('should display environment', async () => {
      await inspectQueue({ env: 'local' });

      const output = consoleLogSpy.mock.calls.flat().join(' ');
      expect(output).toContain('local');
    });

    it('should use custom queue name', async () => {
      await inspectQueue({ env: 'local', queue: 'my-custom-queue' });

      const output = consoleLogSpy.mock.calls.flat().join(' ');
      expect(output).toContain('my-custom-queue');
    });

    it('should display Paused: no (dimmed) when the queue is not paused', async () => {
      mockIsPaused.mockResolvedValueOnce(false);

      await inspectQueue({ env: 'local' });

      const output = consoleLogSpy.mock.calls.flat().join('\n');
      expect(output).toContain('Paused:    no');
      expect(mockDim).toHaveBeenCalledWith('no');
      expect(mockYellow).not.toHaveBeenCalledWith('yes');
      expect(process.exitCode).toBeUndefined();
    });

    it('should display Paused: yes (yellow) when the queue is paused', async () => {
      mockIsPaused.mockResolvedValueOnce(true);

      await inspectQueue({ env: 'local' });

      const output = consoleLogSpy.mock.calls.flat().join('\n');
      expect(output).toContain('Paused:    yes');
      expect(mockYellow).toHaveBeenCalledWith('yes');
      expect(mockDim).not.toHaveBeenCalledWith('no');
      expect(process.exitCode).toBeUndefined();
    });
  });

  describe('Railway environment', () => {
    it('should use Railway CLI for dev environment', async () => {
      delete process.env.REDIS_URL;
      const childProcess = await import('node:child_process');

      await inspectQueue({ env: 'dev' });

      expect(childProcess.execFileSync).toHaveBeenCalled();
    });

    it('should handle missing Redis URL gracefully', async () => {
      delete process.env.REDIS_URL;
      const childProcess = await import('node:child_process');
      (childProcess.execFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => {
        throw new Error('Not logged in');
      });

      await inspectQueue({ env: 'dev' });

      expect(consoleErrorSpy).toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });
  });
});
