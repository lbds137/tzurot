/**
 * The id of a memory row, derived from what is stored in it. The store writes
 * by it, and a failed store reports it for the rows a retry would write.
 */

import { deterministicMemoryUuid } from '@tzurot/common-types/constants/memory';
import { splitTextByTokens } from '@tzurot/common-types/utils/textChunker';

interface MemoryOwnerText {
  personaId: string;
  personalityId: string;
  text: string;
}

/** The id of one row; a chunk's index is part of the hash. */
export function memoryRowId({
  personaId,
  personalityId,
  text,
  chunkIndex,
}: MemoryOwnerText & { chunkIndex?: number }): string {
  return deterministicMemoryUuid(
    personaId,
    personalityId,
    chunkIndex === undefined ? text : `${text}::chunk::${chunkIndex}`
  );
}

/** The ids `addMemory` writes for this text: one, or one per chunk in chunk order. */
export function plannedMemoryIds({ personaId, personalityId, text }: MemoryOwnerText): string[] {
  const { chunks, wasChunked } = splitTextByTokens(text);
  if (!wasChunked) {
    // Not `chunks[0]`: empty text has no chunks but is still stored.
    return [memoryRowId({ personaId, personalityId, text })];
  }
  return chunks.map((chunk, chunkIndex) =>
    memoryRowId({ personaId, personalityId, text: chunk, chunkIndex })
  );
}
