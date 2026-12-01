/**
 * Success delivery of a landed reroll: diagnostics id update, the delivery log
 * line, the ephemeral success reply, then the voice re-synthesis follow-up.
 * Split out of rerollResultHandler.ts, which keeps the step ordering.
 */

import { createLogger } from '@tzurot/common-types/utils/logger';
import type { RerollJobContext } from '../services/JobTracker.js';
import type { BegunEdit } from '../utils/editResponse/discordEdit.js';
import { updateDiagnosticResponseIds } from '../utils/gatewayServiceCalls.js';
import { CATALOG } from '../ux/catalog/catalog.js';
import { replySpecSafe } from '../ux/render/reply.js';
import { startRerollVoiceRegen, type RerollVoiceInput } from './rerollVoiceRegen.js';

const logger = createLogger('reroll-result-handler');

// The catalog's success severity prepends the check mark.
export const REROLLED_MESSAGE = 'Response rerolled.';
export const PARTIAL_REROLLED_MESSAGE =
  "Response rerolled, but part of it couldn't be updated on Discord.";

export interface RerollSuccessArgs {
  requestId: string;
  jobId: string;
  rowId: string;
  /** The stored message id the gateway routes by (the never-deleted first chunk). */
  routeKey: string;
  applied: BegunEdit;
  voice: RerollVoiceInput;
  /**
   * The removed-memory count the gateway commit reported; undefined when the
   * commit's response was not an ok one (the landing was settled by an abort).
   * Delivery only runs once the commit has landed.
   */
  removedMemories: number | undefined;
}

/** Report the delivered reroll and start the voice follow-up. */
export async function deliverRerollSuccess(
  interaction: RerollJobContext['interaction'],
  args: RerollSuccessArgs
): Promise<void> {
  const { requestId, jobId, rowId, applied } = args;
  void updateDiagnosticResponseIds(requestId, applied.messageIds).catch(err => {
    logger.warn({ err }, 'Failed to update diagnostic response IDs (reroll)');
  });
  logger.info(
    {
      jobId,
      rowId,
      chunks: applied.messageIds.length,
      partial: applied.partial,
      removedMemories: args.removedMemories,
    },
    'Reroll delivered'
  );
  await replySpecSafe(
    interaction,
    CATALOG.success.done(applied.partial ? PARTIAL_REROLLED_MESSAGE : REROLLED_MESSAGE)
  );
  startRerollVoiceRegen(interaction, {
    voice: args.voice,
    partial: applied.partial,
    routeKey: args.routeKey,
    lastChunkId: applied.messageIds[applied.messageIds.length - 1],
    jobId,
    rowId,
  });
}
