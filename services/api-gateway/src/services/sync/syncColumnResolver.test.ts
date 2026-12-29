import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { TableSyncConfig } from './config/syncTables.js';

const mockWarn = vi.hoisted(() => vi.fn());

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      info: vi.fn(),
      debug: vi.fn(),
      warn: mockWarn,
      error: vi.fn(),
    }),
  };
});

import {
  introspectSchemaColumns,
  introspectSyncSchemas,
  loadSkewSchemas,
  resolveSkewedTableColumns,
  resolveTableSyncColumns,
  type SyncSchemaColumns,
} from './syncColumnResolver.js';

const clientWithRows = (rows: { table_name: string; column_name: string }[]) =>
  ({
    $queryRaw: vi.fn().mockResolvedValue(rows),
  }) as unknown as PrismaClient;

const schemasFrom = (
  dev: Record<string, readonly string[]>,
  prod: Record<string, readonly string[]>
): SyncSchemaColumns => ({
  dev: new Map(Object.entries(dev).map(([table, cols]) => [table, new Set(cols)])),
  prod: new Map(Object.entries(prod).map(([table, cols]) => [table, new Set(cols)])),
});

const baseConfig: TableSyncConfig = {
  pk: 'id',
  uuidColumns: ['id'],
  timestampColumns: ['updated_at'],
  updatedAt: 'updated_at',
};

describe('syncColumnResolver', () => {
  beforeEach(() => {
    mockWarn.mockClear();
  });

  describe('introspectSchemaColumns / introspectSyncSchemas / loadSkewSchemas', () => {
    it('groups table columns from a single information_schema query per client', async () => {
      const devClient = clientWithRows([
        { table_name: 'users', column_name: 'id' },
        { table_name: 'users', column_name: 'username' },
        { table_name: 'system_prompts', column_name: 'id' },
      ]);
      const prodClient = clientWithRows([{ table_name: 'users', column_name: 'id' }]);

      const single = await introspectSchemaColumns(devClient);
      expect(single.get('users')).toEqual(new Set(['id', 'username']));
      expect(single.get('system_prompts')).toEqual(new Set(['id']));
      expect(devClient.$queryRaw).toHaveBeenCalledTimes(1);

      const pair = await introspectSyncSchemas(devClient, prodClient);
      expect(pair.dev.get('users')).toEqual(new Set(['id', 'username']));
      expect(pair.prod.get('users')).toEqual(new Set(['id']));
      expect(prodClient.$queryRaw).toHaveBeenCalledTimes(1);
    });

    it('skips introspection when skewed is false', async () => {
      const devClient = clientWithRows([]);
      const prodClient = clientWithRows([]);

      const result = await loadSkewSchemas(devClient, prodClient, false);
      expect(result).toBeUndefined();
      expect(devClient.$queryRaw).not.toHaveBeenCalled();
      expect(prodClient.$queryRaw).not.toHaveBeenCalled();
    });
  });

  describe('resolveTableSyncColumns', () => {
    it('returns kind=all when both sides have identical columns', () => {
      const schemas = schemasFrom(
        { system_prompts: ['id', 'name', 'content', 'updated_at'] },
        { system_prompts: ['id', 'name', 'content', 'updated_at'] }
      );
      expect(resolveTableSyncColumns('system_prompts', baseConfig, schemas)).toEqual({
        kind: 'all',
      });
      expect(mockWarn).not.toHaveBeenCalled();
    });

    it('intersects differing columns from both sides and warns honestly once', () => {
      const schemas = schemasFrom(
        { system_prompts: ['id', 'name', 'updated_at', 'dev_only'] },
        { system_prompts: ['id', 'name', 'updated_at', 'prod_only'] }
      );
      const resolution = resolveTableSyncColumns('system_prompts', baseConfig, schemas);

      expect(resolution.kind).toBe('columns');
      if (resolution.kind !== 'columns') {
        return;
      }
      expect(resolution.columns).toEqual(['id', 'name', 'updated_at']);
      expect(resolution.warning).toContain('system_prompts');
      expect(resolution.warning).toContain('dev_only, prod_only');
      expect(resolution.warning).toContain('not copied later by themselves');
      expect(mockWarn).toHaveBeenCalledTimes(1);
    });

    it('omits excludeColumns from skipped list and emits no warning when only excluded columns differ', () => {
      const configWithExclude: TableSyncConfig = {
        ...baseConfig,
        excludeColumns: ['local_flag'],
      };
      const excludedOnly = schemasFrom(
        { tts_configs: ['id', 'name', 'updated_at', 'local_flag'] },
        { tts_configs: ['id', 'name', 'updated_at'] }
      );
      expect(resolveTableSyncColumns('tts_configs', configWithExclude, excludedOnly)).toEqual({
        kind: 'columns',
        columns: ['id', 'name', 'updated_at'],
      });
      expect(mockWarn).not.toHaveBeenCalled();

      const mixed = schemasFrom(
        { tts_configs: ['id', 'name', 'updated_at', 'local_flag', 'extra_col'] },
        { tts_configs: ['id', 'name', 'updated_at'] }
      );
      const resolution = resolveTableSyncColumns('tts_configs', configWithExclude, mixed);
      expect(resolution.kind).toBe('columns');
      if (resolution.kind !== 'columns') {
        return;
      }
      expect(resolution.warning).toContain('extra_col');
      expect(resolution.warning).not.toContain('local_flag');
      expect(mockWarn).toHaveBeenCalledTimes(1);
    });

    it('throws naming table and column when a single primary-key column is skewed', () => {
      const schemas = schemasFrom(
        { system_prompts: ['id', 'name', 'updated_at'] },
        { system_prompts: ['name', 'updated_at'] }
      );
      expect(() => resolveTableSyncColumns('system_prompts', baseConfig, schemas)).toThrow(
        /system_prompts.*id/
      );
    });

    it('throws naming table and column when a composite primary-key column is skewed', () => {
      const compositeConfig: TableSyncConfig = {
        pk: ['personality_id', 'user_id'],
        uuidColumns: ['personality_id', 'user_id'],
        timestampColumns: ['created_at'],
        createdAt: 'created_at',
      };
      const schemas = schemasFrom(
        { personality_owners: ['personality_id', 'user_id', 'created_at'] },
        { personality_owners: ['personality_id', 'created_at'] }
      );
      expect(() => resolveTableSyncColumns('personality_owners', compositeConfig, schemas)).toThrow(
        /personality_owners.*user_id/
      );
    });

    it('throws naming table and column when updatedAt timestamp column is skewed', () => {
      const schemas = schemasFrom(
        { system_prompts: ['id', 'name', 'updated_at'] },
        { system_prompts: ['id', 'name'] }
      );
      expect(() => resolveTableSyncColumns('system_prompts', baseConfig, schemas)).toThrow(
        /system_prompts.*updated_at/
      );
    });

    it('throws naming table and column when createdAt-only timestamp column is skewed', () => {
      const createdOnlyConfig: TableSyncConfig = {
        pk: 'id',
        uuidColumns: ['id'],
        timestampColumns: ['created_at'],
        createdAt: 'created_at',
      };
      const schemas = schemasFrom(
        { personality_aliases: ['id', 'alias', 'created_at'] },
        { personality_aliases: ['id', 'alias'] }
      );
      expect(() =>
        resolveTableSyncColumns('personality_aliases', createdOnlyConfig, schemas)
      ).toThrow(/personality_aliases.*created_at/);
    });

    it('throws naming created_at when a default-tombstone table with both timestamps is missing created_at on one side', () => {
      const dualTimestampConfig: TableSyncConfig = {
        pk: 'id',
        uuidColumns: ['id'],
        timestampColumns: ['created_at', 'updated_at'],
        createdAt: 'created_at',
        updatedAt: 'updated_at',
      };
      const schemas = schemasFrom(
        { users: ['id', 'username', 'created_at', 'updated_at'] },
        { users: ['id', 'username', 'updated_at'] }
      );
      expect(() => resolveTableSyncColumns('users', dualTimestampConfig, schemas)).toThrow(
        /users.*created_at/
      );
    });

    it('validates updated_at (and allows missing created_at) when tombstoneCompareField is updatedAt', () => {
      const updatedAtTombstoneConfig: TableSyncConfig = {
        pk: 'id',
        uuidColumns: ['id'],
        timestampColumns: ['created_at', 'updated_at'],
        createdAt: 'created_at',
        updatedAt: 'updated_at',
        tombstoneCompareField: 'updatedAt',
      };
      const missingUpdated = schemasFrom(
        { conversation_history: ['id', 'content', 'created_at', 'updated_at'] },
        { conversation_history: ['id', 'content', 'created_at'] }
      );
      expect(() =>
        resolveTableSyncColumns('conversation_history', updatedAtTombstoneConfig, missingUpdated)
      ).toThrow(/conversation_history.*updated_at/);

      const missingCreatedOnly = schemasFrom(
        { conversation_history: ['id', 'content', 'created_at', 'updated_at'] },
        { conversation_history: ['id', 'content', 'updated_at'] }
      );
      const resolution = resolveTableSyncColumns(
        'conversation_history',
        updatedAtTombstoneConfig,
        missingCreatedOnly
      );
      expect(resolution.kind).toBe('columns');
      if (resolution.kind === 'columns') {
        expect(resolution.columns).toEqual(['id', 'content', 'updated_at']);
      }
    });

    it.each([
      ['dev', {}, { shapes_persona_mappings: ['id', 'persona_id'] }],
      ['prod', { shapes_persona_mappings: ['id', 'persona_id'] }, {}],
    ] as const)('skips a table missing only on %s with one warning', (missingSide, dev, prod) => {
      const schemas = schemasFrom(dev, prod);
      const warnings: string[] = [];
      const plan = resolveSkewedTableColumns(
        'shapes_persona_mappings',
        baseConfig,
        schemas,
        warnings
      );

      expect(plan).toEqual({ skip: true });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('shapes_persona_mappings');
      expect(warnings[0]).toContain(`missing on ${missingSide}`);
      expect(mockWarn).toHaveBeenCalledTimes(1);
    });

    it('falls back to kind=all with a warning when a table has no columns on either side', () => {
      const schemas = schemasFrom({}, {});
      const resolution = resolveTableSyncColumns('system_prompts', baseConfig, schemas);

      expect(resolution).toEqual({
        kind: 'all',
        warning:
          'system_prompts: schema introspection returned no columns on either side — keeping SELECT *',
      });
      expect(mockWarn).toHaveBeenCalledTimes(1);

      const warnings: string[] = [];
      const plan = resolveSkewedTableColumns('system_prompts', baseConfig, schemas, warnings);
      expect(plan).toEqual({ skip: false });
      expect(warnings).toEqual([
        'system_prompts: schema introspection returned no columns on either side — keeping SELECT *',
      ]);
    });
  });
});
