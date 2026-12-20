/**
 * Channel Access Verification
 *
 * Shared helper for verifying whether a Discord user has access to a channel.
 */

import {
  type Channel,
  type DMChannel,
  type GuildMember,
  type GuildTextBasedChannel,
  PermissionsBitField,
} from 'discord.js';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { satisfiesPrivateThreadMembership } from './threadAccess.js';

const logger = createLogger('channelAccess');

/**
 * Extract the guild ID from a channel, or null for DM / non-guild channels.
 */
export function getChannelGuildId(channel: Channel): string | null {
  if ('guildId' in channel && typeof channel.guildId === 'string') {
    return channel.guildId;
  }
  if ('guild' in channel && channel.guild !== null && channel.guild !== undefined) {
    return channel.guild.id;
  }
  return null;
}

/**
 * Verify whether a Discord user (not just the bot) has access to the given channel.
 *
 * Without this check, the bot's credentials would let anyone expand a message
 * link from a channel they cannot see, leaking private content into the AI
 * reply via conversation-context assembly.
 * See docs/reference/architecture/epic-identity-hardening.md.
 *
 * Decision tree:
 * - **Missing or empty `userId`**: fails closed (`false`).
 * - **DM channel**: allowed iff the user is the DM participant (`recipientId === userId`).
 *   DMs have no roles/permissions; the participant set is the access set.
 *   Covers the legitimate "I want to reference my own DM with the bot
 *   somewhere else" case.
 * - **Guild channel**: fetch the user's member record for the TARGET guild
 *   (which may differ from the invoking guild in the cross-guild link case).
 *   If the user isn't a member of the target guild, deny. If they are, check
 *   `permissionsFor(member).has(ViewChannel, ReadMessageHistory)` on the
 *   target channel.
 * - **Thread target**: threads inherit permissions from their parent,
 *   BUT private threads require explicit membership that `ViewChannel`
 *   on the parent does not imply. For private threads we additionally
 *   verify the user is in the thread's member list via
 *   `satisfiesPrivateThreadMembership` (`thread.members.fetch()`).
 *
 * **Fail closed**: if `userId` is missing/empty, if any lookup returns
 * null/undefined unexpectedly (e.g., `members.fetch` resolves null/undefined
 * or rejects, `permissionsFor` returns null, thread membership fetch throws),
 * or on any unexpected error, deny (`false`).
 *
 * @param channel - The target channel to check access against (not necessarily the invoking channel)
 * @param userId - Discord user ID whose access is being verified
 * @returns true if the user can access the channel
 */
export async function verifyUserCanAccessChannel(
  channel: Channel,
  userId: string | undefined
): Promise<boolean> {
  if (userId === undefined || userId.trim().length === 0) {
    return false;
  }

  try {
    // DM case — check DM participant.
    // Bots cannot participate in Group DMs (Discord restriction), so a bot's
    // DM channel is always 1-on-1 (`DMChannel` with a single `recipientId`,
    // never a `PartialGroupDMChannel`). The user is either the recipient
    // or not — there is no third option to handle.
    //
    // This is the primary access-verification path for DM-format links
    // (`/channels/@me/...`): `MessageLinkParser` parses such URLs with
    // `guildId: null`, the caller fetches the DM channel directly, and
    // execution lands here. The participant check enforces that a user can
    // only resolve DM links to DMs they themselves are in.
    if (channel.isDMBased()) {
      const dmChannel = channel as DMChannel;
      return typeof dmChannel.recipientId === 'string' && dmChannel.recipientId === userId;
    }

    // Guild case — user must be a member of the TARGET guild (which may
    // differ from the invoking guild if this is a cross-guild link).
    // The `'guild' in channel` + null checks also narrow `channel` from the
    // broad `Channel` type to a guild-channel variant so `channel.permissionsFor()`
    // below is type-safe to call.
    if (!('guild' in channel) || channel.guild === null || channel.guild === undefined) {
      // Text-based but not a DM and no guild — unexpected. Fail closed.
      return false;
    }

    // Explicit type: `members.fetch(id)` returns `Promise<GuildMember>`, while
    // the no-args overload returns `Promise<Collection<string, GuildMember>>`.
    // Annotating prevents a future refactor of the fetch call from silently
    // widening the type through either overload.
    let sourceMember: GuildMember | null | undefined;
    try {
      // Discord.js's single-ID `members.fetch(id)` is cache-first: it returns
      // the cached member without an API call when available, and only falls
      // back to `GET /guilds/{id}/members/{id}` on a miss (low cost when called
      // per history link). With the `GuildMembers` intent enabled
      // (see services/bot-client/src/index.ts), `MESSAGE_CREATE` payloads
      // auto-cache the message author on receipt, so the user is typically
      // cached for same-guild lookups. Cross-guild lookups may incur one API
      // call on first access, then cached. Throws if the user isn't in the
      // guild (caught → deny below).
      sourceMember = await channel.guild.members.fetch(userId);
    } catch {
      // User isn't a member of the target guild. Deny.
      return false;
    }

    if (sourceMember === null || sourceMember === undefined) {
      // Unexpected null/undefined member from fetch. Fail closed.
      return false;
    }

    // Check base channel permissions
    const permissions = channel.permissionsFor(sourceMember);
    if (permissions === null) {
      // Rare: permission calculation failed. Fail closed.
      return false;
    }

    const hasBaseAccess = permissions.has([
      PermissionsBitField.Flags.ViewChannel,
      PermissionsBitField.Flags.ReadMessageHistory,
    ]);
    if (!hasBaseAccess) {
      return false;
    }

    // Thread case — additionally verify private-thread membership.
    // Public threads inherit parent perms; private threads have an explicit
    // member list that `ViewChannel` on parent does NOT imply. See
    // `satisfiesPrivateThreadMembership`'s docstring for why.
    return await satisfiesPrivateThreadMembership(channel as GuildTextBasedChannel, userId);
  } catch (error) {
    // Catch-all: any unexpected error during permission checks fails closed.
    logger.warn(
      { err: error, userId, channelId: channel.id },
      'Unexpected error during channel access check — failing closed'
    );
    return false;
  }
}
