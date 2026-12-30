/**
 * One-time cleanup / backfill CLI for pre-existing owner-channel feedback posts.
 *
 * Scans FEEDBACK_CHANNEL_ID for embeds whose footer matches `feedback:<uuid>`,
 * cross-references `user_feedback` in PostgreSQL:
 *   - Live row with `owner_channel_message_id IS NULL` → backfill on `--apply`
 *   - Live row already linked → reported, skipped
 *   - Duplicate posts for the same live row → newest snowflake linked, extras
 *     reported (never silently deleted)
 *   - No row in DB (deleted by retention or account erasure) → orphan deleted
 *     on `--apply`
 *
 * Dry-run by default: prints counts + PII-free identifiers (`feedbackId`,
 * `messageId`, `timestamp`) only — never prints tokens, usernames, or content.
 */

import chalk from 'chalk';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { getPrismaForEnv } from '../memory/prisma-env.js';
import {
  type Environment,
  requireProductionConfirmation,
  validateEnvironment,
} from '../utils/env-runner.js';
import {
  defaultSleep,
  deleteDiscordMessage,
  fetchBotUserId,
  fetchChannelMessages,
  resolveDiscordCredentials,
  type DiscordChannelMessage,
  type DiscordEmbedLike,
} from './discord-rest.js';

const DB_QUERY_CHUNK_SIZE = 500;
const DELETE_PACE_MS = 500;

const FEEDBACK_FOOTER_PATTERN =
  /^feedback:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export interface MatchedFeedbackPost {
  feedbackId: string;
  messageId: string;
  timestamp: string;
}

export interface ExistingFeedbackRow {
  id: string;
  ownerChannelMessageId: string | null;
}

export interface FeedbackPostClassification {
  toBackfill: MatchedFeedbackPost[];
  alreadyLinked: MatchedFeedbackPost[];
  orphansToDelete: MatchedFeedbackPost[];
  duplicateLivePosts: MatchedFeedbackPost[];
}

export interface FeedbackPostsCleanupOptions {
  env: Environment;
  apply?: boolean;
  force?: boolean;
}

export interface FeedbackPostsCleanupDeps {
  prisma?: PrismaClient;
  fetch?: typeof globalThis.fetch;
  sleep?: (ms: number) => Promise<void>;
  credentials?: { discordToken: string; channelId: string };
}

export interface FeedbackPostsCleanupResult {
  dryRun: boolean;
  messagesScanned: number;
  skippedOtherAuthors: number;
  feedbackEmbedsMatched: number;
  unmatchedFeedbackTitledEmbeds: number;
  toBackfill: number;
  alreadyLinked: number;
  duplicateLivePosts: number;
  orphansToDelete: number;
  backfilled: number;
  deleted: number;
  alreadyGone: number;
  deleteFailed: number;
}

/** Extract the `feedback:<uuid>` ID from a message's embeds, or null if absent. */
export function extractFeedbackIdFromEmbeds(
  embeds: readonly DiscordEmbedLike[] | undefined
): string | null {
  if (embeds === undefined) {
    return null;
  }
  for (const embed of embeds) {
    const footerText = embed.footer?.text?.trim();
    if (footerText === undefined || footerText.length === 0) {
      continue;
    }
    const match = FEEDBACK_FOOTER_PATTERN.exec(footerText);
    if (match?.[1] !== undefined) {
      return match[1].toLowerCase();
    }
  }
  return null;
}

/** True when a message has a `New Feedback`-titled embed without a matching UUID footer. */
function hasUnmatchedFeedbackTitle(embeds: readonly DiscordEmbedLike[] | undefined): boolean {
  if (embeds === undefined) {
    return false;
  }
  return embeds.some(
    embed => typeof embed.title === 'string' && embed.title.includes('New Feedback')
  );
}

/** Compare two Discord snowflakes numerically via BigInt (descending: newest first). */
function compareSnowflakesDesc(a: string, b: string): number {
  try {
    const diff = BigInt(b) - BigInt(a);
    if (diff > 0n) return 1;
    if (diff < 0n) return -1;
    return 0;
  } catch {
    return b.localeCompare(a);
  }
}

/**
 * Extract feedback matches strictly from messages authored by `botUserId`.
 * Messages from other authors (including missing `author.id`) are counted in
 * `skippedOtherAuthors` and ignored completely.
 */
function extractOwnMatchedPosts(
  messages: readonly DiscordChannelMessage[],
  botUserId: string
): {
  matched: MatchedFeedbackPost[];
  unmatchedFeedbackTitledEmbeds: number;
  skippedOtherAuthors: number;
} {
  const matched: MatchedFeedbackPost[] = [];
  let unmatchedFeedbackTitledEmbeds = 0;
  let skippedOtherAuthors = 0;
  for (const message of messages) {
    if (message.author?.id !== botUserId) {
      skippedOtherAuthors += 1;
      continue;
    }
    const feedbackId = extractFeedbackIdFromEmbeds(message.embeds);
    if (feedbackId !== null) {
      matched.push({ feedbackId, messageId: message.id, timestamp: message.timestamp });
    } else if (hasUnmatchedFeedbackTitle(message.embeds)) {
      unmatchedFeedbackTitledEmbeds += 1;
    }
  }
  return { matched, unmatchedFeedbackTitledEmbeds, skippedOtherAuthors };
}

function classifyLivePostGroup(
  group: readonly MatchedFeedbackPost[],
  ownerChannelMessageId: string | null,
  result: FeedbackPostClassification
): void {
  const sorted = [...group].sort((a, b) => compareSnowflakesDesc(a.messageId, b.messageId));
  if (ownerChannelMessageId === null) {
    const newest = sorted[0];
    if (newest !== undefined) {
      result.toBackfill.push(newest);
    }
    if (sorted.length > 1) {
      result.duplicateLivePosts.push(...sorted.slice(1));
    }
    return;
  }

  const primary = sorted.find(post => post.messageId === ownerChannelMessageId) ?? sorted[0];
  if (primary !== undefined) {
    result.alreadyLinked.push(primary);
  }
  result.duplicateLivePosts.push(...sorted.filter(post => post !== primary));
}

/**
 * Classify matched feedback posts against existing DB rows.
 * For multiple posts sharing a live `feedbackId`:
 *   - If `ownerChannelMessageId` is already set and matches a post in the
 *     group, that stored post stays primary (`alreadyLinked`) and all other
 *     copies are reported as `duplicateLivePosts`.
 *   - Otherwise, the newest snowflake is primary and older copies are
 *     reported as `duplicateLivePosts` (never silently deleted).
 */
export function classifyFeedbackPosts(
  posts: readonly MatchedFeedbackPost[],
  existingRows: readonly ExistingFeedbackRow[]
): FeedbackPostClassification {
  const rowsById = new Map(existingRows.map(row => [row.id.toLowerCase(), row]));

  const postsByFeedbackId = new Map<string, MatchedFeedbackPost[]>();
  for (const post of posts) {
    const key = post.feedbackId.toLowerCase();
    const bucket = postsByFeedbackId.get(key);
    if (bucket === undefined) {
      postsByFeedbackId.set(key, [post]);
    } else {
      bucket.push(post);
    }
  }

  const result: FeedbackPostClassification = {
    toBackfill: [],
    alreadyLinked: [],
    orphansToDelete: [],
    duplicateLivePosts: [],
  };

  for (const [feedbackId, group] of postsByFeedbackId.entries()) {
    const existing = rowsById.get(feedbackId);
    if (existing === undefined) {
      result.orphansToDelete.push(...group);
      continue;
    }
    classifyLivePostGroup(group, existing.ownerChannelMessageId, result);
  }

  return result;
}

async function loadExistingFeedbackRows(
  prisma: PrismaClient,
  feedbackIds: readonly string[]
): Promise<ExistingFeedbackRow[]> {
  const uniqueIds = [...new Set(feedbackIds)];
  const rows: ExistingFeedbackRow[] = [];
  for (let i = 0; i < uniqueIds.length; i += DB_QUERY_CHUNK_SIZE) {
    const chunk = uniqueIds.slice(i, i + DB_QUERY_CHUNK_SIZE);
    const page = await prisma.userFeedback.findMany({
      where: { id: { in: chunk } },
      select: { id: true, ownerChannelMessageId: true },
      take: DB_QUERY_CHUNK_SIZE,
    });
    rows.push(...page);
  }
  return rows;
}

function printSummary(
  result: FeedbackPostsCleanupResult,
  classification: FeedbackPostClassification
): void {
  const modeLabel = result.dryRun ? 'DRY RUN (no changes written)' : 'APPLY';
  console.log(chalk.bold(`\nFeedback owner-channel posts cleanup — ${modeLabel}`));
  console.log(`  Messages scanned:              ${result.messagesScanned}`);
  console.log(`  Skipped (other authors):       ${result.skippedOtherAuthors}`);
  console.log(`  Feedback embeds matched:       ${result.feedbackEmbedsMatched}`);
  console.log(`  Unmatched "New Feedback" msgs: ${result.unmatchedFeedbackTitledEmbeds}`);
  console.log(`  Live rows to backfill:         ${result.toBackfill}`);
  console.log(`  Live rows already linked:      ${result.alreadyLinked}`);
  console.log(`  Duplicate live posts (kept):   ${result.duplicateLivePosts}`);
  console.log(`  Orphaned posts to delete:      ${result.orphansToDelete}`);

  if (classification.orphansToDelete.length > 0) {
    console.log(chalk.dim('\nOrphaned posts (feedbackId / messageId / timestamp):'));
    for (const item of classification.orphansToDelete) {
      console.log(`  - ${item.feedbackId}  msg=${item.messageId}  at=${item.timestamp}`);
    }
  }
  if (classification.duplicateLivePosts.length > 0) {
    console.log(chalk.yellow('\nDuplicate live posts (not deleted; review manually):'));
    for (const item of classification.duplicateLivePosts) {
      console.log(`  - ${item.feedbackId}  msg=${item.messageId}  at=${item.timestamp}`);
    }
  }
}

async function applyCleanupChanges(params: {
  prisma: PrismaClient;
  classification: FeedbackPostClassification;
  credentials: { discordToken: string; channelId: string };
  fetchImpl?: typeof globalThis.fetch;
  sleep: (ms: number) => Promise<void>;
  result: FeedbackPostsCleanupResult;
}): Promise<void> {
  const { prisma, classification, credentials, fetchImpl, sleep, result } = params;

  for (const item of classification.toBackfill) {
    const updated = await prisma.userFeedback.updateMany({
      where: { id: item.feedbackId, ownerChannelMessageId: null },
      data: { ownerChannelMessageId: item.messageId },
    });
    result.backfilled += updated.count;
  }

  for (let i = 0; i < classification.orphansToDelete.length; i += 1) {
    const item = classification.orphansToDelete[i];
    if (item === undefined) {
      continue;
    }
    if (i > 0) {
      await sleep(DELETE_PACE_MS);
    }
    const outcome = await deleteDiscordMessage({
      channelId: credentials.channelId,
      messageId: item.messageId,
      discordToken: credentials.discordToken,
      fetchImpl,
      sleep,
    });
    if (outcome === 'deleted') {
      result.deleted += 1;
    } else if (outcome === 'already_gone') {
      result.alreadyGone += 1;
    } else {
      result.deleteFailed += 1;
      console.warn(
        chalk.yellow(
          `  Failed to delete orphan message ${item.messageId} (feedbackId=${item.feedbackId})`
        )
      );
    }
  }

  console.log(
    chalk.green(
      `\nApplied: backfilled=${result.backfilled}, deleted=${result.deleted}, alreadyGone=${result.alreadyGone}, deleteFailed=${result.deleteFailed}`
    )
  );
}

/**
 * Scan FEEDBACK_CHANNEL_ID, backfill live user_feedback rows, and delete
 * orphaned owner-channel posts whose DB rows no longer exist.
 */
export async function runFeedbackPostsCleanup(
  options: FeedbackPostsCleanupOptions,
  deps: FeedbackPostsCleanupDeps = {}
): Promise<FeedbackPostsCleanupResult> {
  const apply = options.apply === true;
  if (deps.prisma === undefined) {
    validateEnvironment(options.env);
  }
  if (options.env === 'prod' && apply && options.force !== true) {
    await requireProductionConfirmation(
      'backfill feedback message IDs and delete orphaned feedback posts'
    );
  }

  const credentials = deps.credentials ?? resolveDiscordCredentials(options.env);
  const sleep = deps.sleep ?? defaultSleep;
  const conn = deps.prisma !== undefined ? null : await getPrismaForEnv(options.env);
  const prisma = deps.prisma ?? conn?.prisma;
  if (prisma === undefined) {
    throw new Error('Failed to initialize Prisma client');
  }

  try {
    const botUserId = await fetchBotUserId({
      discordToken: credentials.discordToken,
      fetchImpl: deps.fetch,
      sleep,
    });
    const messages = await fetchChannelMessages({
      channelId: credentials.channelId,
      discordToken: credentials.discordToken,
      fetchImpl: deps.fetch,
      sleep,
    });

    const { matched, unmatchedFeedbackTitledEmbeds, skippedOtherAuthors } = extractOwnMatchedPosts(
      messages,
      botUserId
    );

    const existingRows = await loadExistingFeedbackRows(
      prisma,
      matched.map(post => post.feedbackId)
    );
    const classification = classifyFeedbackPosts(matched, existingRows);

    const result: FeedbackPostsCleanupResult = {
      dryRun: !apply,
      messagesScanned: messages.length,
      skippedOtherAuthors,
      feedbackEmbedsMatched: matched.length,
      unmatchedFeedbackTitledEmbeds,
      toBackfill: classification.toBackfill.length,
      alreadyLinked: classification.alreadyLinked.length,
      duplicateLivePosts: classification.duplicateLivePosts.length,
      orphansToDelete: classification.orphansToDelete.length,
      backfilled: 0,
      deleted: 0,
      alreadyGone: 0,
      deleteFailed: 0,
    };

    printSummary(result, classification);

    if (apply) {
      await applyCleanupChanges({
        prisma,
        classification,
        credentials,
        fetchImpl: deps.fetch,
        sleep,
        result,
      });
    }
    return result;
  } finally {
    if (conn !== null) {
      await conn.disconnect();
    }
  }
}
