/**
 * Older-reply render mode for history entries.
 *
 * `sameChannelRenderMode` governs what turns older than the verbatim window
 * render as: 'both' (every turn verbatim), 'summarized' (every character's
 * replies are replaced by that character's stored memory summary, falling back
 * to verbatim where no usable summary exists), or 'user-only' (non-user turns
 * are dropped entirely). User turns are never altered in any mode. A turn
 * replaced by its summary keeps only its reactions — the rest of its metadata
 * described the content the summary replaced. Summaries are looked up and keyed
 * per character, so one character's summary never lands on another's reply.
 *
 * This module renders the current channel. `crossChannelRender.ts` applies the
 * same pure functions to history from other channels, with no verbatim window.
 *
 * `partitionExchanges` is the single split point: the sync trigger-id collector
 * and the async render both derive the older/tail exchange split from it, so
 * the two resolve the verbatim window boundary from one place. Exchanges are the
 * RESPONDER's: the most recent N COMPLETED exchanges stay verbatim; a trailing
 * run with no responder turn is never one of the N, so a user turn still
 * awaiting a reply cannot push a completed exchange out of the window.
 */

import { MessageRole } from '@tzurot/common-types/constants/message';
import type { SameChannelRenderMode } from '@tzurot/common-types/schemas/api/configOverrides';
import { createLogger } from '@tzurot/common-types/utils/logger';
import type { StructuredHistoryEntry } from '../../jobs/utils/conversationTypes.js';

const logger = createLogger('sameChannelRender');

/** The fields of a history entry this render reads or rewrites. */
export type RenderableEntry = Pick<
  StructuredHistoryEntry,
  | 'role'
  | 'content'
  | 'personalityId'
  | 'discordMessageId'
  | 'isForwarded'
  | 'messageMetadata'
  | 'renderedAs'
>;

/** Stored summaries per character: personality id → (trigger Discord id → summary). */
export type CharacterSummaries = ReadonlyMap<string, ReadonlyMap<string, string>>;

/** One exchange: a half-open `[start, end)` range into the entries array. */
interface Exchange {
  /** Inclusive start index into the entries array. */
  start: number;
  /** Exclusive end index. */
  end: number;
  /**
   * Set only on a trailing run with no responder turn — the entries posted
   * since the character last replied. Absent on every completed exchange, so
   * `unterminated === true` is the whole test.
   */
  unterminated?: true;
}

export function roleEquals(role: string, target: MessageRole): boolean {
  return role.toLowerCase() === target.toLowerCase();
}

/**
 * Segment `entries` (oldest-first) into exchanges. An exchange is a maximal
 * run of entries ending at a *responder turn* — an assistant-role entry whose
 * `personalityId` matches `responderPersonalityId`. Entries after the final
 * responder turn form a trailing exchange marked `unterminated` — it is not a
 * completed exchange, so it never counts against the verbatim window.
 *
 * When `responderPersonalityId` is undefined, the whole array is returned as
 * one exchange — the safe degradation for callers with no personality in
 * hand: nothing is ever older than the verbatim window, so no render happens.
 */
function segmentExchanges(
  entries: RenderableEntry[],
  responderPersonalityId: string | undefined
): Exchange[] {
  if (responderPersonalityId === undefined) {
    return [{ start: 0, end: entries.length }];
  }

  const exchanges: Exchange[] = [];
  let start = 0;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const isResponderTurn =
      roleEquals(entry.role, MessageRole.Assistant) &&
      entry.personalityId === responderPersonalityId;
    if (isResponderTurn) {
      exchanges.push({ start, end: i + 1 });
      start = i + 1;
    }
  }
  if (start < entries.length) {
    exchanges.push({ start, end: entries.length, unterminated: true });
  }
  return exchanges;
}

/**
 * How many of `exchanges` are COMPLETED. At most one exchange is ever
 * unterminated and it is always the last, so this subtracts at most one.
 */
function completedCount(exchanges: Exchange[]): number {
  return exchanges.length - (exchanges[exchanges.length - 1]?.unterminated === true ? 1 : 0);
}

/**
 * Split `entries` at the verbatim-window boundary: the exchanges that fall
 * OUTSIDE the window, and the tail the window protects. Both the sync
 * trigger-id collector and the async render partition through this, so the two
 * resolve the window boundary from one place.
 *
 * The window counts COMPLETED exchanges only. Since the unterminated run is the
 * last exchange and `olderCount` can never reach its index, it always lands in
 * the tail rather than displacing a completed exchange into `older`.
 */
function partitionExchanges(
  entries: RenderableEntry[],
  opts: { verbatimExchanges: number; responderPersonalityId: string | undefined }
): { older: Exchange[]; tail: Exchange[] } {
  const exchanges = segmentExchanges(entries, opts.responderPersonalityId);
  const olderCount = Math.max(0, completedCount(exchanges) - opts.verbatimExchanges);
  return { older: exchanges.slice(0, olderCount), tail: exchanges.slice(olderCount) };
}

/** Which character wrote a reply, and the user messages it may have answered. */
interface ReplyTrigger {
  personalityId: string;
  triggerIds: string[];
}

/**
 * For each character reply before index `end`, keyed by entry index: the
 * user-role Discord ids posted since that character's previous reply (or since
 * the start), in list order. For the responder this is its exchange's user ids.
 * An assistant entry with no `personalityId` has no entry here.
 */
function replyTriggers(entries: RenderableEntry[], end: number): Map<number, ReplyTrigger> {
  const userIds: string[] = [];
  /** How many of `userIds` preceded each character's latest reply. */
  const answered = new Map<string, number>();
  const triggers = new Map<number, ReplyTrigger>();
  for (let i = 0; i < end; i++) {
    const { role, personalityId, discordMessageId } = entries[i];
    if (roleEquals(role, MessageRole.User)) {
      userIds.push(...(discordMessageId ?? []));
    } else if (roleEquals(role, MessageRole.Assistant) && personalityId !== undefined) {
      triggers.set(i, {
        personalityId,
        triggerIds: userIds.slice(answered.get(personalityId) ?? 0),
      });
      answered.set(personalityId, userIds.length);
    }
  }
  return triggers;
}

/** Where the older exchanges stop: they are always a prefix of the entries. */
function olderEnd(older: Exchange[]): number {
  return older[older.length - 1]?.end ?? 0;
}

/**
 * The summary lookups the older exchanges need: each character that replied in
 * them, with the deduplicated trigger ids of its replies (first-seen order).
 */
function olderTriggerIdsByCharacter(
  entries: RenderableEntry[],
  opts: { verbatimExchanges: number; responderPersonalityId: string | undefined }
): Map<string, string[]> {
  const { older } = partitionExchanges(entries, opts);

  const byCharacter = new Map<string, Set<string>>();
  for (const { personalityId, triggerIds } of replyTriggers(entries, olderEnd(older)).values()) {
    const ids = byCharacter.get(personalityId) ?? new Set<string>();
    for (const id of triggerIds) {
      ids.add(id);
    }
    byCharacter.set(personalityId, ids);
  }
  return new Map([...byCharacter].map(([personalityId, ids]) => [personalityId, [...ids]]));
}

/** The responder's trigger-message ids in the exchanges OUTSIDE the verbatim window. */
export function collectOlderExchangeTriggerIds(
  entries: RenderableEntry[],
  opts: { verbatimExchanges: number; responderPersonalityId: string | undefined }
): string[] {
  const { responderPersonalityId } = opts;
  if (responderPersonalityId === undefined) {
    return [];
  }
  return olderTriggerIdsByCharacter(entries, opts).get(responderPersonalityId) ?? [];
}

export interface SameChannelRenderCounts {
  /**
   * COMPLETED exchanges left untouched at the tail of the window. A trailing
   * run with no responder turn is not one of them, though it is kept verbatim.
   */
  verbatimExchanges: number;
  /** Replies, by any character, whose content was replaced by a stored summary. */
  summarized: number;
  /** Replies, by any character, in older exchanges that stayed verbatim for want of a usable summary. */
  fallbackVerbatim: number;
  /** Entries removed entirely. */
  omitted: number;
}

function zeroCounts(verbatimExchanges: number): SameChannelRenderCounts {
  return { verbatimExchanges, summarized: 0, fallbackVerbatim: 0, omitted: 0 };
}

/**
 * Render a single older-exchange entry under `'summarized'` mode. An entry with
 * no `trigger` (a user turn, any non-assistant role, a reply naming no
 * character) is kept unchanged by reference. A character reply resolves a
 * summary from that character's own lookup, walking its trigger candidates
 * from the user message nearest the reply backwards and taking the first hit;
 * on a miss it stays verbatim. The walk starts nearest because an earlier
 * candidate can belong to a reply that is missing from this history, so its
 * summary would describe an exchange the reader never sees next to this reply.
 */
function renderSummarizedEntry<T extends RenderableEntry>(
  entry: T,
  trigger: ReplyTrigger | undefined,
  summaries: CharacterSummaries,
  counts: SameChannelRenderCounts
): T {
  if (trigger === undefined) {
    return entry;
  }
  const characterSummaries = summaries.get(trigger.personalityId);
  for (let i = trigger.triggerIds.length - 1; i >= 0; i--) {
    const summary = characterSummaries?.get(trigger.triggerIds[i]);
    if (summary !== undefined && summary.length > 0) {
      counts.summarized++;
      // The summary replaces the content that this turn's image descriptions,
      // embeds and quotes described, so that metadata goes with it. Reactions
      // are about the turn rather than about its text, so they survive. The
      // forward attribution (`messageMetadata.forwardedFrom`) does not, so
      // `isForwarded` goes with it — a summary is not a forwarded snapshot,
      // and `renderHistoryEntryBody` keys its forwarded-quote wrapper on
      // `isForwarded === true`.
      const reactions = entry.messageMetadata?.reactions;
      return {
        ...entry,
        content: summary,
        renderedAs: 'summary',
        isForwarded: undefined,
        messageMetadata: reactions === undefined ? undefined : { reactions },
      };
    }
  }
  counts.fallbackVerbatim++;
  return entry;
}

/**
 * Apply the render mode to already-fetched history entries. Pure: never mutates
 * the input array or any input entry.
 */
export function applySameChannelRenderMode<T extends RenderableEntry>(
  entries: T[],
  opts: {
    mode: SameChannelRenderMode;
    verbatimExchanges: number;
    responderPersonalityId: string | undefined;
    summaries: CharacterSummaries;
  }
): { entries: T[]; counts: SameChannelRenderCounts } {
  const { older, tail } = partitionExchanges(entries, opts);
  // `older` never holds the unterminated run, so this is the completed count of
  // the tail — and `older.length +` it is the completed count of the whole array.
  const verbatimCompleted = completedCount(tail);

  if (opts.mode === 'both') {
    return { entries, counts: zeroCounts(older.length + verbatimCompleted) };
  }

  if (older.length === 0) {
    return { entries, counts: zeroCounts(verbatimCompleted) };
  }

  const counts = zeroCounts(verbatimCompleted);
  const result: T[] = [];
  const end = olderEnd(older);
  const triggers = replyTriggers(entries, end);

  for (let i = 0; i < end; i++) {
    const entry = entries[i];
    if (opts.mode === 'summarized') {
      result.push(renderSummarizedEntry(entry, triggers.get(i), opts.summaries, counts));
    } else if (roleEquals(entry.role, MessageRole.User)) {
      result.push(entry);
    } else {
      counts.omitted++;
    }
  }
  result.push(...entries.slice(end));

  return { entries: result, counts };
}

/** Resolves trigger Discord ids to one character's stored assistant summaries. */
export type FetchSummaries = (
  personalityId: string,
  triggerIds: string[]
) => Promise<Map<string, string>>;

/**
 * Run one summary lookup per character, in parallel. A lookup that rejects is
 * logged and leaves that character's replies without summaries. `allFailed` is
 * true when something rejected and nothing resolved.
 */
async function fetchCharacterSummaries(
  lookups: Map<string, string[]>,
  fetchSummaries: FetchSummaries
): Promise<{ summaries: CharacterSummaries; allFailed: boolean }> {
  const summaries = new Map<string, Map<string, string>>();
  let failed = 0;
  await Promise.all(
    [...lookups]
      // With no trigger ids nothing could resolve, so the query is skipped.
      .filter(([, triggerIds]) => triggerIds.length > 0)
      .map(async ([personalityId, triggerIds]) => {
        try {
          summaries.set(personalityId, await fetchSummaries(personalityId, triggerIds));
        } catch (err) {
          failed++;
          logger.warn(
            { err, personalityId },
            "Same-channel summary lookup failed; rendering that character's replies verbatim"
          );
        }
      })
  );
  return { summaries, allFailed: failed > 0 && summaries.size === 0 };
}

/**
 * Apply the render mode to the current channel, fetching the stored summaries
 * the 'summarized' arm needs. Fail-soft: a lookup failure logs and renders that
 * character verbatim rather than failing the turn, matching the other
 * enrichment fetches in the context path.
 */
export async function renderSameChannelHistory(
  entries: StructuredHistoryEntry[],
  opts: {
    mode: SameChannelRenderMode;
    verbatimExchanges: number;
    responderPersonalityId: string | undefined;
    fetchSummaries: FetchSummaries;
  }
): Promise<StructuredHistoryEntry[]> {
  if (opts.mode === 'both') {
    return entries;
  }

  let summaries: CharacterSummaries = new Map();
  if (opts.mode === 'summarized') {
    const fetched = await fetchCharacterSummaries(
      olderTriggerIdsByCharacter(entries, opts),
      opts.fetchSummaries
    );
    if (fetched.allFailed) {
      return entries;
    }
    summaries = fetched.summaries;
  }

  const { entries: rendered, counts } = applySameChannelRenderMode(entries, {
    mode: opts.mode,
    verbatimExchanges: opts.verbatimExchanges,
    responderPersonalityId: opts.responderPersonalityId,
    summaries,
  });

  logger.info(
    {
      mode: opts.mode,
      verbatimExchanges: counts.verbatimExchanges,
      summarized: counts.summarized,
      fallbackVerbatim: counts.fallbackVerbatim,
      omitted: counts.omitted,
      inputEntries: entries.length,
    },
    'Same-channel history rendered'
  );

  return rendered;
}
