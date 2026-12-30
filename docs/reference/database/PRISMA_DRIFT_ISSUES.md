# Prisma Schema Drift Issues

This document tracks known cases where the database state intentionally differs from what Prisma can represent in `schema.prisma`. When running `prisma migrate dev --create-only`, Prisma may generate DROP statements for these items - **do not apply those drops**.

## Quick Reference: Scripts

```bash
# Check migration status (applied, pending, failed)
pnpm ops db:status
pnpm ops db:status --env dev    # Railway development
pnpm ops db:status --env prod   # Railway production

# Run migrations
pnpm ops db:migrate             # Local (interactive)
pnpm ops db:migrate --env dev   # Railway dev
pnpm ops db:migrate --env prod --force  # Railway prod (requires --force)

# Inspect current database state (tables, indexes, migrations)
pnpm ops db:inspect

# Inspect specific table
pnpm ops db:inspect --table memories

# Create a migration with automatic drift sanitization
pnpm ops db:safe-migrate

# Check for checksum drift (modified migration files)
pnpm ops db:check-drift

# Fix checksum drift
pnpm ops db:fix-drift <migration_name>
```

## Background

Prisma uses the schema as the source of truth. When it detects database objects that aren't in the schema, it considers this "drift" and generates migrations to remove them. However, some PostgreSQL features cannot be represented in Prisma's schema language.

## Known Drift Issues

### 1. pgvector IVFFlat Index (idx_memories_embedding)

**Table:** `memories`
**Index:** `idx_memories_embedding`
**Type:** IVFFlat (Inverted File with Flat compression)

```sql
CREATE INDEX "idx_memories_embedding" ON "memories"
USING ivfflat ("embedding" vector_cosine_ops) WITH (lists = 50);
```

**Why IVFFlat instead of HNSW:**

- HNSW has higher memory consumption during index building
- IVFFlat is more memory-efficient for our dataset size
- Both provide approximate nearest neighbor search

**Why Prisma can't represent it:**

- The `embedding` column uses `Unsupported("vector")` type
- Prisma's index support for `Unsupported` types is limited
- Until Prisma adds first-class pgvector support, this index must be managed manually

**If accidentally dropped:**

- Vector similarity search will fall back to sequential scan (extremely slow)
- Rebuild with: `CREATE INDEX "idx_memories_embedding" ON "memories" USING ivfflat ("embedding" vector_cosine_ops) WITH (lists = 50);`

### 1b. pgvector IVFFlat Index (idx_memory_facts_embedding)

**Table:** `memory_facts`
**Index:** `idx_memory_facts_embedding`
**Type:** IVFFlat — same design as `idx_memories_embedding` above (memory Phase 2 fact retrieval)

```sql
CREATE INDEX "idx_memory_facts_embedding" ON "memory_facts"
USING ivfflat ("embedding" vector_cosine_ops) WITH (lists = 50);
```

Everything from section 1 applies verbatim: Prisma can't represent an index on
an `Unsupported("vector")` column, the migration hand-ALTERs the column to
`vector(384)` first (Prisma emits it dimensionless, which ivfflat rejects), and
an accidental drop degrades fact similarity search to sequential scans.
Registered in all three protected-index registries (`prisma/drift-ignore.json`,
`check-migration-safety.ts`, `inspect-database.ts`).

### 1c. Partial Index for the NULL-vector sweep (idx_memories_null_embedding)

**Table:** `memories`
**Index:** `idx_memories_null_embedding`
**Type:** Partial B-tree

```sql
CREATE INDEX "idx_memories_null_embedding" ON "memories" ("created_at")
  WHERE embedding IS NULL AND visibility = 'normal';
```

**Purpose:** backs the `NullVectorReembedder` hourly self-healing sweep
(`SELECT ... WHERE embedding IS NULL AND visibility = 'normal' ORDER BY created_at LIMIT 50`).
The generic visibility index is non-selective ('normal' dominates), so without
this the sweep scans all live rows every hour. The partial index stays tiny —
only broken rows qualify.

**Why Prisma can't represent it:** partial indexes (WHERE clauses) are not
expressible in the Prisma schema. Protected by an `ignorePatterns` entry in
`prisma/drift-ignore.json` (DROP suppression only — recreation is cheap, so no
`protectedIndexes` entry).

### 2. Partial Index on chunk_group_id (memories_chunk_group_id_idx)

**Table:** `memories`
**Index:** `memories_chunk_group_id_idx`
**Type:** Partial B-tree index

```sql
CREATE INDEX "memories_chunk_group_id_idx" ON "memories"("chunk_group_id")
WHERE "chunk_group_id" IS NOT NULL;
```

**Why Prisma can't represent it:**

- Prisma's `@@index` directive doesn't support `WHERE` clauses for partial indexes
- The schema declares `@@index([chunkGroupId])` which would create a full index
- We manually created a partial index to save space (most memories aren't chunked)
- Prisma sees the partial index as "not matching" the schema and tries to "fix" it

**What happens without the fix:**

- Prisma generates `CREATE INDEX memories_chunk_group_id_idx` (without WHERE clause)
- This fails with "relation already exists" because the partial index has the same name
- Or if dropped first, creates an unnecessarily large index

**If accidentally modified:**

```sql
-- Drop the wrong index and recreate properly
DROP INDEX IF EXISTS "memories_chunk_group_id_idx";
CREATE INDEX "memories_chunk_group_id_idx" ON "memories"("chunk_group_id")
WHERE "chunk_group_id" IS NOT NULL;
```

### 3. GIN Index on JSONB (DROPPED — unused)

**Status:** Index dropped; `message_metadata` has no GIN index.

The `conversation_history.message_metadata` GIN index was dropped (migration
`20260630223919_drop_unused_message_metadata_gin_index`) because nothing queries
the JSONB by containment — it was pure write-overhead on the hot persist path.
`prisma/schema.prisma` documents the deliberate absence:

```prisma
// No GIN index on messageMetadata: nothing queries it by JSONB containment.
```

If a containment query is added later, reintroduce the index with
`@@index([messageMetadata], type: Gin)` (Prisma 6+ supports GIN natively) — but
only alongside the read that justifies it.

## Recommended Workflow

### Creating New Migrations (Preferred Method)

Use the safe migration script which automatically sanitizes drift patterns:

```bash
pnpm ops db:safe-migrate
```

This script:

1. Runs `prisma migrate dev --create-only`
2. Scans the generated SQL for known drift patterns
3. Removes dangerous DROP/CREATE statements automatically
4. Reports what was sanitized
5. Shows you the final migration for review

### Manual Migration Creation

If you need to run Prisma directly:

1. **Inspect current state first:**

   ```bash
   pnpm ops db:inspect
   ```

2. **Create the migration:**

   ```bash
   npx prisma migrate dev --create-only --name <name>
   ```

3. **Review the generated SQL** - Look for:
   - `DROP INDEX "idx_memories_embedding"` - REMOVE THIS
   - `DROP INDEX "memories_chunk_group_id_idx"` - REMOVE THIS
   - `CREATE INDEX "memories_chunk_group_id_idx"` without WHERE clause - REMOVE THIS

4. **Apply the sanitized migration:**
   ```bash
   npx prisma migrate dev
   ```

### Handling Failed Migrations

If a migration fails mid-way:

```bash
# Check migration status
npx prisma migrate status

# Mark as rolled back (if you cleaned up manually)
npx prisma migrate resolve --rolled-back "<migration_name>"

# Or mark as applied (if it actually succeeded)
npx prisma migrate resolve --applied "<migration_name>"
```

### Recovering Protected Indexes

If critical indexes were accidentally dropped:

```bash
# Connect to database and recreate. SQL must match prisma/drift-ignore.json
# protectedIndexes[].recreateSQL — keep these in sync.
DATABASE_URL="..." npx prisma db execute --stdin <<SQL
-- IVFFlat vector index (NOT HNSW — see Section 1 above for the rationale).
-- This must match the type in prisma/drift-ignore.json; HNSW would silently
-- give different memory/perf characteristics.
CREATE INDEX IF NOT EXISTS "idx_memories_embedding"
ON "memories" USING ivfflat ("embedding" vector_cosine_ops) WITH (lists = 50);

-- Partial index for chunk groups
DROP INDEX IF EXISTS "memories_chunk_group_id_idx";
CREATE INDEX "memories_chunk_group_id_idx" ON "memories"("chunk_group_id")
WHERE "chunk_group_id" IS NOT NULL;
SQL
```

## Configuration

Drift patterns are defined in `prisma/drift-ignore.json`:

```json
{
  "protectedIndexes": [...],
  "ignorePatterns": [
    {
      "pattern": "DROP INDEX.*idx_memories_embedding",
      "reason": "HNSW index cannot be represented in Prisma schema",
      "action": "remove"
    }
  ]
}
```

When adding new protected indexes, update both this document AND `drift-ignore.json`.

### The two protection tiers

- **`ignorePatterns`** — regexes that strip unwanted SQL from Prisma's generated migration. Most entries are `DROP INDEX` patterns (the index should survive Prisma's drop), but the array also handles `CREATE INDEX` patterns where Prisma generates the wrong shape: `memories_chunk_group_id_idx` has both a DROP entry **and** a CREATE entry — Prisma emits a non-partial CREATE that gets stripped, and the manually-written partial-index CREATE in the migration body is what actually applies. This tier is the minimum required for any partial/special index Prisma can't represent.
- **`protectedIndexes`** — DROP suppression **plus** full `recreateSQL`, and the single source of truth for the drop-without-recreate gate (`pnpm ops db:check-safety` — run by `.husky/pre-commit` on any staged migration, by `pnpm quality`, and by the CI lint job; `protectedIndexRegistry.ts` loads and validates the entries, and `check-migration-safety.ts` compiles each `dropPattern`/`createPattern` to a `RegExp`) as well as for `db:inspect`'s live-DB presence report. Add an entry here only when a recovery path is worth having — a one-line recreate after an accidental drop. The IVFFlat vector index lives here because losing it silently degrades query performance by ~100x.

Current split: `idx_memories_embedding` and `memories_chunk_group_id_idx` are in **both** arrays (DROP suppression + recreate SQL); `idx_memory_facts_embedding` is in **`protectedIndexes` only** (that one entry supplies both the DROP suppression and the recreate SQL); `llm_configs_free_default_unique`, `llm_configs_global_name_unique`, `llm_configs_default_unique`, `tts_configs_free_default_unique`, `tts_configs_global_name_unique`, `idx_memories_is_locked`, and `idx_memories_null_embedding` are in **`ignorePatterns` only** (DROP suppression alone is enough — no expensive recreate cost). When adding a new partial/special index, default to `ignorePatterns`-only and promote to `protectedIndexes` only if recovery SQL would be valuable.

## Prevention Checklist

When creating new indexes that Prisma can't represent:

1. Add a comment in `schema.prisma` referencing this document
2. Add an entry to the **Known Drift Issues** section above
3. Add the pattern to `prisma/drift-ignore.json`
4. Consider if Prisma can represent it (check latest Prisma docs for new features)
5. Document the recreation command in case of accidental deletion

## Related Resources

- [Prisma PostgreSQL Extensions](https://www.prisma.io/docs/concepts/database-connectors/postgresql#postgresql-extensions)
- [pgvector GitHub](https://github.com/pgvector/pgvector)
- [tzurot-db-vector skill](../../../.claude/skills/tzurot-db-vector/SKILL.md) - Database patterns including vector operations
- `prisma/drift-ignore.json` - Machine-readable drift configuration
