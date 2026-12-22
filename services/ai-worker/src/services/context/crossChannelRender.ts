/**
 * Older-reply render mode for history from other channels.
 *
 * `sameChannelRenderMode` covers this block too, with no word-for-word window:
 * 'summarized' replaces a reply with its stored memory summary from the first
 * reply on (a reply without a usable one stays word for word), 'user-only'
 * drops everything but user turns, and 'both' leaves the groups as they are.
 *
 * The groups are fetched for one persona and the responding character, so one
 * summary lookup — the responder's — covers all of them. The segmentation and
 * the substitution are `sameChannelRender.ts`'s pure functions, applied to one
 * group at a time, so a reply never takes a trigger from another channel.
 */

import { MessageRole } from '@tzurot/common-types/constants/message';
import type { CrossChannelHistoryGroup } from '@tzurot/common-types/types/conversationMessage';
import type { DiscordEnvironment } from '@tzurot/common-types/types/schemas/discord';
import type { CrossChannelHistoryGroupEntry } from '@tzurot/common-types/types/schemas/message';
import {
  buildFallbackEnvironment,
  mapCrossChannelToApiFormat,
} from '@tzurot/common-types/utils/crossChannelEnvironment';
import type { SameChannelRenderMode } from '@tzurot/common-types/schemas/api/configOverrides';
import { createLogger } from '@tzurot/common-types/utils/logger';
import {
  applySameChannelRenderMode,
  collectOlderExchangeTriggerIds,
  roleEquals,
  type FetchSummaries,
  type RenderableEntry,
} from './sameChannelRender.js';

const logger = createLogger('crossChannelRender');

/**
 * Shape the fetched groups for the prompt. Each group takes its channel's
 * environment from the envelope's map, or a minimal fallback when the map
 * lacks that channel.
 */
export function toCrossChannelEntries(
  groups: CrossChannelHistoryGroup[],
  envByChannelId: Record<string, DiscordEnvironment>
): CrossChannelHistoryGroupEntry[] {
  return mapCrossChannelToApiFormat(
    groups.map(group => ({
      channelEnvironment:
        envByChannelId[group.channelId] ?? buildFallbackEnvironment(group.channelId, group.guildId),
      messages: group.messages,
    }))
  );
}

/** Keep user turns only, dropping any group left with none. */
function keepUserTurns<M extends RenderableEntry, G extends { messages: M[] }>(groups: G[]): G[] {
  return groups
    .map(group => ({
      ...group,
      messages: group.messages.filter(msg => roleEquals(msg.role, MessageRole.User)),
    }))
    .filter(group => group.messages.length > 0);
}

/**
 * Apply the render mode to the cross-channel groups. Never mutates the input;
 * 'both' returns the input array itself. Fail-soft: a lookup failure logs and
 * returns the groups word for word.
 */
export async function renderCrossChannelHistory<
  M extends RenderableEntry,
  G extends { messages: M[] },
>(
  groups: G[],
  opts: {
    mode: SameChannelRenderMode;
    responderPersonalityId: string;
    fetchSummaries: FetchSummaries;
  }
): Promise<G[]> {
  if (opts.mode === 'both') {
    return groups;
  }
  if (opts.mode === 'user-only') {
    return keepUserTurns<M, G>(groups);
  }

  const window = { verbatimExchanges: 0, responderPersonalityId: opts.responderPersonalityId };
  const triggerIds = [
    ...new Set(groups.flatMap(group => collectOlderExchangeTriggerIds(group.messages, window))),
  ];

  let summaries = new Map<string, string>();
  if (triggerIds.length > 0) {
    try {
      summaries = await opts.fetchSummaries(opts.responderPersonalityId, triggerIds);
    } catch (err) {
      logger.warn(
        { err, personalityId: opts.responderPersonalityId },
        'Cross-channel summary lookup failed; rendering history verbatim'
      );
      return groups;
    }
  }

  const byCharacter = new Map([[opts.responderPersonalityId, summaries]]);
  let summarized = 0;
  let fallbackVerbatim = 0;
  const rendered = groups.map(group => {
    const { entries, counts } = applySameChannelRenderMode(group.messages, {
      ...window,
      mode: 'summarized',
      summaries: byCharacter,
    });
    summarized += counts.summarized;
    fallbackVerbatim += counts.fallbackVerbatim;
    return { ...group, messages: entries };
  });

  logger.info(
    { mode: opts.mode, groups: groups.length, summarized, fallbackVerbatim },
    'Cross-channel history rendered'
  );

  return rendered;
}
