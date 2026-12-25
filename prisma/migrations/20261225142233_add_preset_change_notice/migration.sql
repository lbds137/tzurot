-- TASK-1922: one-time preset-change notices for pickers of a shared preset.
-- Additive: one table, two cascading FKs, one composite index (backs the reply-time lookup).
-- Authored from prisma migrate diff --from-empty --to-schema-datamodel (dev DB drift from an
-- unmerged sibling migration blocked safe-migrate's live path); columns extracted verbatim.

-- CreateTable
CREATE TABLE "preset_change_notices" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "llm_config_id" UUID NOT NULL,
    "preset_name" TEXT NOT NULL,
    "change_kind" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "preset_change_notices_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "preset_change_notices_user_id_created_at_idx" ON "preset_change_notices"("user_id", "created_at");

-- AddForeignKey
ALTER TABLE "preset_change_notices" ADD CONSTRAINT "preset_change_notices_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "preset_change_notices" ADD CONSTRAINT "preset_change_notices_llm_config_id_fkey" FOREIGN KEY ("llm_config_id") REFERENCES "llm_configs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
