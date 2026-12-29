/**
 * Sync Tables Configuration Tests
 *
 * These tests verify the FK-ordering constraints in SYNC_TABLE_ORDER.
 * Critical: Tables must be synced in an order that respects foreign key constraints,
 * otherwise inserts will fail with FK constraint violations.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  SYNC_CONFIG,
  SYNC_TABLE_ORDER,
  EXCLUDED_TABLES,
  resolveTombstoneTimestampColumn,
  type SyncTableName,
} from './syncTables.js';

/**
 * Every DB table (Prisma model) must be a DELIBERATE sync decision — in
 * SYNC_CONFIG (synced) or EXCLUDED_TABLES (explicitly not, with a reason).
 * A new table that's in neither silently doesn't sync: exactly the class that
 * broke prod db-sync when the alias-tier tables landed unclassified. Fails at
 * authoring time so the classification can't be forgotten. Parsing
 * schema.prisma (not the Prisma client) keeps this a pure unit test.
 */
/**
 * Extract table names (@@map or model name) from Prisma schema text.
 *
 * Assumes each model's closing brace is unindented on its own line (true for
 * standard `prisma format` output). Guards against silent under-counting by
 * comparing all line-start `model <Name> {` declarations against parsed blocks
 * and throwing with the missed model name(s) if any model fails to parse (e.g.
 * indented/single-line closing braces or a model swallowed by the prior one).
 */
function parseSchemaTableNames(schema: string): string[] {
  const declaredModels = [...schema.matchAll(/^[ \t]*model\s+(\w+)\s*\{/gm)].map(m => m[1]);
  const tables: string[] = [];
  const parsedModels = new Set<string>();
  for (const block of schema.matchAll(/^[ \t]*model\s+(\w+)\s*\{([\s\S]*?)\n\}/gm)) {
    parsedModels.add(block[1]);
    const mapped = block[2].match(/@@map\("([^"]+)"\)/);
    tables.push(mapped ? mapped[1] : block[1]);
  }
  const missedModels = declaredModels.filter(name => !parsedModels.has(name));
  if (missedModels.length > 0) {
    throw new Error(
      `Failed to parse Prisma model block(s) from schema.prisma: ${missedModels.join(', ')} — ` +
        `check closing brace formatting (expected unindented '}' on its own line).`
    );
  }
  return tables;
}

function schemaTableNames(): string[] {
  const here = dirname(fileURLToPath(import.meta.url));
  // config → sync → services → src → api-gateway → services → repo root
  const schema = readFileSync(
    join(here, '..', '..', '..', '..', '..', '..', 'prisma', 'schema.prisma'),
    'utf-8'
  );
  return parseSchemaTableNames(schema);
}

describe('syncTables Configuration', () => {
  describe('parseSchemaTableNames guard', () => {
    it('parses unmapped and @@map Prisma models', () => {
      const schema = `
model Widget {
  id String @id
}

model UserProfile {
  id String @id
  @@map("user_profiles")
}
`;
      expect(parseSchemaTableNames(schema)).toEqual(['Widget', 'user_profiles']);
    });

    it('throws naming a model whose closing brace is indented', () => {
      const schema = `
model IndentedClose {
  id String @id
  }
`;
      expect(() => parseSchemaTableNames(schema)).toThrow(/IndentedClose/);
    });

    it('throws naming a following model swallowed by an indented closing brace', () => {
      const schema = `
model IndentedClose {
  id String @id
  }

model NormalModel {
  id String @id
}
`;
      expect(() => parseSchemaTableNames(schema)).toThrow(/NormalModel/);
    });

    it('ignores commented-out model declarations', () => {
      const schema = `
// model CommentedOut {
model RealModel {
  id String @id
}
`;
      expect(parseSchemaTableNames(schema)).toEqual(['RealModel']);
    });
  });

  describe('schema.prisma completeness (every table is a deliberate sync decision)', () => {
    it('classifies every Prisma model table into SYNC_CONFIG or EXCLUDED_TABLES', () => {
      const classified = new Set([...Object.keys(SYNC_CONFIG), ...Object.keys(EXCLUDED_TABLES)]);
      const unclassified = schemaTableNames().filter(t => !classified.has(t));
      expect(
        unclassified,
        `These schema.prisma tables are in NEITHER SYNC_CONFIG nor EXCLUDED_TABLES, ` +
          `so db-sync silently skips them. Add each to SYNC_CONFIG (+ SYNC_TABLE_ORDER) ` +
          `if it should sync, or to EXCLUDED_TABLES with a reason if it shouldn't: ` +
          unclassified.join(', ')
      ).toEqual([]);
    });

    it('has no EXCLUDED_TABLES / SYNC_CONFIG entry that no longer maps to a real table', () => {
      const realTables = new Set(schemaTableNames());
      const stale = [...Object.keys(SYNC_CONFIG), ...Object.keys(EXCLUDED_TABLES)].filter(
        t => !realTables.has(t)
      );
      expect(
        stale,
        `These sync-config entries reference tables not in schema.prisma (renamed/dropped?): ` +
          stale.join(', ')
      ).toEqual([]);
    });

    it('never lists a table in BOTH SYNC_CONFIG and EXCLUDED_TABLES', () => {
      const both = Object.keys(SYNC_CONFIG).filter(t => t in EXCLUDED_TABLES);
      expect(both, `Tables in both synced and excluded lists: ${both.join(', ')}`).toEqual([]);
    });
  });

  describe('SYNC_TABLE_ORDER completeness', () => {
    it('should include all tables from SYNC_CONFIG', () => {
      const configTables = Object.keys(SYNC_CONFIG) as SyncTableName[];
      const orderTables = new Set(SYNC_TABLE_ORDER);

      // Every table in SYNC_CONFIG must be in SYNC_TABLE_ORDER
      for (const table of configTables) {
        expect(
          orderTables.has(table),
          `Table "${table}" is in SYNC_CONFIG but missing from SYNC_TABLE_ORDER`
        ).toBe(true);
      }
    });

    it('should not have duplicate tables', () => {
      const seen = new Set<string>();
      const duplicates: string[] = [];

      for (const table of SYNC_TABLE_ORDER) {
        if (seen.has(table)) {
          duplicates.push(table);
        }
        seen.add(table);
      }

      expect(duplicates, `Duplicate tables found: ${duplicates.join(', ')}`).toHaveLength(0);
    });

    it('should not include tables that are not in SYNC_CONFIG', () => {
      const configTables = new Set(Object.keys(SYNC_CONFIG));

      for (const table of SYNC_TABLE_ORDER) {
        expect(
          configTables.has(table),
          `Table "${table}" is in SYNC_TABLE_ORDER but not in SYNC_CONFIG`
        ).toBe(true);
      }
    });

    it('should have the same number of tables as SYNC_CONFIG', () => {
      expect(SYNC_TABLE_ORDER.length).toBe(Object.keys(SYNC_CONFIG).length);
    });
  });

  describe('SYNC_TABLE_ORDER foreign key ordering', () => {
    /**
     * Helper to get the index of a table in SYNC_TABLE_ORDER
     */
    function getTableIndex(table: SyncTableName): number {
      const index = SYNC_TABLE_ORDER.indexOf(table);
      expect(index, `Table "${table}" not found in SYNC_TABLE_ORDER`).toBeGreaterThanOrEqual(0);
      return index;
    }

    /**
     * Assert that parent table comes before child table in sync order
     */
    function assertParentBeforeChild(
      parent: SyncTableName,
      child: SyncTableName,
      fkColumn: string
    ): void {
      const parentIndex = getTableIndex(parent);
      const childIndex = getTableIndex(child);

      expect(
        parentIndex,
        `FK constraint violation: "${parent}" must be synced before "${child}" ` +
          `(${child}.${fkColumn} references ${parent}.id)`
      ).toBeLessThan(childIndex);
    }

    // Circular FK dependency between users and personas:
    // - users.default_persona_id -> personas.id (NULLABLE - deferred to pass 2)
    // - personas.owner_id -> users.id (NOT NULL - cannot be deferred)
    //
    // Solution: users synced BEFORE personas with default_persona_id set to NULL (pass 1),
    // then default_persona_id updated after personas exist (pass 2).
    // This test verifies personas.owner_id FK is satisfied (users first).
    it('should sync users before personas (personas.owner_id FK - NOT NULL)', () => {
      assertParentBeforeChild('users', 'personas', 'owner_id');
    });

    // Same circular-FK pattern for users.default_llm_config_id -> llm_configs.id:
    // - NULLABLE FK, deferred to pass 2
    // - llm_configs.owner_id -> users.id is NOT NULL (forces users-first ordering)
    // The users-before-llm_configs assertion below is the load-bearing check.

    // personalities.system_prompt_id -> system_prompts.id
    it('should sync system_prompts before personalities (personalities.system_prompt_id FK)', () => {
      assertParentBeforeChild('system_prompts', 'personalities', 'system_prompt_id');
    });

    // personalities.owner_id -> users.id (NOT NULL)
    it('should sync users before personalities (personalities.owner_id FK)', () => {
      assertParentBeforeChild('users', 'personalities', 'owner_id');
    });

    // llm_configs.owner_id -> users.id (NOT NULL)
    it('should sync users before llm_configs (llm_configs.owner_id FK)', () => {
      assertParentBeforeChild('users', 'llm_configs', 'owner_id');
    });

    // tts_configs.owner_id -> users.id (NOT NULL); mirrors llm_configs FK ordering
    it('should sync users before tts_configs (tts_configs.owner_id FK)', () => {
      assertParentBeforeChild('users', 'tts_configs', 'owner_id');
    });

    // NOTE: personality_default_configs moved to EXCLUDED_TABLES (settings, not raw data)

    // personality_owners.personality_id -> personalities.id
    it('should sync personalities before personality_owners', () => {
      assertParentBeforeChild('personalities', 'personality_owners', 'personality_id');
    });

    // personality_owners.user_id -> users.id
    it('should sync users before personality_owners', () => {
      assertParentBeforeChild('users', 'personality_owners', 'user_id');
    });

    // personality_aliases.personality_id -> personalities.id
    it('should sync personalities before personality_aliases', () => {
      assertParentBeforeChild('personalities', 'personality_aliases', 'personality_id');
    });

    // user_personality_configs has multiple FKs
    it('should sync users before user_personality_configs', () => {
      assertParentBeforeChild('users', 'user_personality_configs', 'user_id');
    });

    it('should sync personalities before user_personality_configs', () => {
      assertParentBeforeChild('personalities', 'user_personality_configs', 'personality_id');
    });

    it('should sync personas before user_personality_configs', () => {
      assertParentBeforeChild('personas', 'user_personality_configs', 'persona_id');
    });

    it('should sync llm_configs before user_personality_configs', () => {
      assertParentBeforeChild('llm_configs', 'user_personality_configs', 'llm_config_id');
    });

    it('should sync tts_configs before user_personality_configs', () => {
      assertParentBeforeChild('tts_configs', 'user_personality_configs', 'tts_config_id');
    });

    // conversation_history.persona_id -> personas.id
    it('should sync personas before conversation_history', () => {
      assertParentBeforeChild('personas', 'conversation_history', 'persona_id');
    });

    // conversation_history.personality_id -> personalities.id
    it('should sync personalities before conversation_history', () => {
      assertParentBeforeChild('personalities', 'conversation_history', 'personality_id');
    });

    // NOTE: activated_channels intentionally NOT synced (different bot instances per environment)

    // memories.persona_id -> personas.id
    it('should sync personas before memories', () => {
      assertParentBeforeChild('personas', 'memories', 'persona_id');
    });

    // memories.personality_id -> personalities.id
    it('should sync personalities before memories', () => {
      assertParentBeforeChild('personalities', 'memories', 'personality_id');
    });

    // shapes_persona_mappings.persona_id -> personas.id
    it('should sync personas before shapes_persona_mappings', () => {
      assertParentBeforeChild('personas', 'shapes_persona_mappings', 'persona_id');
    });

    // shapes_persona_mappings.mapped_by -> users.id
    it('should sync users before shapes_persona_mappings', () => {
      assertParentBeforeChild('users', 'shapes_persona_mappings', 'mapped_by');
    });
  });

  describe('SYNC_CONFIG structure', () => {
    it('should have valid primary key configuration for all tables', () => {
      for (const [tableName, config] of Object.entries(SYNC_CONFIG)) {
        expect(config.pk, `Table "${tableName}" must have a pk field`).toBeDefined();

        // pk should be string or array of strings
        if (typeof config.pk === 'string') {
          expect(
            config.pk.length,
            `Table "${tableName}" pk string cannot be empty`
          ).toBeGreaterThan(0);
        } else {
          expect(Array.isArray(config.pk), `Table "${tableName}" pk must be string or array`).toBe(
            true
          );
          expect(config.pk.length, `Table "${tableName}" pk array cannot be empty`).toBeGreaterThan(
            0
          );
        }
      }
    });

    it('should have uuidColumns array for all tables', () => {
      for (const [tableName, config] of Object.entries(SYNC_CONFIG)) {
        expect(
          Array.isArray(config.uuidColumns),
          `Table "${tableName}" must have uuidColumns array`
        ).toBe(true);
      }
    });

    it('should have timestampColumns array for all tables', () => {
      for (const [tableName, config] of Object.entries(SYNC_CONFIG)) {
        expect(
          Array.isArray(config.timestampColumns),
          `Table "${tableName}" must have timestampColumns array`
        ).toBe(true);
      }
    });

    it('should have at least createdAt or updatedAt for timestamp comparison', () => {
      for (const [tableName, config] of Object.entries(SYNC_CONFIG)) {
        const hasTimestamp = config.createdAt !== undefined || config.updatedAt !== undefined;
        expect(
          hasTimestamp,
          `Table "${tableName}" must have createdAt or updatedAt for timestamp comparison`
        ).toBe(true);
      }
    });
  });

  describe('Circular FK columns (Ouroboros Insert pattern)', () => {
    it('should include users.default_persona_id and users.default_llm_config_id in uuidColumns', () => {
      // These columns are circular FKs: users.default_persona_id → personas.id
      // and users.default_llm_config_id → llm_configs.id, with personas.owner_id
      // and llm_configs.owner_id both pointing back to users.id (all NOT NULL).
      // Sync relies on `SET CONSTRAINTS <named list> DEFERRED` inside the flush
      // transaction to accept real values in a single pass; uuidColumns still
      // matters for ::uuid casting at INSERT time.
      const usersConfig = SYNC_CONFIG.users;
      expect(usersConfig.uuidColumns).toContain('default_persona_id');
      expect(usersConfig.uuidColumns).toContain('default_llm_config_id');
    });

    it('should not exclude the circular-FK columns from sync', () => {
      // Pre-Phase-5b these were in excludeColumns, which orphaned mirrored
      // users on dev (the referenced persona synced, but the FK on the
      // user row was wiped). The Ouroboros pattern keeps the invariant
      // "user with owned personas has a default persona" intact across envs.
      const usersConfig = SYNC_CONFIG.users;
      const excluded = usersConfig.excludeColumns ?? [];
      expect(excluded).not.toContain('default_persona_id');
      expect(excluded).not.toContain('default_llm_config_id');
    });

    it('should not exclude user_personality_configs preference columns', () => {
      // Same invariant for per-character overrides. personas and llm_configs
      // sync before user_personality_configs (per SYNC_TABLE_ORDER), so these
      // FKs are not circular — direct sync. Previously excluded blanket-
      // style, which wiped per-character overrides for mirrored users on
      // dev. (focus_mode_enabled column was dropped in migration
      // 20260216004720 — data moved to config_overrides JSONB.)
      const upcConfig = SYNC_CONFIG.user_personality_configs;
      const excluded = upcConfig.excludeColumns ?? [];
      expect(excluded).not.toContain('persona_id');
      expect(excluded).not.toContain('llm_config_id');
      expect(excluded).not.toContain('focus_mode_enabled');
    });
  });

  describe('Excluded columns (not synced between environments)', () => {
    it('has no excluded columns on llm_configs (legacy default flags dropped)', () => {
      // The is_default/is_free_default columns were retired — default-ness
      // lives on the AdminSettings pointers, which are env-specific and
      // excluded from sync at the table level.
      const llmConfigsConfig = SYNC_CONFIG.llm_configs;
      expect(llmConfigsConfig.excludeColumns).toBeUndefined();
    });

    it('should exclude is_default and is_free_default from tts_configs sync', () => {
      // Mirrors llm_configs — singleton flags are environment-specific
      const ttsConfigsConfig = SYNC_CONFIG.tts_configs;
      expect(ttsConfigsConfig.excludeColumns).toBeDefined();
      expect(ttsConfigsConfig.excludeColumns).toContain('is_default');
      expect(ttsConfigsConfig.excludeColumns).toContain('is_free_default');
    });

    it('should have excludeColumns as array or undefined for all tables', () => {
      for (const [tableName, config] of Object.entries(SYNC_CONFIG)) {
        if (config.excludeColumns !== undefined) {
          expect(
            Array.isArray(config.excludeColumns),
            `Table "${tableName}" excludeColumns must be an array`
          ).toBe(true);
        }
      }
    });

    it('should not exclude primary key columns', () => {
      // Excluding a PK would break sync logic
      for (const [tableName, config] of Object.entries(SYNC_CONFIG)) {
        const excludeCols = config.excludeColumns ?? [];
        const pkCols = typeof config.pk === 'string' ? [config.pk] : config.pk;

        for (const pkCol of pkCols) {
          expect(
            excludeCols,
            `Table "${tableName}" cannot exclude primary key column "${pkCol}"`
          ).not.toContain(pkCol);
        }
      }
    });
  });

  describe('tombstone timestamp configuration', () => {
    it('opts conversation_history and memories into updated_at for backdated re-imports', () => {
      expect(resolveTombstoneTimestampColumn(SYNC_CONFIG.conversation_history)).toBe('updated_at');
      expect(resolveTombstoneTimestampColumn(SYNC_CONFIG.memories)).toBe('updated_at');
    });

    it('resolves every other synced table to its createdAt column by default', () => {
      const updatedAtOptIns = new Set<SyncTableName>(['conversation_history', 'memories']);
      for (const [tableName, config] of Object.entries(SYNC_CONFIG) as [
        SyncTableName,
        (typeof SYNC_CONFIG)[SyncTableName],
      ][]) {
        if (updatedAtOptIns.has(tableName)) {
          continue;
        }
        expect(config.createdAt, `Table "${tableName}" must define createdAt`).toBeDefined();
        expect(
          resolveTombstoneTimestampColumn(config),
          `Table "${tableName}" should compare tombstones against its createdAt column`
        ).toBe(config.createdAt);
      }
    });

    it('resolves a valid, non-excluded timestamp column for every synced table', () => {
      for (const [tableName, config] of Object.entries(SYNC_CONFIG)) {
        const col = resolveTombstoneTimestampColumn(config);
        expect(col, `Table "${tableName}" must resolve a tombstone timestamp column`).toBeDefined();
        expect(
          config.timestampColumns,
          `Table "${tableName}" tombstone column "${col}" must be in timestampColumns`
        ).toContain(col);
        expect(
          config.excludeColumns ?? [],
          `Table "${tableName}" tombstone column "${col}" must not be excluded`
        ).not.toContain(col);
      }
    });
  });
});
