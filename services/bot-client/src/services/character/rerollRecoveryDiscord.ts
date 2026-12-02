/**
 * Discord message repair helpers for reroll startup and rescan recovery.
 *
 * Reconstructs live Discord state from a `kind: 'repair'` in-flight record and
 * applies either phase 2 (`committed`: delete surplus chunks, clear stale
 * attachments, and trigger best-effort fire-and-forget TTS regeneration on
 * voiced replies) or an undo (`aborted`: restore pre-edit text and delete sent
 * extras when the old row is still live and unchanged).
 */

import type { Client, Message } from 'discord.js';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { sha256Hex } from '@tzurot/common-types/utils/sha256Hex';
import {
  finishEditedChunks,
  isGoneError,
  restoreEditedChunks,
  type BegunEdit,
  type EditTarget,
} from '../../utils/editResponse/discordEdit.js';
import { resolveTarget } from '../../utils/editResponse/liveTarget.js';
import {
  lastChunkHasVoiceAudio,
  regenerateTtsAudio,
  toRegenTarget,
  type RegenInteraction,
} from '../../utils/editResponse/ttsRegen.js';
import type { AbortDetail } from './rerollAbort.js';
import type { RepairInflightRecord } from './rerollInflight.js';

// Deliberately shared with rerollRecovery.ts so log queries stay continuous across the split.
const logger = createLogger('reroll-recovery');

type DiscordRepairVerdict = 'settled' | 'dropped' | 'retry';

type DiscordState =
  | { kind: 'ready'; target: EditTarget; begun: BegunEdit; preFinishHadVoice: boolean }
  | { kind: 'gone' }
  | { kind: 'unresolvable' };

/**
 * Rebuild what the phase functions need from the record: the live chunks that
 * still exist (a gone one is skipped), the sent extras that still exist, and
 * the edit target. A Discord failure other than "gone" throws, so the caller
 * retries.
 */
export async function loadDiscordState(
  client: Client,
  record: RepairInflightRecord
): Promise<DiscordState> {
  let channel;
  try {
    channel = await client.channels.fetch(record.channelId);
  } catch (error) {
    if (isGoneError(error)) {
      return { kind: 'gone' };
    }
    throw error;
  }
  if (channel?.isTextBased() !== true) {
    return { kind: 'gone' };
  }
  const textChannel = channel;
  const fetchLive = async (id: string): Promise<Message | null> => {
    try {
      return await textChannel.messages.fetch(id);
    } catch (error) {
      if (isGoneError(error)) {
        return null;
      }
      throw error;
    }
  };
  const live: (Message | null)[] = [];
  for (const chunk of record.chunks) {
    live.push(await fetchLive(chunk.id));
  }
  const extras: Message[] = [];
  for (const id of record.extraIds) {
    const found = await fetchLive(id);
    if (found !== null) {
      extras.push(found);
    }
  }
  const present = [...live.filter((m): m is Message => m !== null), ...extras];
  if (present.length === 0) {
    return { kind: 'gone' };
  }
  const resolved = await resolveTarget(channel, present, record.personalityId, record.channelId);
  if (resolved === null) {
    return { kind: 'unresolvable' };
  }
  const edited: BegunEdit['edited'] = [];
  const surplus: Message[] = [];
  record.chunks.forEach((chunk, index) => {
    const message = live[index];
    if (message === null) {
      return;
    }
    if (index < record.editedCount) {
      edited.push({ live: message, before: chunk.before });
    } else {
      surplus.push(message);
    }
  });
  // Legacy-record fallback for in-flight records written before `hadVoice` was stored.
  const lastOriginal = live[live.length - 1];
  const preFinishHadVoice =
    lastOriginal !== null && lastOriginal !== undefined && lastChunkHasVoiceAudio([lastOriginal]);
  return {
    kind: 'ready',
    target: resolved.target,
    preFinishHadVoice,
    begun: {
      ok: true,
      messageIds: [...edited.map(e => e.live.id), ...extras.map(m => m.id)],
      partial: false,
      edited,
      extras,
      surplus,
      attachmentsCleared: false,
    },
  };
}

/**
 * Whether the abort's report says the old row is still live with the content
 * the record holds. The digest is computed with the same `sha256Hex` the
 * gateway used; a newer message in the channel is no reason to skip a restore
 * (the live handler restores on a NOT_LATEST refusal too).
 */
export function oldRowRestorable(
  detail: { oldRowLive: boolean; oldRowContentDigest: string | null },
  record: RepairInflightRecord
): boolean {
  return detail.oldRowLive && detail.oldRowContentDigest === sha256Hex(record.rowContent);
}

/** Delete the extras the attempt sent: no row owns them once the attempt can never land. A gone message is done. */
export async function deleteExtras(client: Client, record: RepairInflightRecord): Promise<void> {
  if (record.extraIds.length === 0) {
    return;
  }
  let channel;
  try {
    channel = await client.channels.fetch(record.channelId);
  } catch (error) {
    if (isGoneError(error)) {
      return;
    }
    throw error;
  }
  if (channel?.isTextBased() !== true) {
    return;
  }
  for (const id of record.extraIds) {
    try {
      const message = await channel.messages.fetch(id);
      await message.delete();
    } catch (error) {
      if (!isGoneError(error)) {
        throw error;
      }
    }
  }
}

/** Repair Discord messages for a `kind: 'repair'` record once the gateway answered `committed` or `aborted`. */
export async function repairDiscord(
  record: RepairInflightRecord,
  detail: Extract<AbortDetail, { kind: 'committed' | 'aborted' }>,
  client: Client,
  actor: RegenInteraction['user']
): Promise<DiscordRepairVerdict> {
  const { jobId, rowId } = record;
  if (detail.kind === 'aborted' && !oldRowRestorable(detail, record)) {
    // The old row is gone, replaced or edited since the record was written: the
    // original messages are not this attempt's to touch, but the extras it sent
    // belong to no row.
    await deleteExtras(client, record);
    logger.warn(
      { jobId, rowId },
      'Reroll recovery dropped a record: the old row changed since it was written, original messages left untouched'
    );
    return 'dropped';
  }
  const state = await loadDiscordState(client, record);
  if (state.kind === 'unresolvable') {
    // Possibly a transient webhook failure: the attempt is already tombstoned, so
    // settling here would leave the new text on Discord against the old history.
    logger.warn({ jobId, rowId }, 'Reroll recovery could not resolve an edit target; will retry');
    return 'retry';
  }
  if (state.kind !== 'ready') {
    logger.warn(
      { jobId, rowId },
      'Reroll recovery found no Discord message left to repair; nothing to do'
    );
    return 'settled';
  }
  if (detail.kind === 'committed') {
    const finished = await finishEditedChunks(state.target, state.begun);
    if (!finished.ok) {
      return 'retry';
    }
    const lastChunkId = state.begun.messageIds[state.begun.messageIds.length - 1];
    // Run regeneration only after `finished.ok` so retries do not double-bill,
    // and skip `partial` edits to match the live path. Two narrow residual
    // windows remain where recovery can still trigger TTS: (1) a double Redis
    // failure (failed DEL and failed abort-only downgrade) in live `finish()`
    // can let next-boot recovery re-run finish and TTS; (2) if live
    // `editInPlace`'s post-partial `writeInflight` fails and the process crashes
    // before commit finishes, recovery sees a record without `partial: true` and
    // may still trigger TTS.
    if (
      (record.hadVoice ?? state.preFinishHadVoice) &&
      record.partial !== true &&
      lastChunkId !== undefined
    ) {
      void regenerateTtsAudio(
        { user: actor, client },
        {
          messageId: record.routeKey,
          lastChunkId,
          target: toRegenTarget(state.target, record.channelId),
        }
      )
        .then(outcome => {
          if (outcome === 'failed') {
            logger.warn(
              { jobId, rowId, source: 'recovery' },
              'Reroll recovery TTS regeneration failed; new text stands'
            );
          }
        })
        .catch((err: unknown) => {
          logger.warn(
            { err, jobId, rowId, source: 'recovery' },
            'Reroll recovery TTS regeneration follow-up failed'
          );
        });
    }
    return 'settled';
  }
  return (await restoreEditedChunks(state.target, state.begun)) ? 'settled' : 'retry';
}
