/**
 * Envelope reference enrichment: wires the shared enrichment kernel to the
 * worker's own DB for transcript lookups. Extracted from ContextAssembler.
 */

import type { ConversationMessage } from '@tzurot/common-types/types/conversationMessage';
import type { ReferencedMessage } from '@tzurot/common-types/types/schemas/message';
import type { RawAssemblyInputs } from '@tzurot/common-types/types/schemas/rawEnvelope';
import { enrichRawReferences } from './referenceEnricher.js';
import type { ContextDataSource } from './types.js';

/**
 * Enrich raw reference snapshots (shared kernels) — undefined when the
 * envelope carries none (ABSENT = extraction didn't run bot-side).
 */
export async function enrichEnvelopeRefs(
  deps: { dataSource: Pick<ContextDataSource, 'getMessageByDiscordId'> },
  raw: RawAssemblyInputs,
  history: ConversationMessage[],
  options: { referenceDedupNowMs?: number } | undefined
): Promise<ReferencedMessage[] | undefined> {
  if (raw.rawReferencedMessages === undefined) {
    return undefined;
  }
  return enrichRawReferences({
    rawReferences: raw.rawReferencedMessages,
    history,
    // DB lookup is per-message, not per-URL — the shared kernel passes
    // attachmentUrl but this retriever drops it (each voice message row
    // stores one transcript as its content).
    retrieveTranscript: async (discordMessageId: string) => {
      // DB tier only — the bot-side Redis-cache tier has no worker
      // equivalent (accepted burn-in divergence; the row IS the transcript
      // for persisted voice messages).
      const row = await deps.dataSource.getMessageByDiscordId(discordMessageId);
      return row?.content !== undefined && row.content.length > 0 ? row.content : null;
    },
    nowMs: options?.referenceDedupNowMs,
  });
}
