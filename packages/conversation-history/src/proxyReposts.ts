/**
 * Tell a user message that PluralKit reposted from one that was really deleted.
 *
 * PluralKit deletes a person's message and posts a webhook copy, so the original
 * is missing from the next snapshot although the message still exists. A row that
 * has a copy is moved to it; a row whose fate is unknown stays live and is judged
 * again by the next sync. Every unknown defers, none forgets. The pinned tests are
 * in `proxyReposts.test.ts` and `proxyReposts.component.test.ts`.
 */

import { isValidDiscordId } from '@tzurot/common-types/constants/discord';
import { MessageRole } from '@tzurot/common-types/constants/message';
import { PLURALKIT_APP_ID } from '@tzurot/common-types/constants/proxyBots';
import { PROXY_REPOST, SYNC_LIMITS } from '@tzurot/common-types/constants/timing';
import { type ObservedSyncMessage } from '@tzurot/common-types/services/conversationSyncDiff';
import { type ProxyMessageLookup } from '@tzurot/common-types/services/pluralKitMessageLookup';
import { mainPoolTransactionOptions } from '@tzurot/common-types/services/poolConfig';
import { type Prisma, type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { snowflakeToMs } from '@tzurot/common-types/utils/snowflakeTime';
import { type TTLCache } from '@tzurot/common-types/utils/TTLCache';
import { lockHistoryRows } from './lockHistoryRows.js';

const logger = createLogger('proxy-reposts');

/** What is settled about a webhook post: its original's id, or null when it is no PluralKit copy. */
export interface SettledCopy {
  originalId: string | null;
}

/** Settled answers by copy id, kept by the caller between passes. */
export type SettledCopies = TTLCache<SettledCopy>;

interface MissingUserRow {
  id: string;
  discordMessageId: string[];
}

type ObservedRepostMessage = Pick<ObservedSyncMessage, 'id' | 'foreignWebhook'>;

interface JudgeInput {
  prisma: PrismaClient;
  lookup: ProxyMessageLookup;
  settled: SettledCopies;
  channelId: string;
  /** User rows whose Discord ids are all absent from the snapshot. */
  rows: MissingUserRow[];
  observedMessages: readonly ObservedRepostMessage[];
  /** The newest id the snapshot can speak for (inclusive); null when unknown. */
  upperBound: bigint | null;
  /** The current time in Unix milliseconds. */
  now: number;
}

/** Row ids by verdict. */
export interface RepostVerdicts {
  /** Reposted: the row now holds the copy's id. */
  kept: string[];
  /** Unknown: left live for the next sync. */
  deferred: string[];
  /** Deleted on Discord. */
  gone: string[];
}

interface RepostPair {
  copyId: string;
  originalId: string;
}

interface CopyAnswer extends SettledCopy {
  /** Whether PluralKit named the asked id as the copy. */
  exact: boolean;
}

/**
 * The lookups of one pass, over all its rows: each copy is asked at most once,
 * within the per-pass cap, and none after a rate limit.
 */
class PassLookups {
  calls = 0;
  /** Lookups that came back `unavailable`: the copy stays unknown this pass. */
  unavailable = 0;
  private rateLimited = false;
  private readonly answers = new Map<string, CopyAnswer | null>();

  constructor(private readonly input: Pick<JudgeInput, 'lookup' | 'settled' | 'now'>) {}

  /** The answer for one webhook post, or null when it is not settled. */
  async ask(copyId: string): Promise<CopyAnswer | null> {
    const remembered = this.input.settled.get(copyId);
    if (remembered !== null) {
      return { ...remembered, exact: true };
    }
    const asked = this.answers.get(copyId);
    if (asked !== undefined) {
      return asked;
    }
    if (this.rateLimited || this.calls >= PROXY_REPOST.MAX_LOOKUPS_PER_PASS) {
      return null;
    }
    this.calls++;
    // Set before the call, so a lookup that throws is not asked again this pass.
    this.answers.set(copyId, null);
    const answer = await this.fetchAnswer(copyId);
    this.answers.set(copyId, answer);
    if (answer?.exact === true) {
      this.input.settled.set(copyId, { originalId: answer.originalId });
    }
    return answer;
  }

  private async fetchAnswer(copyId: string): Promise<CopyAnswer | null> {
    const result = await this.input.lookup(copyId);
    if (result.kind === 'found') {
      return { originalId: result.originalId, exact: result.copyId === copyId };
    }
    if (result.kind === 'unavailable') {
      this.unavailable++;
      this.rateLimited ||= result.rateLimited;
      return null;
    }
    // A young copy may not be stored on PluralKit's side yet.
    const age = this.input.now - snowflakeToMs(BigInt(copyId));
    return age >= PROXY_REPOST.LOOKUP_GRACE_MS ? { originalId: null, exact: true } : null;
  }
}

/** The row's newest valid Discord id, or null when it has none. */
function newestId(row: MissingUserRow): bigint | null {
  let newest: bigint | null = null;
  for (const id of row.discordMessageId) {
    if (isValidDiscordId(id) && (newest === null || BigInt(id) > newest)) {
      newest = BigInt(id);
    }
  }
  return newest;
}

/** Whether a message may be a PluralKit copy, going by its marker. */
function mayBePluralKit({ id, foreignWebhook }: ObservedRepostMessage): boolean {
  if (foreignWebhook === undefined || !isValidDiscordId(id)) {
    return false;
  }
  const { applicationId } = foreignWebhook;
  return applicationId === undefined || applicationId === PLURALKIT_APP_ID;
}

/** The webhook posts that came shortly after `newest`, nearest first. */
function candidatesAfter(newest: bigint, webhookIds: bigint[]): string[] {
  const latest = snowflakeToMs(newest) + PROXY_REPOST.REPOST_WINDOW_MS;
  return webhookIds
    .filter(id => id > newest && snowflakeToMs(id) <= latest)
    .sort((a, b) => (a < b ? -1 : 1))
    .map(String);
}

/**
 * Which of `ids` are our own posts: ids stored on a character's reply in this
 * channel, deleted replies included. Throws when it cannot tell for all of them,
 * so an error does not turn our own post into a copy.
 */
async function ownPostIds(
  prisma: PrismaClient,
  channelId: string,
  ids: string[]
): Promise<Set<string>> {
  if (ids.length === 0) {
    return new Set();
  }
  const limit = SYNC_LIMITS.MAX_DISCORD_ID_LOOKUP;
  const replies = await prisma.conversationHistory.findMany({
    where: { channelId, role: MessageRole.Assistant, discordMessageId: { hasSome: ids } },
    select: { discordMessageId: true },
    take: limit + 1,
  });
  if (replies.length > limit) {
    throw new Error('Too many replies hold the candidate ids to rule out our own posts');
  }
  return new Set(replies.flatMap(reply => reply.discordMessageId));
}

type Decision = RepostPair | 'deferred' | 'gone';

/** Ask about each candidate until one is this row's copy. */
async function decideRow(
  row: MissingUserRow,
  newest: bigint,
  candidates: string[],
  { lookups, upperBound }: { lookups: PassLookups; upperBound: bigint | null }
): Promise<Decision> {
  let undecided = false;
  for (const copyId of candidates) {
    const answer = await lookups.ask(copyId);
    if (answer === null) {
      undecided = true;
      continue;
    }
    const { originalId, exact } = answer;
    if (originalId === null || !row.discordMessageId.includes(originalId)) {
      continue;
    }
    if (exact) {
      return { copyId, originalId };
    }
    // This row's original, under another copy: something is off, so ask again later.
    undecided = true;
  }
  // The copy may still lie past the end of the snapshot.
  const copyMayFollow =
    upperBound === null ||
    snowflakeToMs(newest) + PROXY_REPOST.REPOST_WINDOW_MS > snowflakeToMs(upperBound);
  return undecided || copyMayFollow ? 'deferred' : 'gone';
}

/** A decision for each row, in order. All lookups happen here, outside any transaction. */
async function decideRows(input: JudgeInput, lookups: PassLookups): Promise<Decision[]> {
  const { prisma, channelId, rows, observedMessages, upperBound } = input;
  const webhookIds = observedMessages.filter(mayBePluralKit).map(message => BigInt(message.id));
  const judged = rows.map(row => {
    const newest = newestId(row);
    return { row, newest, candidates: newest === null ? [] : candidatesAfter(newest, webhookIds) };
  });

  let own: Set<string> | null = null;
  try {
    const all = new Set(judged.flatMap(({ candidates }) => candidates));
    own = await ownPostIds(prisma, channelId, [...all]);
  } catch (err) {
    logger.error({ err, channelId }, 'Failed to rule out our own posts; deferring their rows');
  }

  const decisions: Decision[] = [];
  for (const { row, newest, candidates } of judged) {
    if (newest === null || (own === null && candidates.length > 0)) {
      decisions.push('deferred');
      continue;
    }
    try {
      const others = candidates.filter(id => own?.has(id) !== true);
      // Sequential on purpose: a match or a rate limit saves the later lookups.
      decisions.push(await decideRow(row, newest, others, { lookups, upperBound }));
    } catch (err) {
      logger.error({ err, channelId, messageId: row.id }, 'Failed to judge a missing message');
      decisions.push('deferred');
    }
  }
  return decisions;
}

/**
 * Judge the user rows a snapshot no longer shows, and move those PluralKit
 * reposted. A row is `gone` only when no webhook post in its repost window can be
 * its copy and the snapshot covers that whole window.
 */
export async function judgeMissingUserRows(input: JudgeInput): Promise<RepostVerdicts> {
  const { prisma, channelId, rows } = input;
  const verdicts: RepostVerdicts = { kept: [], deferred: [], gone: [] };
  if (rows.length === 0) {
    return verdicts;
  }
  const lookups = new PassLookups(input);
  const decisions = await decideRows(input, lookups);
  for (const [index, decision] of decisions.entries()) {
    const { id } = rows[index];
    if (typeof decision === 'string') {
      verdicts[decision].push(id);
      continue;
    }
    try {
      await moveRowsToCopy(prisma, { channelId, ...decision });
      verdicts.kept.push(id);
    } catch (err) {
      logger.error({ err, channelId, messageId: id }, 'Failed to move a reposted message');
      verdicts.deferred.push(id);
    }
  }

  const { kept, deferred, gone } = verdicts;
  if (kept.length > 0 || deferred.length > 0) {
    logger.info(
      {
        channelId,
        keptIds: kept,
        deferredIds: deferred,
        keptCount: kept.length,
        deferredCount: deferred.length,
        goneCount: gone.length,
        lookups: lookups.calls,
        lookupsUnavailable: lookups.unavailable,
      },
      'Kept missing user messages that were or may have been reposted'
    );
  }
  return verdicts;
}

/**
 * Point every live user row of a reposted message at its copy: every character's
 * and persona's row in the channel that holds `originalId`.
 *
 * The copy's id goes first, because readers take the first id as the message that
 * exists on Discord. The original's id stays, because memories and pending rows
 * are keyed on it. Running it again changes nothing. Returns how many rows moved.
 */
export async function moveRowsToCopy(
  prisma: PrismaClient,
  { channelId, originalId, copyId }: { channelId: string } & RepostPair
): Promise<number> {
  return prisma.$transaction(async tx => {
    const unmoved = {
      channelId,
      role: MessageRole.User,
      deletedAt: null,
      discordMessageId: { has: originalId },
      NOT: { discordMessageId: { has: copyId } },
    } satisfies Prisma.ConversationHistoryWhereInput;
    const found = await tx.conversationHistory.findMany({
      where: unmoved,
      select: { id: true },
      orderBy: { id: 'asc' },
      take: SYNC_LIMITS.MAX_MESSAGE_BATCH,
    });
    const ids = found.map(row => row.id);
    await lockHistoryRows(tx, ids);
    // Read again under the lock: a concurrent pass may have moved or deleted one.
    const rows = await tx.conversationHistory.findMany({
      where: { ...unmoved, id: { in: ids } },
      select: { id: true, discordMessageId: true },
      take: SYNC_LIMITS.MAX_MESSAGE_BATCH,
    });
    for (const row of rows) {
      await tx.conversationHistory.update({
        where: { id: row.id },
        data: { discordMessageId: { set: [copyId, ...row.discordMessageId] } },
      });
    }
    return rows.length;
  }, mainPoolTransactionOptions());
}
