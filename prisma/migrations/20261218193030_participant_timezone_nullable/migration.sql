-- DropIndex
-- REMOVED: DROP INDEX "idx_memories_embedding";

-- DropIndex
-- REMOVED: DROP INDEX "idx_memory_facts_embedding";

-- AlterTable
ALTER TABLE "users" ALTER COLUMN "timezone" DROP NOT NULL,
ALTER COLUMN "timezone" DROP DEFAULT;

-- Backfill: null = "never set" (owner ruling 2026-12-14). Rows still on the
-- old default have never chosen a timezone; non-'UTC' values are real picks.
UPDATE "users" SET "timezone" = NULL WHERE "timezone" = 'UTC';
