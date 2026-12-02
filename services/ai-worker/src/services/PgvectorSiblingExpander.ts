/**
 * Pgvector Sibling Chunk Expander
 * Fetches and merges sibling chunks for chunked memory retrieval
 */

import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import {
  mapQueryResultToDocument,
  extractChunkGroups,
  mergeSiblings,
} from '../utils/memoryUtils.js';
import type { MemoryQueryResult, PgvectorMemoryDocument } from './PgvectorTypes.js';

const logger = createLogger('PgvectorSiblingExpander');

/**
 * Fetch all chunks in a chunk group, ordered by chunkIndex
 * @internal Exported for testing
 */
export async function fetchChunkSiblings(
  prisma: PrismaClient,
  chunkGroupId: string,
  personaId: string
): Promise<PgvectorMemoryDocument[]> {
  const memories = await prisma.$queryRaw<MemoryQueryResult[]>`
    SELECT m.id, m.content, m.persona_id, m.personality_id, m.session_id,
           m.canon_scope, m.summary_type, m.channel_id, m.guild_id,
           m.message_ids, m.senders, m.created_at,
           m.chunk_group_id, m.chunk_index, m.total_chunks,
           m.assistant_summary, m.summary_status, m.summary_prompt_version,
           0::float8 as distance,
           COALESCE(persona.preferred_name, persona.name) as persona_name,
           owner.username as owner_username,
           COALESCE(personality.display_name, personality.name) as personality_name
    FROM memories m
    JOIN personas persona ON m.persona_id = persona.id
    JOIN users owner ON persona.owner_id = owner.id
    JOIN personalities personality ON m.personality_id = personality.id
    WHERE m.persona_id = ${personaId}::uuid
      AND m.chunk_group_id = ${chunkGroupId}::uuid
      AND m.visibility = 'normal'
    ORDER BY m.chunk_index ASC
  `;

  // SQL sets distance=0 for siblings, mapQueryResultToDocument handles score calculation
  return memories.map(mapQueryResultToDocument);
}

/**
 * Fetch all chunks across MULTIPLE chunk groups in one round trip, ordered for
 * deterministic grouping (chunk_group_id, then chunk_index ASC within a group).
 * Batched form of {@link fetchChunkSiblings}: the over-fetching retrieval path
 * used to pay one sequential query per group — including groups whose only
 * members were over-fetch tail candidates that downstream trimming discards —
 * so every group now shares a single `chunk_group_id = ANY(...)` fetch.
 * @internal Exported for testing
 */
export async function fetchChunkSiblingsBatched(
  prisma: PrismaClient,
  chunkGroupIds: string[],
  personaId: string
): Promise<PgvectorMemoryDocument[]> {
  const memories = await prisma.$queryRaw<MemoryQueryResult[]>`
    SELECT m.id, m.content, m.persona_id, m.personality_id, m.session_id,
           m.canon_scope, m.summary_type, m.channel_id, m.guild_id,
           m.message_ids, m.senders, m.created_at,
           m.chunk_group_id, m.chunk_index, m.total_chunks,
           m.assistant_summary, m.summary_status, m.summary_prompt_version,
           0::float8 as distance,
           COALESCE(persona.preferred_name, persona.name) as persona_name,
           owner.username as owner_username,
           COALESCE(personality.display_name, personality.name) as personality_name
    FROM memories m
    JOIN personas persona ON m.persona_id = persona.id
    JOIN users owner ON persona.owner_id = owner.id
    JOIN personalities personality ON m.personality_id = personality.id
    WHERE m.persona_id = ${personaId}::uuid
      AND m.chunk_group_id = ANY(${chunkGroupIds}::uuid[])
      AND m.visibility = 'normal'
    ORDER BY m.chunk_group_id ASC, m.chunk_index ASC
  `;

  // SQL sets distance=0 for siblings, mapQueryResultToDocument handles score calculation
  return memories.map(mapQueryResultToDocument);
}

/**
 * Expand memory results to include sibling chunks
 * - Finds all chunk groups in results
 * - Fetches missing siblings for every group in ONE batched query
 * - Returns deduplicated results, merging groups in first-occurrence order
 */
export async function expandWithSiblings(
  prisma: PrismaClient,
  documents: PgvectorMemoryDocument[],
  personaId: string
): Promise<PgvectorMemoryDocument[]> {
  const { chunkGroups, seenIds } = extractChunkGroups(documents);
  if (chunkGroups.size === 0) {
    return documents;
  }

  logger.debug(
    { chunkGroupCount: chunkGroups.size, originalDocCount: documents.length },
    'Expanding results with sibling chunks'
  );

  let allDocs = [...documents];
  try {
    const siblings = await fetchChunkSiblingsBatched(prisma, [...chunkGroups], personaId);
    // One merged result set, split back per group so the merge order matches
    // the pre-batch behavior exactly: groups in first-occurrence order, each
    // group's siblings in chunk_index order.
    const siblingsByGroup = new Map<string, PgvectorMemoryDocument[]>();
    for (const sibling of siblings) {
      const groupId = sibling.metadata?.chunkGroupId as string | null | undefined;
      if (typeof groupId !== 'string') {
        continue;
      }
      const bucket = siblingsByGroup.get(groupId);
      if (bucket !== undefined) {
        bucket.push(sibling);
      } else {
        siblingsByGroup.set(groupId, [sibling]);
      }
    }
    for (const groupId of chunkGroups) {
      allDocs = mergeSiblings(allDocs, siblingsByGroup.get(groupId) ?? [], seenIds);
    }
  } catch (error) {
    logger.error(
      { err: error, chunkGroupCount: chunkGroups.size },
      'Failed to fetch chunk siblings'
    );
  }

  logger.debug(
    { expandedDocCount: allDocs.length, addedSiblings: allDocs.length - documents.length },
    'Sibling expansion complete'
  );
  return allDocs;
}
