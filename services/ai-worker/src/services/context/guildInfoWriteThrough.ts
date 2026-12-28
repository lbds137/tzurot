/**
 * Write-through of the guild memberships a turn's envelope happened to observe.
 *
 * `<participants>` renders each member's roles, colour and join date, but
 * roster MEMBERSHIP comes from DB history while that metadata comes from the
 * much shorter extended-context Discord fetch. A participant therefore keeps
 * their roster seat on a turn where the fetch missed them, and their
 * `<guild_info>` silently vanishes — three lines whose appearance and
 * disappearance evicted every cached prompt byte below them.
 *
 * Persisting what each turn DOES see is what lets a later turn render the same
 * bytes anyway. This function is the observation half; the read half lives
 * in `MemoryRetriever`. Only the active speaker is written: people who appear
 * only in the window, in a mention or as a reactor are never written here.
 *
 * The function takes the recorder as a parameter rather than reaching for a
 * client: the assembler's `ContextDataSource` is a documented read-only seam,
 * so the write deliberately does not travel through it.
 */

import { type GuildMemberObservation } from '@tzurot/common-types/services/guildMemberInfoStore';
import { type GuildMemberInfo } from '@tzurot/common-types/types/schemas/discord';

/** The narrow write half of the guild-info store, as context assembly needs it. */
export interface GuildMemberInfoRecorder {
  /** Fails soft by contract — a cache write must never fail the turn it rides on. */
  record(guildId: string, observations: readonly GuildMemberObservation[]): Promise<void>;
}

/**
 * Persist the triggering message author's own guild membership.
 *
 * The one source available on EVERY turn its user speaks: it rides the
 * triggering message rather than the extended-context fetch window, so it is
 * what keeps an active participant's stored row genuinely fresh instead of
 * merely last-known.
 */
export async function recordActiveGuildInfo(
  recorder: GuildMemberInfoRecorder,
  guildId: string | null,
  userId: string,
  info: GuildMemberInfo | undefined
): Promise<void> {
  if (guildId === null || info === undefined) {
    return;
  }
  await recorder.record(guildId, [{ userId, info }]);
}
