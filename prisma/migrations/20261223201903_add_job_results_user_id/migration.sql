-- DropIndex
-- REMOVED: DROP INDEX "idx_memories_embedding";

-- DropIndex
-- REMOVED: DROP INDEX "idx_memory_facts_embedding";

-- AlterTable
ALTER TABLE "job_results" ADD COLUMN     "user_id" UUID;

-- CreateIndex
CREATE INDEX "job_results_user_id_idx" ON "job_results"("user_id");

-- AddForeignKey
ALTER TABLE "job_results" ADD CONSTRAINT "job_results_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
