-- AlterTable
ALTER TABLE "memories" ADD COLUMN     "facts_extracted_at" TIMESTAMP(3);

-- Backfill: stamp pre-existing episodes already cited by memory_facts so
-- neither the worker nor memory:backfill-facts re-extracts them. Mirrors the
-- previous backfill-facts UNNEST(source_memory_ids) covered-set definition and
-- leaves updated_at untouched (facts_extracted_at is operational bookkeeping).
UPDATE "memories" AS m
SET "facts_extracted_at" = sub.extracted_at
FROM (
  SELECT sm::uuid AS memory_id, MIN(f."created_at") AS extracted_at
  FROM "memory_facts" AS f,
       unnest(f."source_memory_ids") AS sm
  WHERE sm ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
  GROUP BY sm::uuid
) AS sub
WHERE m."id" = sub.memory_id
  AND m."facts_extracted_at" IS NULL;
