/**
 * Tests for Config module
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  getConfig,
  resetConfig,
  createTestConfig,
  validateEnv,
  envSchema,
  assertDeployedNodeEnv,
  assertNoLocalOnlyFlagsDeployed,
} from './config.js';
import { AIProvider, SERVICE_DEFAULTS } from '../constants/index.js';

describe('config', () => {
  // Store original process.env
  const originalEnv = { ...process.env };

  beforeEach(() => {
    resetConfig();
    // Reset to minimal valid env
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    resetConfig();
    process.env = originalEnv;
  });

  describe('createTestConfig', () => {
    it('should return default test config', () => {
      const config = createTestConfig();

      expect(config.NODE_ENV).toBe('test');
      expect(config.LOG_LEVEL).toBe('error');
      expect(config.AI_PROVIDER).toBe(AIProvider.OpenRouter);
      expect(config.ENABLE_HEALTH_SERVER).toBe(false);
      expect(config.BOT_MENTION_CHAR).toBe('@');
      expect(config.LOG_CONTENT_PREVIEWS).toBe(false);
      expect(config.RETENTION_AUTORUN_ENABLED).toBe(true);
    });

    it('should allow overrides', () => {
      const config = createTestConfig({
        LOG_LEVEL: 'debug',
        NODE_ENV: 'development',
        BOT_OWNER_ID: '123456789',
      });

      expect(config.LOG_LEVEL).toBe('debug');
      expect(config.NODE_ENV).toBe('development');
      expect(config.BOT_OWNER_ID).toBe('123456789');
    });

    it('should not read from process.env', () => {
      process.env.LOG_LEVEL = 'trace';
      process.env.BOT_OWNER_ID = '999999999';

      const config = createTestConfig();

      // Should use test defaults, not process.env
      expect(config.LOG_LEVEL).toBe('error');
      expect(config.BOT_OWNER_ID).toBeUndefined();
    });

    it('should include all required fields', () => {
      const config = createTestConfig();

      // Check some key fields exist
      expect(config).toHaveProperty('DISCORD_TOKEN');
      expect(config).toHaveProperty('DATABASE_URL');
      expect(config).toHaveProperty('REDIS_URL');
      expect(config).toHaveProperty('API_GATEWAY_PORT');
      expect(config).toHaveProperty('GATEWAY_URL');
      expect(config).toHaveProperty('CORS_ORIGINS');
      expect(config).toHaveProperty('WORKER_CONCURRENCY');
    });
  });

  describe('resetConfig', () => {
    it('should clear cached config', () => {
      // First call caches
      const config1 = getConfig();

      // Change env
      process.env.LOG_LEVEL = 'trace';

      // Without reset, should return cached
      const config2 = getConfig();
      expect(config2).toBe(config1);

      // After reset, should re-validate
      resetConfig();
      const config3 = getConfig();
      expect(config3).not.toBe(config1);
      expect(config3.LOG_LEVEL).toBe('trace');
    });
  });

  describe('getConfig', () => {
    it('should cache config on subsequent calls', () => {
      const config1 = getConfig();
      const config2 = getConfig();

      expect(config1).toBe(config2); // Same reference
    });

    it('should use defaults for optional fields', () => {
      const config = getConfig();

      expect(config.BOT_MENTION_CHAR).toBe('@');
      expect(config.AI_PROVIDER).toBe(AIProvider.OpenRouter);
      expect(config.NODE_ENV).toBeDefined();
    });
  });

  describe('envSchema', () => {
    it('should transform empty strings to undefined for optional fields', () => {
      const result = envSchema.parse({
        DISCORD_TOKEN: '',
        BOT_OWNER_ID: '',
      });

      expect(result.DISCORD_TOKEN).toBeUndefined();
      expect(result.BOT_OWNER_ID).toBeUndefined();
    });

    it('should validate Discord IDs as all digits', () => {
      expect(() =>
        envSchema.parse({
          BOT_OWNER_ID: 'not-digits',
        })
      ).toThrow();

      const result = envSchema.parse({
        BOT_OWNER_ID: '123456789012345678',
      });
      expect(result.BOT_OWNER_ID).toBe('123456789012345678');
    });

    it('should validate LOG_LEVEL enum', () => {
      expect(() =>
        envSchema.parse({
          LOG_LEVEL: 'invalid',
        })
      ).toThrow();

      const result = envSchema.parse({
        LOG_LEVEL: 'debug',
      });
      expect(result.LOG_LEVEL).toBe('debug');
    });

    it('parses a blank LOG_LEVEL to the info default', () => {
      expect(envSchema.parse({ LOG_LEVEL: '' }).LOG_LEVEL).toBe('info');
      expect(envSchema.parse({}).LOG_LEVEL).toBe('info');
    });

    it('should validate NODE_ENV enum', () => {
      expect(() =>
        envSchema.parse({
          NODE_ENV: 'staging',
        })
      ).toThrow();

      const result = envSchema.parse({
        NODE_ENV: 'production',
      });
      expect(result.NODE_ENV).toBe('production');
    });

    it('should transform CORS_ORIGINS from comma-separated string', () => {
      const result = envSchema.parse({
        CORS_ORIGINS: 'http://localhost:3000,http://localhost:5000',
      });

      expect(result.CORS_ORIGINS).toEqual(['http://localhost:3000', 'http://localhost:5000']);
    });

    it('should default CORS_ORIGINS to wildcard', () => {
      const result = envSchema.parse({});

      expect(result.CORS_ORIGINS).toEqual(['*']);
    });

    it('rejects the migrated runtime knobs from re-entering the env schema (they live in system settings now)', () => {
      // Deleted in admin-runtime PR 3; parsing IGNORES unknown keys, so the
      // contract is "no longer typed/validated here" — the registry owns them.
      const result = envSchema.parse({ PUBLIC_RATE_LIMIT_PER_MIN: '30' });
      expect('PUBLIC_RATE_LIMIT_PER_MIN' in result).toBe(false);
      expect('EXTRACTION_MODEL' in envSchema.parse({ EXTRACTION_MODEL: 'x/y' })).toBe(false);
    });

    it('should validate encryption key format (64 hex chars)', () => {
      const validKey = 'a'.repeat(64);
      const result = envSchema.parse({
        API_KEY_ENCRYPTION_KEY: validKey,
      });
      expect(result.API_KEY_ENCRYPTION_KEY).toBe(validKey);

      expect(() =>
        envSchema.parse({
          API_KEY_ENCRYPTION_KEY: 'too-short',
        })
      ).toThrow();

      expect(() =>
        envSchema.parse({
          API_KEY_ENCRYPTION_KEY: 'g'.repeat(64), // 'g' is not hex
        })
      ).toThrow();
    });

    it('should transform numeric string fields to numbers', () => {
      const result = envSchema.parse({
        API_GATEWAY_PORT: '4000',
        WORKER_CONCURRENCY: '10',
        PORT: '8080',
      });

      expect(result.API_GATEWAY_PORT).toBe(4000);
      expect(result.WORKER_CONCURRENCY).toBe(10);
      expect(result.PORT).toBe(8080);
    });

    it('should accept optional VOICE_ENGINE_URL and VOICE_ENGINE_API_KEY', () => {
      // Undefined by default
      const defaults = envSchema.parse({});
      expect(defaults.VOICE_ENGINE_URL).toBeUndefined();
      expect(defaults.VOICE_ENGINE_API_KEY).toBeUndefined();

      // Accepts valid values
      const withValues = envSchema.parse({
        VOICE_ENGINE_URL: 'https://voice-engine.up.railway.app',
        VOICE_ENGINE_API_KEY: 'my-secret-key',
      });
      expect(withValues.VOICE_ENGINE_URL).toBe('https://voice-engine.up.railway.app');
      expect(withValues.VOICE_ENGINE_API_KEY).toBe('my-secret-key');

      // Empty string transforms to undefined
      const withEmpty = envSchema.parse({
        VOICE_ENGINE_URL: '',
        VOICE_ENGINE_API_KEY: '',
      });
      expect(withEmpty.VOICE_ENGINE_URL).toBeUndefined();
      expect(withEmpty.VOICE_ENGINE_API_KEY).toBeUndefined();
    });

    it('accepts an optional WATCHDOG_ALERT_WEBHOOK_URL', () => {
      // Undefined by default
      const defaults = envSchema.parse({});
      expect(defaults.WATCHDOG_ALERT_WEBHOOK_URL).toBeUndefined();

      // Accepts a valid URL
      const withValue = envSchema.parse({
        WATCHDOG_ALERT_WEBHOOK_URL: 'https://discord.com/api/webhooks/123/abc',
      });
      expect(withValue.WATCHDOG_ALERT_WEBHOOK_URL).toBe('https://discord.com/api/webhooks/123/abc');

      // Empty string transforms to undefined
      const withEmpty = envSchema.parse({ WATCHDOG_ALERT_WEBHOOK_URL: '' });
      expect(withEmpty.WATCHDOG_ALERT_WEBHOOK_URL).toBeUndefined();
    });

    it('defaults PUBLIC_SITE_URL to the prod site when unset or empty', () => {
      expect(envSchema.parse({}).PUBLIC_SITE_URL).toBe('https://tzurot.org');
      expect(envSchema.parse({ PUBLIC_SITE_URL: '' }).PUBLIC_SITE_URL).toBe('https://tzurot.org');
    });

    it('honors an explicit PUBLIC_SITE_URL and strips a trailing slash', () => {
      expect(envSchema.parse({ PUBLIC_SITE_URL: 'https://rotzot.example' }).PUBLIC_SITE_URL).toBe(
        'https://rotzot.example'
      );
      // Trailing slashes stripped so `${SITE}/docs/...` never double-slashes —
      // including the doubled-slash misconfig, which a single-slash strip would miss.
      expect(envSchema.parse({ PUBLIC_SITE_URL: 'https://rotzot.example/' }).PUBLIC_SITE_URL).toBe(
        'https://rotzot.example'
      );
      expect(envSchema.parse({ PUBLIC_SITE_URL: 'https://rotzot.example//' }).PUBLIC_SITE_URL).toBe(
        'https://rotzot.example'
      );
    });

    it('rejects a PUBLIC_SITE_URL without a scheme', () => {
      // A bare domain fails `.url()` — fail-fast at startup beats a broken link.
      expect(() => envSchema.parse({ PUBLIC_SITE_URL: 'rotzot.example' })).toThrow();
    });

    it('defaults GATEWAY_URL to localhost when unset and strips a trailing slash from an explicit value', () => {
      expect(envSchema.parse({}).GATEWAY_URL).toBe(
        `http://localhost:${SERVICE_DEFAULTS.API_GATEWAY_PORT}`
      );
      expect(envSchema.parse({ GATEWAY_URL: 'https://gateway.example' }).GATEWAY_URL).toBe(
        'https://gateway.example'
      );
      // Trailing slashes stripped so `${GATEWAY_URL}/api/...` never double-slashes —
      // including the doubled-slash misconfig, which a single-slash strip would miss.
      expect(envSchema.parse({ GATEWAY_URL: 'https://gateway.example/' }).GATEWAY_URL).toBe(
        'https://gateway.example'
      );
      expect(envSchema.parse({ GATEWAY_URL: 'https://gateway.example//' }).GATEWAY_URL).toBe(
        'https://gateway.example'
      );
    });

    it('honors an explicit PUBLIC_GATEWAY_URL, strips a trailing slash, and stays undefined when unset', () => {
      expect(envSchema.parse({}).PUBLIC_GATEWAY_URL).toBeUndefined();
      expect(
        envSchema.parse({ PUBLIC_GATEWAY_URL: 'https://gateway.example' }).PUBLIC_GATEWAY_URL
      ).toBe('https://gateway.example');
      // Trailing slashes stripped so `${PUBLIC_GATEWAY_URL}/...` never double-slashes.
      expect(
        envSchema.parse({ PUBLIC_GATEWAY_URL: 'https://gateway.example/' }).PUBLIC_GATEWAY_URL
      ).toBe('https://gateway.example');
      expect(
        envSchema.parse({ PUBLIC_GATEWAY_URL: 'https://gateway.example//' }).PUBLIC_GATEWAY_URL
      ).toBe('https://gateway.example');
    });

    it('defaults AVATAR_STORAGE_PATH to the Railway volume path when unset', () => {
      expect(envSchema.parse({}).AVATAR_STORAGE_PATH).toBe('/data/avatars');
    });

    it('honors an explicit AVATAR_STORAGE_PATH override', () => {
      expect(
        envSchema.parse({ AVATAR_STORAGE_PATH: '/home/dev/avatars' }).AVATAR_STORAGE_PATH
      ).toBe('/home/dev/avatars');
    });

    it('rejects a relative AVATAR_STORAGE_PATH', () => {
      // Storage paths feed mkdir/resolve; a relative value would land wherever
      // the process cwd happens to be — fail-fast at boot beats that.
      expect(() => envSchema.parse({ AVATAR_STORAGE_PATH: 'avatars' })).toThrow(/absolute path/);
    });

    it('strips a trailing slash from AVATAR_STORAGE_PATH', () => {
      // path.resolve() normalizes trailing slashes in child paths but not in
      // the root itself, so a trailing slash that survived into AVATAR_ROOT
      // would make the containment prefix check reject every avatar operation.
      expect(envSchema.parse({ AVATAR_STORAGE_PATH: '/foo/bar/' }).AVATAR_STORAGE_PATH).toBe(
        '/foo/bar'
      );
      expect(envSchema.parse({ AVATAR_STORAGE_PATH: '/foo/bar///' }).AVATAR_STORAGE_PATH).toBe(
        '/foo/bar'
      );
    });

    it('keeps a bare "/" AVATAR_STORAGE_PATH intact after stripping', () => {
      expect(envSchema.parse({ AVATAR_STORAGE_PATH: '/' }).AVATAR_STORAGE_PATH).toBe('/');
    });

    it('treats an empty AVATAR_STORAGE_PATH as unset (falls through to the default)', () => {
      // Blank (`AVATAR_STORAGE_PATH=`) means the default, matching the
      // optional-with-empty-semantics helpers; zod .default() alone only
      // covers undefined, so '' would otherwise fail the absolute-path check.
      expect(envSchema.parse({ AVATAR_STORAGE_PATH: '' }).AVATAR_STORAGE_PATH).toBe(
        '/data/avatars'
      );
    });

    it('normalizes DISCORD_INSTANCE_ORIGIN and rejects a non-origin value', () => {
      expect(envSchema.parse({}).DISCORD_INSTANCE_ORIGIN).toBeUndefined();
      expect(
        envSchema.parse({ DISCORD_INSTANCE_ORIGIN: '' }).DISCORD_INSTANCE_ORIGIN
      ).toBeUndefined();
      expect(
        envSchema.parse({ DISCORD_INSTANCE_ORIGIN: 'https://deck.tailnet.example:8443/' })
          .DISCORD_INSTANCE_ORIGIN
      ).toBe('https://deck.tailnet.example:8443');
      expect(() => envSchema.parse({ DISCORD_INSTANCE_ORIGIN: 'http://x.example' })).toThrow();
      expect(() => envSchema.parse({ DISCORD_INSTANCE_ORIGIN: 'https://x.example/api' })).toThrow();
    });

    it('parses RAILWAY_ENVIRONMENT_NAME when set and treats empty/unset as undefined', () => {
      expect(envSchema.parse({}).RAILWAY_ENVIRONMENT_NAME).toBeUndefined();
      expect(
        envSchema.parse({ RAILWAY_ENVIRONMENT_NAME: '' }).RAILWAY_ENVIRONMENT_NAME
      ).toBeUndefined();
      expect(
        envSchema.parse({ RAILWAY_ENVIRONMENT_NAME: 'production' }).RAILWAY_ENVIRONMENT_NAME
      ).toBe('production');
    });

    it('should transform ENABLE_HEALTH_SERVER correctly', () => {
      const enabled = envSchema.parse({ ENABLE_HEALTH_SERVER: 'true' });
      expect(enabled.ENABLE_HEALTH_SERVER).toBe(true);

      const disabled = envSchema.parse({ ENABLE_HEALTH_SERVER: 'false' });
      expect(disabled.ENABLE_HEALTH_SERVER).toBe(false);

      // Any non-'false' value is truthy
      const other = envSchema.parse({ ENABLE_HEALTH_SERVER: 'yes' });
      expect(other.ENABLE_HEALTH_SERVER).toBe(true);
    });

    it('should treat LOG_PROMPT_ASSEMBLY as an explicit opt-in', () => {
      expect(envSchema.parse({ LOG_PROMPT_ASSEMBLY: 'true' }).LOG_PROMPT_ASSEMBLY).toBe(true);
      expect(envSchema.parse({ LOG_PROMPT_ASSEMBLY: 'false' }).LOG_PROMPT_ASSEMBLY).toBe(false);
      expect(envSchema.parse({}).LOG_PROMPT_ASSEMBLY).toBe(false);
    });

    it('defaults RETENTION_AUTORUN_ENABLED to true and only the exact string "true" keeps it on', () => {
      expect(envSchema.parse({}).RETENTION_AUTORUN_ENABLED).toBe(true);
      expect(envSchema.parse({ RETENTION_AUTORUN_ENABLED: 'true' }).RETENTION_AUTORUN_ENABLED).toBe(
        true
      );
      expect(
        envSchema.parse({ RETENTION_AUTORUN_ENABLED: 'false' }).RETENTION_AUTORUN_ENABLED
      ).toBe(false);
      // A mistyped value fails toward stopping deletions, not toward running them.
      expect(
        envSchema.parse({ RETENTION_AUTORUN_ENABLED: 'False' }).RETENTION_AUTORUN_ENABLED
      ).toBe(false);
    });

    it('defaults FORGOTTEN_MEMORY_ERASE_ENABLED to false and only the exact string "true" turns it on', () => {
      expect(envSchema.parse({}).FORGOTTEN_MEMORY_ERASE_ENABLED).toBe(false);
      expect(
        envSchema.parse({ FORGOTTEN_MEMORY_ERASE_ENABLED: 'true' }).FORGOTTEN_MEMORY_ERASE_ENABLED
      ).toBe(true);
      expect(
        envSchema.parse({ FORGOTTEN_MEMORY_ERASE_ENABLED: '1' }).FORGOTTEN_MEMORY_ERASE_ENABLED
      ).toBe(false);
    });
  });

  describe('assertDeployedNodeEnv', () => {
    const deployed = createTestConfig({ RAILWAY_ENVIRONMENT_NAME: 'production' });

    it('throws when a deployed service has no NODE_ENV', () => {
      expect(() => assertDeployedNodeEnv(deployed, undefined)).toThrow(/NODE_ENV/);
      expect(() => assertDeployedNodeEnv(deployed, undefined)).toThrow(/RAILWAY_ENVIRONMENT_NAME/);
      expect(() => assertDeployedNodeEnv(deployed, undefined)).toThrow(/NODE_ENV=production/);
    });

    it('does not throw when a deployed service sets NODE_ENV', () => {
      expect(() => assertDeployedNodeEnv(deployed, 'production')).not.toThrow();
    });

    it('does not throw for a local run with no NODE_ENV', () => {
      const local = createTestConfig({ RAILWAY_ENVIRONMENT_NAME: undefined });
      expect(() => assertDeployedNodeEnv(local, undefined)).not.toThrow();
    });
  });

  describe('assertNoLocalOnlyFlagsDeployed', () => {
    it('throws when a deployed service has LOG_PROMPT_ASSEMBLY set', () => {
      const config = createTestConfig({
        RAILWAY_ENVIRONMENT_NAME: 'production',
        LOG_PROMPT_ASSEMBLY: true,
      });
      expect(() => assertNoLocalOnlyFlagsDeployed(config)).toThrow(/LOG_PROMPT_ASSEMBLY/);
    });

    it('throws when a deployed service has LOG_CONTENT_PREVIEWS set', () => {
      const config = createTestConfig({
        RAILWAY_ENVIRONMENT_NAME: 'production',
        LOG_CONTENT_PREVIEWS: true,
      });
      expect(() => assertNoLocalOnlyFlagsDeployed(config)).toThrow(/LOG_CONTENT_PREVIEWS/);
    });

    it('throws naming both flags when a deployed service has both set', () => {
      const config = createTestConfig({
        RAILWAY_ENVIRONMENT_NAME: 'production',
        LOG_PROMPT_ASSEMBLY: true,
        LOG_CONTENT_PREVIEWS: true,
      });
      expect(() => assertNoLocalOnlyFlagsDeployed(config)).toThrow(/LOG_PROMPT_ASSEMBLY/);
      expect(() => assertNoLocalOnlyFlagsDeployed(config)).toThrow(/LOG_CONTENT_PREVIEWS/);
    });

    it('does not throw when a deployed service has both flags false', () => {
      const config = createTestConfig({
        RAILWAY_ENVIRONMENT_NAME: 'production',
        LOG_PROMPT_ASSEMBLY: false,
        LOG_CONTENT_PREVIEWS: false,
      });
      expect(() => assertNoLocalOnlyFlagsDeployed(config)).not.toThrow();
    });

    it('does not throw for a local run even with both flags true', () => {
      const config = createTestConfig({
        RAILWAY_ENVIRONMENT_NAME: undefined,
        LOG_PROMPT_ASSEMBLY: true,
        LOG_CONTENT_PREVIEWS: true,
      });
      expect(() => assertNoLocalOnlyFlagsDeployed(config)).not.toThrow();
    });
  });

  describe('validateEnv', () => {
    it('should throw descriptive error on validation failure', () => {
      process.env.LOG_LEVEL = 'invalid-level';

      expect(() => validateEnv()).toThrow('Environment validation failed');
      expect(() => validateEnv()).toThrow('LOG_LEVEL');
    });

    it('should return valid config on success', () => {
      process.env.LOG_LEVEL = 'info';
      process.env.NODE_ENV = 'development';

      const config = validateEnv();

      expect(config.LOG_LEVEL).toBe('info');
      expect(config.NODE_ENV).toBe('development');
    });

    it('refuses to boot a deployed service whose NODE_ENV is unset', () => {
      process.env.RAILWAY_ENVIRONMENT_NAME = 'production';
      delete process.env.NODE_ENV;

      expect(() => validateEnv()).toThrow(/RAILWAY_ENVIRONMENT_NAME/);
      // A plain Error thrown inside `validateEnv`'s try is rethrown unchanged,
      // not re-wrapped by the ZodError branch.
      expect(() => validateEnv()).not.toThrow(/Environment validation failed/);
    });

    it('rejects a blank NODE_ENV on a deployed service through the schema, before the deployed check runs', () => {
      process.env.RAILWAY_ENVIRONMENT_NAME = 'production';
      process.env.NODE_ENV = '';

      expect(() => validateEnv()).toThrow(/Environment validation failed/);
      expect(() => validateEnv()).toThrow(/NODE_ENV/);
    });

    it('refuses to boot a deployed service with LOG_CONTENT_PREVIEWS set', () => {
      process.env.RAILWAY_ENVIRONMENT_NAME = 'production';
      process.env.NODE_ENV = 'production';
      process.env.LOG_CONTENT_PREVIEWS = 'true';

      expect(() => validateEnv()).toThrow(/LOG_CONTENT_PREVIEWS/);
    });
  });
});
