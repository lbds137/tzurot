-- DropIndex
-- REMOVED: DROP INDEX "idx_memories_embedding";

-- DropIndex
-- REMOVED: DROP INDEX "idx_memory_facts_embedding";

-- CreateTable
CREATE TABLE "erased_entity_suppressions" (
    "id" UUID NOT NULL,
    "salt" VARCHAR(64) NOT NULL,
    "name_hashes" TEXT[],
    "talked_personality_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "erased_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "erased_entity_suppressions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "erased_entity_suppressions_expires_at_idx" ON "erased_entity_suppressions"("expires_at");
