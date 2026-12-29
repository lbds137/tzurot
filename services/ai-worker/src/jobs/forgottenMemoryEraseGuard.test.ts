import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { ownerAlertJobDataSchema } from '@tzurot/common-types/types/jobs';
import { createOwnerAlertPublisher, type OwnerAlertPublisher } from './ownerAlertPublisher.js';
import {
  FORGOTTEN_MEMORY_ERASE_DISABLED_ALERT_KEY,
  alertIfForgottenMemoryEraseDisabledInProd,
  isProductionEraseEnvironment,
} from './forgottenMemoryEraseGuard.js';
import {
  createFakeOwnerAlertQueue,
  createFakeOwnerAlertRedis,
} from '../test/mocks/OwnerAlertFakes.mock.js';

const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  debug: vi.fn(),
}));

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return { ...actual, createLogger: () => mockLogger };
});

function createMockOwnerAlerts(publishImpl = vi.fn().mockResolvedValue(true)): {
  ownerAlerts: OwnerAlertPublisher;
  publish: ReturnType<typeof vi.fn>;
} {
  return {
    ownerAlerts: { publish: publishImpl },
    publish: publishImpl,
  };
}

describe('forgottenMemoryEraseGuard', () => {
  beforeEach(() => {
    mockLogger.info.mockReset();
    mockLogger.warn.mockReset();
    mockLogger.error.mockReset();
    mockLogger.fatal.mockReset();
    mockLogger.debug.mockReset();
  });

  describe('isProductionEraseEnvironment', () => {
    it('returns true when NODE_ENV is production', () => {
      expect(
        isProductionEraseEnvironment({
          NODE_ENV: 'production',
          RAILWAY_ENVIRONMENT_NAME: undefined,
        })
      ).toBe(true);
    });

    it('returns true when RAILWAY_ENVIRONMENT_NAME is production', () => {
      expect(
        isProductionEraseEnvironment({
          NODE_ENV: 'development',
          RAILWAY_ENVIRONMENT_NAME: 'production',
        })
      ).toBe(true);
    });

    it('returns false when neither NODE_ENV nor RAILWAY_ENVIRONMENT_NAME is production', () => {
      expect(
        isProductionEraseEnvironment({
          NODE_ENV: 'development',
          RAILWAY_ENVIRONMENT_NAME: 'development',
        })
      ).toBe(false);
      expect(
        isProductionEraseEnvironment({
          NODE_ENV: 'development',
          RAILWAY_ENVIRONMENT_NAME: undefined,
        })
      ).toBe(false);
      expect(
        isProductionEraseEnvironment({
          NODE_ENV: 'test',
          RAILWAY_ENVIRONMENT_NAME: undefined,
        })
      ).toBe(false);
    });
  });

  describe('alertIfForgottenMemoryEraseDisabledInProd', () => {
    it('warns and publishes an owner alert when in production with flag off', async () => {
      const { ownerAlerts, publish } = createMockOwnerAlerts();

      const published = await alertIfForgottenMemoryEraseDisabledInProd(
        {
          NODE_ENV: 'production',
          RAILWAY_ENVIRONMENT_NAME: 'production',
          FORGOTTEN_MEMORY_ERASE_ENABLED: false,
        },
        ownerAlerts
      );

      expect(published).toBe(true);
      expect(mockLogger.warn).toHaveBeenCalledTimes(1);
      expect(publish).toHaveBeenCalledTimes(1);
      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({
          alertKey: FORGOTTEN_MEMORY_ERASE_DISABLED_ALERT_KEY,
          description: expect.stringContaining('FORGOTTEN_MEMORY_ERASE_ENABLED'),
          fields: expect.arrayContaining([
            { name: 'Env var', value: 'FORGOTTEN_MEMORY_ERASE_ENABLED' },
            { name: 'NODE_ENV', value: 'production' },
            { name: 'Railway env', value: 'production' },
          ]),
        })
      );
    });

    it('warns and publishes when RAILWAY_ENVIRONMENT_NAME is production even if NODE_ENV is development', async () => {
      const { ownerAlerts, publish } = createMockOwnerAlerts();

      const published = await alertIfForgottenMemoryEraseDisabledInProd(
        {
          NODE_ENV: 'development',
          RAILWAY_ENVIRONMENT_NAME: 'production',
          FORGOTTEN_MEMORY_ERASE_ENABLED: false,
        },
        ownerAlerts
      );

      expect(published).toBe(true);
      expect(mockLogger.warn).toHaveBeenCalledTimes(1);
      expect(publish).toHaveBeenCalledTimes(1);
      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({
          alertKey: FORGOTTEN_MEMORY_ERASE_DISABLED_ALERT_KEY,
          fields: expect.arrayContaining([
            { name: 'NODE_ENV', value: 'development' },
            { name: 'Railway env', value: 'production' },
          ]),
        })
      );
    });

    it('stays quiet when in production with flag on', async () => {
      const { ownerAlerts, publish } = createMockOwnerAlerts();

      const published = await alertIfForgottenMemoryEraseDisabledInProd(
        {
          NODE_ENV: 'production',
          RAILWAY_ENVIRONMENT_NAME: 'production',
          FORGOTTEN_MEMORY_ERASE_ENABLED: true,
        },
        ownerAlerts
      );

      expect(published).toBe(false);
      expect(mockLogger.warn).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
    });

    it('stays quiet in Railway development with flag off', async () => {
      const { ownerAlerts, publish } = createMockOwnerAlerts();

      const published = await alertIfForgottenMemoryEraseDisabledInProd(
        {
          NODE_ENV: 'development',
          RAILWAY_ENVIRONMENT_NAME: 'development',
          FORGOTTEN_MEMORY_ERASE_ENABLED: false,
        },
        ownerAlerts
      );

      expect(published).toBe(false);
      expect(mockLogger.warn).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
    });

    it('stays quiet in local development with flag off', async () => {
      const { ownerAlerts, publish } = createMockOwnerAlerts();

      const published = await alertIfForgottenMemoryEraseDisabledInProd(
        {
          NODE_ENV: 'development',
          RAILWAY_ENVIRONMENT_NAME: undefined,
          FORGOTTEN_MEMORY_ERASE_ENABLED: false,
        },
        ownerAlerts
      );

      expect(published).toBe(false);
      expect(mockLogger.warn).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
    });

    it('stays quiet in test environment with flag off', async () => {
      const { ownerAlerts, publish } = createMockOwnerAlerts();

      const published = await alertIfForgottenMemoryEraseDisabledInProd(
        {
          NODE_ENV: 'test',
          RAILWAY_ENVIRONMENT_NAME: undefined,
          FORGOTTEN_MEMORY_ERASE_ENABLED: false,
        },
        ownerAlerts
      );

      expect(published).toBe(false);
      expect(mockLogger.warn).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
    });

    it('fails open when ownerAlerts.publish rejects', async () => {
      const error = new Error('queue down');
      const { ownerAlerts, publish } = createMockOwnerAlerts(vi.fn().mockRejectedValue(error));

      const published = await alertIfForgottenMemoryEraseDisabledInProd(
        {
          NODE_ENV: 'production',
          RAILWAY_ENVIRONMENT_NAME: 'production',
          FORGOTTEN_MEMORY_ERASE_ENABLED: false,
        },
        ownerAlerts
      );

      expect(published).toBe(false);
      expect(publish).toHaveBeenCalledTimes(1);
      expect(mockLogger.warn).toHaveBeenCalledWith(
        { err: error },
        'Failed to publish forgotten-memory-erase-disabled owner alert'
      );
    });
  });

  describe('real OwnerAlertPublisher seam', () => {
    it('enqueues a schema-valid alert and deduplicates repeated production checks', async () => {
      const { redis } = createFakeOwnerAlertRedis();
      const { queue, added } = createFakeOwnerAlertQueue();
      const ownerAlerts = createOwnerAlertPublisher({
        redis: redis as unknown as Redis,
        queue: queue as unknown as Queue,
        now: () => new Date('2030-06-15T12:00:00.000Z'),
      });
      const prodConfig = {
        NODE_ENV: 'production' as const,
        RAILWAY_ENVIRONMENT_NAME: 'production',
        FORGOTTEN_MEMORY_ERASE_ENABLED: false,
      };

      const first = await alertIfForgottenMemoryEraseDisabledInProd(prodConfig, ownerAlerts);
      expect(first).toBe(true);
      expect(added).toHaveLength(1);

      const parsed = ownerAlertJobDataSchema.parse(added[0].data);
      expect(parsed.alertKey).toBe(FORGOTTEN_MEMORY_ERASE_DISABLED_ALERT_KEY);
      expect(parsed.description).toContain('FORGOTTEN_MEMORY_ERASE_ENABLED');
      expect(parsed.fields).toEqual(
        expect.arrayContaining([{ name: 'Env var', value: 'FORGOTTEN_MEMORY_ERASE_ENABLED' }])
      );

      const second = await alertIfForgottenMemoryEraseDisabledInProd(prodConfig, ownerAlerts);
      expect(second).toBe(false);
      expect(added).toHaveLength(1);
    });
  });
});
