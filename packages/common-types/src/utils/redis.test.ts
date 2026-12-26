/**
 * Redis Utilities Tests
 *
 * Tests for Redis connection configuration builders.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  parseRedisUrl,
  createBullMQRedisConfig,
  createIORedisClient,
  initCoreRedisServices,
  resolveRedisIpFamily,
} from './redis.js';
import { getConfig } from '../config/index.js';
import { REDIS_CONNECTION } from '../constants/index.js';

// Mock ioredis - must use class so `new Redis()` works as constructor
const mockOn = vi.fn().mockReturnThis();
const mockDisconnect = vi.fn();
vi.mock('ioredis', () => {
  class MockRedis {
    on = mockOn;
    disconnect = mockDisconnect;
    constructor(public opts?: Record<string, unknown>) {}
  }
  return { Redis: MockRedis };
});

// Mock getConfig for initCoreRedisServices tests
vi.mock('../config/index.js', () => ({
  getConfig: vi.fn(),
}));

afterEach(() => vi.unstubAllEnvs());

describe('resolveRedisIpFamily', () => {
  it('defaults to 6 when REDIS_IP_FAMILY is unset', () => {
    vi.stubEnv('REDIS_IP_FAMILY', undefined);
    expect(resolveRedisIpFamily()).toBe(6);
  });

  it('defaults to 6 when REDIS_IP_FAMILY is an empty string', () => {
    vi.stubEnv('REDIS_IP_FAMILY', '');
    expect(resolveRedisIpFamily()).toBe(6);
  });

  it("returns 4 when REDIS_IP_FAMILY is '4'", () => {
    vi.stubEnv('REDIS_IP_FAMILY', '4');
    expect(resolveRedisIpFamily()).toBe(4);
  });

  it("returns 6 when REDIS_IP_FAMILY is '6'", () => {
    vi.stubEnv('REDIS_IP_FAMILY', '6');
    expect(resolveRedisIpFamily()).toBe(6);
  });

  it("returns 0 when REDIS_IP_FAMILY is '0'", () => {
    vi.stubEnv('REDIS_IP_FAMILY', '0');
    expect(resolveRedisIpFamily()).toBe(0);
  });

  it.each(['ipv4', ' 4', '5'])('returns 6 for garbage REDIS_IP_FAMILY value %j', value => {
    vi.stubEnv('REDIS_IP_FAMILY', value);
    expect(resolveRedisIpFamily()).toBe(6);
  });
});

describe('parseRedisUrl', () => {
  it('should parse a complete Redis URL', () => {
    const result = parseRedisUrl('redis://user:password@localhost:6379');
    expect(result).toEqual({
      host: 'localhost',
      port: 6379,
      password: 'password',
      username: 'user',
    });
  });

  it('should filter out "default" placeholder username', () => {
    const result = parseRedisUrl('redis://default:password@localhost:6379');
    expect(result).toEqual({
      host: 'localhost',
      port: 6379,
      password: 'password',
      username: undefined,
    });
  });

  it('should handle URL without password', () => {
    const result = parseRedisUrl('redis://localhost:6379');
    expect(result).toEqual({
      host: 'localhost',
      port: 6379,
      password: undefined,
      username: undefined,
    });
  });

  it('should default to port 6379 if not specified', () => {
    const result = parseRedisUrl('redis://localhost');
    expect(result).toEqual({
      host: 'localhost',
      port: 6379,
      password: undefined,
      username: undefined,
    });
  });

  it('should handle Railway-style Redis URLs', () => {
    const result = parseRedisUrl('redis://default:secretpass@redis.railway.internal:6379');
    expect(result).toEqual({
      host: 'redis.railway.internal',
      port: 6379,
      password: 'secretpass',
      username: undefined, // "default" is filtered out
    });
  });

  it('should parse a numeric pathname suffix into db', () => {
    const result = parseRedisUrl('redis://user:password@localhost:6379/1');
    expect(result).toEqual({
      host: 'localhost',
      port: 6379,
      password: 'password',
      username: 'user',
      db: 1,
    });
  });

  it('should parse /0 as db 0, distinct from undefined', () => {
    const result = parseRedisUrl('redis://localhost:6379/0');
    // `?? 'collapsed-to-undefined'` makes a dropped /0 collapse loud instead of
    // vacuously green — db 0 is a valid index, not "no db specified".
    expect(result.db ?? 'collapsed-to-undefined').toBe(0);
  });

  it('should leave db undefined when the URL has no pathname', () => {
    const result = parseRedisUrl('redis://localhost:6379');
    expect(result.db).toBeUndefined();
  });

  it('should leave db undefined for a bare trailing slash', () => {
    const result = parseRedisUrl('redis://localhost:6379/');
    expect(result.db).toBeUndefined();
  });

  it('should leave db undefined for a non-numeric pathname segment', () => {
    const result = parseRedisUrl('redis://localhost:6379/foo');
    expect(result.db).toBeUndefined();
  });

  it('should throw in production on invalid URL', () => {
    const originalEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';

    expect(() => parseRedisUrl('not-a-valid-url')).toThrow(
      'Failed to parse REDIS_URL in production'
    );

    process.env.NODE_ENV = originalEnv;
  });

  it('should fallback to localhost in development on invalid URL', () => {
    const originalEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';

    const result = parseRedisUrl('not-a-valid-url');
    expect(result).toEqual({
      host: 'localhost',
      port: 6379,
    });

    process.env.NODE_ENV = originalEnv;
  });
});

describe('createBullMQRedisConfig', () => {
  it('should set maxRetriesPerRequest to null for BullMQ compatibility', () => {
    const config = createBullMQRedisConfig({
      host: 'localhost',
      port: 6379,
    });

    expect(config.maxRetriesPerRequest).toBeNull();
  });

  it('should use REDIS_CONNECTION constants for timeouts and RESP2 protocol', () => {
    const config = createBullMQRedisConfig({
      host: 'localhost',
      port: 6379,
    });

    expect(config.connectTimeout).toBe(REDIS_CONNECTION.CONNECT_TIMEOUT);
    expect(config.commandTimeout).toBe(REDIS_CONNECTION.COMMAND_TIMEOUT);
    expect(config.keepAlive).toBe(REDIS_CONNECTION.KEEPALIVE);
    expect(config.protocol).toBe(REDIS_CONNECTION.PROTOCOL);
    expect(config.protocol).toBe(2);
  });

  it('should default to IPv6 (family 6) for Railway', () => {
    vi.stubEnv('REDIS_IP_FAMILY', undefined);
    const config = createBullMQRedisConfig({
      host: 'redis.railway.internal',
      port: 6379,
    });

    expect(config.family).toBe(6);
  });

  it('should respect explicit family setting', () => {
    const config = createBullMQRedisConfig({
      host: 'localhost',
      port: 6379,
      family: 4,
    });

    expect(config.family).toBe(4);
  });

  it('uses REDIS_IP_FAMILY when no explicit family is passed', () => {
    vi.stubEnv('REDIS_IP_FAMILY', '4');
    const config = createBullMQRedisConfig({ host: 'localhost', port: 6379 });

    expect(config.family).toBe(4);
  });

  it('explicit family still wins over REDIS_IP_FAMILY', () => {
    vi.stubEnv('REDIS_IP_FAMILY', '4');
    const config = createBullMQRedisConfig({ host: 'localhost', port: 6379, family: 6 });

    expect(config.family).toBe(6);
  });

  it('should include password and username if provided', () => {
    const config = createBullMQRedisConfig({
      host: 'localhost',
      port: 6379,
      password: 'secret',
      username: 'admin',
    });

    expect(config.password).toBe('secret');
    expect(config.username).toBe('admin');
  });

  it('should forward db when provided', () => {
    const config = createBullMQRedisConfig({
      host: 'localhost',
      port: 6379,
      db: 1,
    });

    expect(config.db).toBe(1);
  });

  it('should leave db undefined when the input has none', () => {
    const config = createBullMQRedisConfig({
      host: 'localhost',
      port: 6379,
    });

    expect(config.db).toBeUndefined();
  });

  it('should enable readyCheck and disable lazyConnect', () => {
    const config = createBullMQRedisConfig({
      host: 'localhost',
      port: 6379,
    });

    expect(config.enableReadyCheck).toBe(true);
    expect(config.lazyConnect).toBe(false);
  });

  it('advertises no reconnect policy, because a config-level one cannot take effect', () => {
    const config = createBullMQRedisConfig({
      host: 'localhost',
      port: 6379,
    });

    // `reconnectStrategy` is node-redis's option name. ioredis reads
    // `retryStrategy` and silently ignores the other, so a config carrying
    // either key would advertise a bound the client never honours — verified
    // by probe: passing `reconnectStrategy` yields the same `retryStrategy`
    // function reference as passing nothing at all.
    expect(config).not.toHaveProperty('reconnectStrategy');
    expect(config).not.toHaveProperty('retryStrategy');
  });
});

describe('createIORedisClient', () => {
  let mockLogger: {
    info: ReturnType<typeof vi.fn>;
    warn: ReturnType<typeof vi.fn>;
    error: ReturnType<typeof vi.fn>;
    debug: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    mockLogger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    };
    mockOn.mockClear();
    mockDisconnect.mockClear();
  });

  it('should create an IORedis client from a Redis URL', () => {
    const client = createIORedisClient(
      'redis://default:password@redis.railway.internal:6379',
      'TestService',
      mockLogger as never
    );

    expect(client).toBeDefined();
    expect(client.on).toBeDefined();
  });

  it('should log connection config with service name', () => {
    createIORedisClient(
      'redis://default:password@redis.railway.internal:6379',
      'MyWorker',
      mockLogger as never
    );

    expect(mockLogger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        host: 'redis.railway.internal',
        port: 6379,
        hasPassword: true,
        connectTimeout: REDIS_CONNECTION.CONNECT_TIMEOUT,
        commandTimeout: REDIS_CONNECTION.COMMAND_TIMEOUT,
      }),
      '[MyWorker] Redis config (ioredis):'
    );
  });

  it('should register error, connect, ready, and reconnecting event handlers', () => {
    createIORedisClient('redis://localhost:6379', 'TestService', mockLogger as never);

    const onCalls = mockOn.mock.calls;
    const eventNames = onCalls.map((call: string[]) => call[0]);

    expect(eventNames).toContain('error');
    expect(eventNames).toContain('connect');
    expect(eventNames).toContain('ready');
    expect(eventNames).toContain('reconnecting');
  });

  it('should use IPv6 family for Railway private network', () => {
    vi.stubEnv('REDIS_IP_FAMILY', undefined);
    const client = createIORedisClient(
      'redis://localhost:6379',
      'TestService',
      mockLogger as never
    );

    // The mock class stores opts on the instance
    const opts = (client as unknown as { opts: Record<string, unknown> }).opts;
    expect(opts).toEqual(
      expect.objectContaining({
        family: 6,
      })
    );
  });

  it('should use REDIS_IP_FAMILY when set for IPv4-only dev hosts', () => {
    vi.stubEnv('REDIS_IP_FAMILY', '4');
    const client = createIORedisClient(
      'redis://localhost:6379',
      'TestService',
      mockLogger as never
    );
    const opts = (client as unknown as { opts: Record<string, unknown> }).opts;
    expect(opts).toEqual(expect.objectContaining({ family: 4 }));
  });

  it('should pass protocol 2 (RESP2) to the client options', () => {
    const client = createIORedisClient(
      'redis://localhost:6379',
      'TestService',
      mockLogger as never
    );

    const opts = (client as unknown as { opts: Record<string, unknown> }).opts;
    expect(opts.protocol).toBe(2);
  });

  it('should not pass maxRetriesPerRequest (use default)', () => {
    const client = createIORedisClient(
      'redis://localhost:6379',
      'TestService',
      mockLogger as never
    );

    const opts = (client as unknown as { opts: Record<string, unknown> }).opts;
    expect(opts).not.toHaveProperty('maxRetriesPerRequest');
  });

  it('should pass db 1 through to the client for a /1 URL', () => {
    const client = createIORedisClient(
      'redis://localhost:6379/1',
      'TestService',
      mockLogger as never
    );

    const opts = (client as unknown as { opts: Record<string, unknown> }).opts;
    expect(opts.db).toBe(1);
  });

  it('should leave db undefined for a URL without a pathname', () => {
    const client = createIORedisClient(
      'redis://localhost:6379',
      'TestService',
      mockLogger as never
    );

    const opts = (client as unknown as { opts: Record<string, unknown> }).opts;
    expect(opts.db).toBeUndefined();
  });

  it('should log the db in the connection-config line', () => {
    createIORedisClient('redis://localhost:6379/1', 'TestService', mockLogger as never);

    expect(mockLogger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        db: 1,
      }),
      '[TestService] Redis config (ioredis):'
    );
  });
});

describe('initCoreRedisServices', () => {
  beforeEach(() => {
    mockOn.mockClear();
  });

  it('should return redis client and voiceTranscriptCache', () => {
    vi.mocked(getConfig).mockReturnValue({ REDIS_URL: 'redis://localhost:6379' } as never);

    const result = initCoreRedisServices('TestService');

    expect(result.redis).toBeDefined();
    expect(result.voiceTranscriptCache).toBeDefined();
  });

  it('should throw if REDIS_URL is missing', () => {
    vi.mocked(getConfig).mockReturnValue({ REDIS_URL: undefined } as never);

    expect(() => initCoreRedisServices('TestService')).toThrow(
      'REDIS_URL environment variable is required'
    );
  });

  it('should throw if REDIS_URL is empty string', () => {
    vi.mocked(getConfig).mockReturnValue({ REDIS_URL: '' } as never);

    expect(() => initCoreRedisServices('TestService')).toThrow(
      'REDIS_URL environment variable is required'
    );
  });
});
