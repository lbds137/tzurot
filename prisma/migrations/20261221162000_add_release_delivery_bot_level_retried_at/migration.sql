-- DropIndex
-- REMOVED: DROP INDEX "idx_memories_embedding";

-- DropIndex
-- REMOVED: DROP INDEX "idx_memory_facts_embedding";

-- AlterTable
ALTER TABLE "release_delivery_log" ADD COLUMN     "bot_level_retried_at" TIMESTAMP(3);
