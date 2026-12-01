/**
 * Voice re-synthesis after a delivered reroll.
 *
 * Fire-and-forget, after the success reply and only on a landed commit (the
 * route reads the COMMITTED text): the rerolled audio speaks the old text once
 * `finish` cleared the stale attachments. The reattach goes to the last chunk
 * that stays — `applied.messageIds` is the edited overlap plus the sent extras
 * (BegunEdit's doc), all of which survive `finish`; `finish` deletes only
 * `begun.surplus`, which is never in `messageIds`. A partial reroll has no
 * stable last id — skip silently, same rule as the edit path. Failures warn
 * best-effort and never rewrite the delivered reroll outcome. The warning is
 * lost if the button interaction's 15-minute token has expired (`replySpecSafe`
 * swallows that failure).
 */

import type { Message } from 'discord.js';
import { createLogger } from '@tzurot/common-types/utils/logger';
import type { RerollJobContext } from '../services/JobTracker.js';
import type { EditTarget } from '../utils/editResponse/discordEdit.js';
import {
  lastChunkHasVoiceAudio,
  REGEN_FAILED_MESSAGE,
  regenerateTtsAudio,
  type RegenTarget,
} from '../utils/editResponse/ttsRegen.js';
import { CATALOG } from '../ux/catalog/catalog.js';
import { replySpecSafe } from '../ux/render/reply.js';

const logger = createLogger('reroll-voice-regen');

/** What the edit step records about the reply's voice, read BEFORE the edit. */
export interface RerollVoiceInput {
  /** Did the reply carry voice audio? */
  hadVoice: boolean;
  /** Where a regenerated voice clip reattaches (the edit's resolved destination). */
  target: RegenTarget;
}

/**
 * Read from the pre-edit chunks ('keep' mode leaves attachments until
 * `finish` clears them): any attachment = voice-attempted, the same rule as
 * the edit path, including the over-8-MiB notice file.
 */
export function rerollVoiceInput(
  chunks: readonly Message[],
  resolved: EditTarget,
  channelId: string
): RerollVoiceInput {
  return {
    hadVoice: lastChunkHasVoiceAudio(chunks),
    target:
      resolved.kind === 'webhook'
        ? { kind: 'webhook', webhook: resolved.webhook, threadId: resolved.threadId }
        : { kind: 'dm', channelId },
  };
}

export interface RerollVoiceRegenArgs {
  voice: RerollVoiceInput;
  /** The edit applied only part of the reply (no stable last chunk id). */
  partial: boolean;
  /** The gateway commit landed. */
  committed: boolean;
  /** The never-deleted first chunk id the route keys the message by. */
  routeKey: string;
  channelId: string;
  /** The last chunk that survives `finish` (undefined when none is known). */
  lastChunkId: string | undefined;
  jobId: string;
  rowId: string;
}

/** Start the voice re-synthesis when the reroll qualifies; never throws, never awaited. */
export function startRerollVoiceRegen(
  interaction: RerollJobContext['interaction'],
  args: RerollVoiceRegenArgs
): void {
  if (!args.voice.hadVoice || args.partial || !args.committed || args.lastChunkId === undefined) {
    return;
  }
  void regenerateTtsAudio(interaction, {
    messageId: args.routeKey,
    channelId: args.channelId,
    lastChunkId: args.lastChunkId,
    target: args.voice.target,
  })
    .then(outcome => {
      if (outcome === 'failed') {
        void replySpecSafe(interaction, CATALOG.info.warning(REGEN_FAILED_MESSAGE));
      }
    })
    .catch((err: unknown) => {
      logger.warn(
        { err, jobId: args.jobId, rowId: args.rowId },
        'TTS regeneration follow-up failed'
      );
    });
}
