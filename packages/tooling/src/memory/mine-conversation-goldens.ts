/**
 * Conversation-goldens mining: pull REAL user turns (with their preceding
 * conversation window) from `conversation_history` so the retrieval re-baseline
 * can reproduce the EXACT production folded query offline.
 *
 * Why this exists: production folds the last few conversation turns into the
 * embedded retrieval query (`extractRecentHistoryWindow` + `buildSearchQuery`),
 * and both retrieval arms consume that folded string. The earlier A/B measured
 * the BARE message, which production never does — so it never measured real
 * production retrieval. These goldens carry each target user message PLUS the
 * turns that preceded it, so the eval can build the true folded query and run a
 * paired bare-vs-folded A/B.
 *
 * The mined output is LOCAL-ONLY (gitignored `reports/goldens-mining/`) — it
 * holds raw conversation content, strictly more sensitive than an entity swap
 * can launder. What gets committed is THIS miner (deterministic: same DB state →
 * same sample), never the goldens.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { leavesTraceSql } from '@tzurot/common-types/services/storedTurnModeSql';
import { resolveStoredTurnMode } from '@tzurot/common-types/utils/storedTurnMode';
import type { Environment } from '../utils/env-runner.js';
import { pickEvenlySpaced } from './sampling.js';

/** One prior turn in a target's fold window (the shape `extractRecentHistoryWindow` reads). */
export interface ConversationTurn {
  role: string;
  content: string;
  createdAt: string;
}

/** A retrieval golden: a real user message + the conversation that preceded it. */
export interface ConversationGolden {
  /** The target user message's id. */
  id: string;
  channelId: string;
  personaId: string;
  personalityId: string;
  /** The bare user message (the naive query). */
  message: string;
  /** The target's structured metadata (referenced messages / attachments) — for optional refs reconstruction. */
  messageMetadata: unknown;
  /** ISO timestamp of the target message. */
  createdAt: string;
  /** Coarse stratification label (see {@link classifyQueryStyle}). */
  style: QueryStyle;
  /** Up to `historyWindow` turns preceding the target, chronological — the fold input + guard timestamps. */
  priorHistory: ConversationTurn[];
}

/**
 * Coarse query-style buckets. This is a STRATIFICATION AID only — it ensures the
 * sample covers the shapes where folding should matter (short/reactive,
 * referential, compound), NOT a ground-truth label. The pooled judgment is the
 * real arbiter of whether folding helped; style just keeps the sample balanced.
 */
export type QueryStyle = 'short-reactive' | 'referential' | 'compound' | 'standalone';

export const QUERY_STYLES: readonly QueryStyle[] = [
  'short-reactive',
  'referential',
  'compound',
  'standalone',
] as const;

/** A message this short carries no retrievable meaning on its own — folding is its only hope. */
const SHORT_REACTIVE_MAX_WORDS = 4;

/** First-token demonstratives/pronouns: the message leans on an antecedent the bare text lacks. */
const REFERENTIAL_RE =
  /^(?:what about|how about|that|this|it|those|these|they|them|he|she|him|her)\b/i;

/** Coordinating conjunctions that join independent clauses (a compound signal when the message is long). */
const COMPOUND_CONJ_RE = /\b(?:and|but|because|so|then|also|plus|while|whereas)\b/i;

/** Minimum words before a conjunction counts as "compound" rather than incidental. */
const COMPOUND_MIN_WORDS = 12;

/**
 * Classify a message into a coarse style bucket for stratified sampling.
 *
 * Priority order matters: short-reactive (by length) → referential (leads with a
 * demonstrative) → compound (multi-clause) → standalone. The order puts the
 * folding-relevant shapes first so a message that qualifies for several lands in
 * the most interesting bucket.
 */
export function classifyQueryStyle(message: string): QueryStyle {
  const trimmed = message.trim();
  const words = trimmed.split(/\s+/).filter(word => word.length > 0);
  if (words.length <= SHORT_REACTIVE_MAX_WORDS) {
    return 'short-reactive';
  }
  if (REFERENTIAL_RE.test(trimmed)) {
    return 'referential';
  }
  const sentenceEnders = (trimmed.match(/[.!?]+/g) ?? []).length;
  if (
    sentenceEnders >= 2 ||
    (COMPOUND_CONJ_RE.test(trimmed) && words.length >= COMPOUND_MIN_WORDS)
  ) {
    return 'compound';
  }
  return 'standalone';
}

/** A classified candidate turn (content dropped — only what sampling needs). */
export interface StyleCandidate {
  id: string;
  createdAt: Date;
  style: QueryStyle;
}

/**
 * Per-style time-stratified sample. Each style is sampled independently up to
 * `perStyleQuota`, so every style is represented even when one dominates the raw
 * distribution. Returns selected candidate ids in style-then-time order.
 */
export function stratifiedStyleSample(
  candidates: StyleCandidate[],
  options: { perStyleQuota: number; buckets: number }
): string[] {
  const byStyle = new Map<QueryStyle, StyleCandidate[]>();
  for (const candidate of candidates) {
    const list = byStyle.get(candidate.style) ?? [];
    list.push(candidate);
    byStyle.set(candidate.style, list);
  }
  const selected: string[] = [];
  for (const style of QUERY_STYLES) {
    const pool = (byStyle.get(style) ?? [])
      .slice()
      // id tie-break keeps the sample deterministic even when createdAt collides
      // (bulk inserts / db-sync backfills) — the miner advertises a diffable re-mine.
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
    selected.push(
      ...pickEvenlySpaced(pool, options.perStyleQuota, options.buckets).map(
        candidate => candidate.id
      )
    );
  }
  return selected;
}

export interface MineConversationGoldensOptions {
  env: Environment;
  /** Discord snowflake of the owner whose conversations are minable (privacy scope). */
  ownerDiscordId: string;
  personaId: string;
  /** Target golden count across all styles (default 40). */
  sampleSize?: number;
  /** Raw prior-turn POOL captured per golden (default 50 = production's DEFAULT_MAX_MESSAGES
   * over-fetch bound). The fold slices only its tail (LTM_SEARCH_HISTORY_TURNS=3), so this is
   * the pool the fold draws from, NOT the fold size itself. */
  historyWindow?: number;
  outDir?: string;
}

const DEFAULT_SAMPLE_SIZE = 40;
const DEFAULT_HISTORY_WINDOW = 50;
const DEFAULT_OUT_DIR = 'reports/goldens-mining';
/** Below this, a message is degenerate noise (a stray keystroke), not a real reactive turn. */
const MIN_MESSAGE_CHARS = 3;
/** A golden needs at least this many prior turns for folding to change anything. */
const MIN_PRIOR_TURNS = 2;
/** Time buckets within a style — spreads the sample across the persona's history. */
const STRATA_BUCKETS = 8;

interface RawCandidateRow {
  id: string;
  channel_id: string;
  personality_id: string;
  content: string;
  message_metadata: unknown;
  created_at: Date;
}

interface RawTurnRow {
  role: string;
  content: string;
  created_at: Date;
  persona_id: string;
  message_metadata: unknown;
}

/**
 * Resolve the owner's full persona set from their Discord ID and verify the
 * requested `targetPersonaId` belongs to them. Mirrors `mine-voice-probes.ts`:
 * only the owner's own conversations may be mined, and a typo'd owner ID or
 * foreign persona ID fails loudly rather than silently mining nothing.
 */
export async function resolveOwnerPersonaSet(
  prisma: PrismaClient,
  ownerDiscordId: string,
  targetPersonaId: string
): Promise<Set<string>> {
  const users = await prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM users WHERE discord_id = ${ownerDiscordId}
  `;
  if (users.length === 0) {
    throw new Error(`No user row for discord_id ${ownerDiscordId} — check --owner.`);
  }
  const personas = await prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM personas WHERE owner_id = ${users[0].id}::uuid
  `;
  const ownerPersonaIds = new Set(personas.map(persona => persona.id));
  if (!ownerPersonaIds.has(targetPersonaId)) {
    throw new Error(
      `Persona ${targetPersonaId} does not belong to owner ${ownerDiscordId} — refusing to mine non-owner conversations.`
    );
  }
  return ownerPersonaIds;
}

function isIncognitoMetadata(metadata: unknown): boolean {
  const mode = resolveStoredTurnMode(metadata);
  return mode !== null && !mode.leavesTrace;
}

/** A classified candidate user turn with the content needed to build a golden. */
interface Candidate {
  id: string;
  channelId: string;
  personalityId: string;
  content: string;
  messageMetadata: unknown;
  createdAt: Date;
  style: QueryStyle;
}

/** The row-identity fields prior-history fetching needs (shared with the attachment miner). */
export interface PriorHistoryTarget {
  id: string;
  channelId: string;
  createdAt: Date;
}

/** The prior-turn window for one candidate, or why the candidate is dropped. */
export type PriorHistoryOutcome =
  | { ok: true; turns: ConversationTurn[] }
  | { ok: false; reason: 'short' | 'non-owner' | 'incognito' };

/**
 * Pull the preceding `historyWindow` turns in the candidate's CHANNEL — the
 * substrate production folds. Production's history source
 * (`ConversationHistoryService.getChannelHistoryWindow`) is channel-scoped and
 * applies no personalityId filter in its default configuration
 * (`shareHistoryAcrossPersonalities: 'always'`), so the fold sees cross-persona
 * context. It accepts an optional `personalityId` that opt-in isolation threads
 * through, but that is not the default and not what this mines against. Scoping
 * this by personality would silently diverge from prod on multi-persona channels
 * — exactly the cross-persona pronoun case folding most helps.
 * `extractRecentHistoryWindow` slices the tail of this window.
 *
 * Returns the turns, or the drop reason: `short` for too few prior turns,
 * `non-owner` for any non-owner persona turn in the channel window, `incognito`
 * for any turn in the window that leaves no trace (see `resolveStoredTurnMode`).
 */
export async function fetchPriorHistory(
  prisma: PrismaClient,
  candidate: PriorHistoryTarget,
  historyWindow: number,
  ownerPersonaIds: ReadonlySet<string>
): Promise<PriorHistoryOutcome> {
  const priorRows = await prisma.$queryRaw<RawTurnRow[]>`
    SELECT role, content, created_at, persona_id, message_metadata
    FROM conversation_history
    WHERE channel_id = ${candidate.channelId}
      AND deleted_at IS NULL
      AND (created_at, id) < (${candidate.createdAt}, ${candidate.id}::uuid)
    ORDER BY created_at DESC, id DESC
    LIMIT ${historyWindow}
  `;
  if (priorRows.length < MIN_PRIOR_TURNS) {
    return { ok: false, reason: 'short' };
  }
  // Privacy gate (matches mine-voice-probes.ts): drop the candidate outright if
  // ANY row in its channel window belongs to a non-owner persona or leaves no
  // trace — other users' messages and no-trace turns never reach goldens.
  if (priorRows.some(row => !ownerPersonaIds.has(row.persona_id))) {
    return { ok: false, reason: 'non-owner' };
  }
  if (priorRows.some(row => isIncognitoMetadata(row.message_metadata))) {
    return { ok: false, reason: 'incognito' };
  }
  return {
    ok: true,
    turns: priorRows
      .map(row => ({
        role: row.role,
        content: row.content,
        createdAt: new Date(row.created_at).toISOString(),
      }))
      .reverse(),
  };
}

export interface PriorHistoryDropCounts {
  short: number;
  nonOwner: number;
  incognito: number;
}

/**
 * Walk the over-sampled candidate ids, keeping one golden per candidate that has
 * enough prior history, up to `sampleSize` total and `perStyleQuota` per style.
 */
async function collectGoldens(
  prisma: PrismaClient,
  orderedIds: string[],
  candidateById: Map<string, Candidate>,
  opts: {
    personaId: string;
    ownerPersonaIds: ReadonlySet<string>;
    sampleSize: number;
    perStyleQuota: number;
    historyWindow: number;
  }
): Promise<{ goldens: ConversationGolden[]; drops: PriorHistoryDropCounts }> {
  const goldens: ConversationGolden[] = [];
  const perStyleCount = new Map<QueryStyle, number>();
  const drops: PriorHistoryDropCounts = { short: 0, nonOwner: 0, incognito: 0 };

  for (const id of orderedIds) {
    if (goldens.length >= opts.sampleSize) {
      break;
    }
    const candidate = candidateById.get(id);
    if (candidate === undefined) {
      continue;
    }
    const styleCount = perStyleCount.get(candidate.style) ?? 0;
    if (styleCount >= opts.perStyleQuota) {
      continue;
    }
    const outcome = await fetchPriorHistory(
      prisma,
      candidate,
      opts.historyWindow,
      opts.ownerPersonaIds
    );
    if (!outcome.ok) {
      if (outcome.reason === 'short') drops.short += 1;
      else if (outcome.reason === 'non-owner') drops.nonOwner += 1;
      else drops.incognito += 1;
      continue;
    }
    goldens.push({
      id: candidate.id,
      channelId: candidate.channelId,
      personaId: opts.personaId,
      personalityId: candidate.personalityId,
      message: candidate.content,
      messageMetadata: candidate.messageMetadata,
      createdAt: candidate.createdAt.toISOString(),
      style: candidate.style,
      priorHistory: outcome.turns,
    });
    perStyleCount.set(candidate.style, styleCount + 1);
  }

  return { goldens, drops };
}

/**
 * Mine conversation goldens from `conversation_history`. Fetches candidate user
 * turns, classifies + stratifies by style, then for each finalist pulls the
 * preceding conversation window (the fold input). Finalists without enough prior
 * history are dropped; over-sampling per style backfills the loss.
 */
export async function mineConversationGoldens(
  options: MineConversationGoldensOptions
): Promise<void> {
  const sampleSize = options.sampleSize ?? DEFAULT_SAMPLE_SIZE;
  const historyWindow = options.historyWindow ?? DEFAULT_HISTORY_WINDOW;
  const outDir = options.outDir ?? DEFAULT_OUT_DIR;

  const { getPrismaForEnv } = await import('./prisma-env.js');
  const { prisma, disconnect } = await getPrismaForEnv(options.env);

  try {
    const ownerPersonaIds = await resolveOwnerPersonaSet(
      prisma,
      options.ownerDiscordId,
      options.personaId
    );

    // Candidate user turns — the persona_id scope + 30-day retention window is the
    // bound (≈ a few thousand rows). Deliberately NO LIMIT: stratification needs the
    // full time range, so a LIMIT would bias the sample toward the DB's return order
    // (the same sanctioned-unbounded pattern as mine-goldens.ts; revisit if retention
    // ever grows unbounded). content feeds style classification; message_metadata
    // rides along here (not a per-finalist round-trip) since it's on the same row.
    // Chunked/normal all included: the fold operates on whatever the message was.
    const rawCandidates = await prisma.$queryRaw<RawCandidateRow[]>`
      SELECT id, channel_id, personality_id, content, message_metadata, created_at
      FROM conversation_history
      WHERE persona_id = ${options.personaId}::uuid
        AND role = 'user'
        AND deleted_at IS NULL
        AND ${leavesTraceSql('message_metadata')}
        AND length(content) >= ${MIN_MESSAGE_CHARS}
    `;

    const candidateById = new Map<string, Candidate>(
      rawCandidates.map(row => [
        row.id,
        {
          id: row.id,
          channelId: row.channel_id,
          personalityId: row.personality_id,
          content: row.content,
          messageMetadata: row.message_metadata,
          createdAt: new Date(row.created_at),
          style: classifyQueryStyle(row.content),
        },
      ])
    );
    const styleCandidates: StyleCandidate[] = [...candidateById.values()].map(candidate => ({
      id: candidate.id,
      createdAt: candidate.createdAt,
      style: candidate.style,
    }));
    console.log(`Candidate user turns: ${styleCandidates.length}`);
    logStyleDistribution('Candidate style distribution', styleCandidates);

    // Over-sample per style (2×) so prior-history drops don't starve a style below
    // quota. perStyleQuota distributes sampleSize across the 4 styles; the default 40
    // is exact (10 each). A sampleSize not divisible by 4 slightly favors earlier
    // styles in QUERY_STYLES order (the total-cap break in collectGoldens can short
    // the last style) — acceptable for a sampler where balance beats an exact count.
    const perStyleQuota = Math.ceil(sampleSize / QUERY_STYLES.length);
    const overSampleIds = stratifiedStyleSample(styleCandidates, {
      perStyleQuota: perStyleQuota * 2,
      buckets: STRATA_BUCKETS,
    });

    const { goldens, drops } = await collectGoldens(prisma, overSampleIds, candidateById, {
      personaId: options.personaId,
      ownerPersonaIds,
      sampleSize,
      perStyleQuota,
      historyWindow,
    });

    mkdirSync(outDir, { recursive: true });
    writeFileSync(
      join(outDir, 'conversation-goldens.json'),
      `${JSON.stringify({ goldens }, null, 2)}\n`
    );

    console.log(
      `\nWrote ${goldens.length} conversation goldens to ${outDir}/conversation-goldens.json` +
        ' (LOCAL-ONLY, gitignored)'
    );
    console.log(
      `Dropped candidates: shortHistory=${drops.short} (< ${MIN_PRIOR_TURNS} turns), ` +
        `nonOwnerWindow=${drops.nonOwner}, incognitoWindow=${drops.incognito}.`
    );
    logStyleDistribution(
      'Golden style distribution',
      goldens.map(golden => ({
        id: golden.id,
        createdAt: new Date(golden.createdAt),
        style: golden.style,
      }))
    );
  } finally {
    await disconnect();
  }
}

/** Console-only style histogram (no content — safe to print). */
function logStyleDistribution(label: string, candidates: StyleCandidate[]): void {
  const counts = new Map<QueryStyle, number>();
  for (const candidate of candidates) {
    counts.set(candidate.style, (counts.get(candidate.style) ?? 0) + 1);
  }
  const summary = QUERY_STYLES.map(style => `${style}=${counts.get(style) ?? 0}`).join(', ');
  console.log(`${label}: ${summary}`);
}
