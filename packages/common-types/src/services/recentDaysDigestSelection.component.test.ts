/**
 * Component test: recent-days digest candidate selection (real SQL).
 *
 * The selection's whole point is a set of SQL comparisons a mock cannot
 * model faithfully — `IS DISTINCT FROM` against nulls, a strict `>` on the
 * watermark, and an OR/AND clause structure where a manual refresh bypasses
 * one gate but not the other. These run against PGlite so the assertions are
 * about Postgres, not about a mock's assumptions.
 */

import type { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '../generated/prisma/client.js';
import {
  partitionRecapSwitches,
  resolveRecentDaysRecap,
} from '../utils/characterMemorySwitches.js';
import {
  selectDigestCandidatePairs,
  loadDigestPairForDryRun,
} from './recentDaysDigestSelection.js';

const OWNER_ID = '4f9b0f66-0000-4000-8000-0000000000a0';
const PERSONA_ID = '4f9b0f66-0000-4000-8000-0000000000a1';
const NOW = new Date('2026-09-17T12:00:00.000Z');
const PROMPT_VERSION = 1;

let pglite: PGlite;
let prisma: PrismaClient;

/** Maps a fixture letter to a stable 2-digit hex suffix so letters past 'f'
 *  (g, h, i, j — used by the ordering fixture; k, l, m, n — used by the
 *  dead-pair re-admission fixtures) still produce a valid UUID. */
const LETTER_HEX: Record<string, string> = {
  a: '0a',
  b: '0b',
  c: '0c',
  d: '0d',
  e: '0e',
  f: '0f',
  g: '10',
  h: '11',
  i: '12',
  j: '13',
  k: '14',
  l: '15',
  m: '16',
  n: '17',
  o: '18',
  p: '19',
  q: '1a',
  r: '1b',
  s: '1c',
  t: '1d',
  u: '1e',
  v: '1f',
  w: '20',
  x: '21',
  y: '22',
};

function personalityId(letter: string): string {
  const hex = LETTER_HEX[letter];
  if (hex === undefined) {
    throw new Error(`No fixture hex mapped for letter ${letter}`);
  }
  return `4f9b0f66-1111-4000-8000-0000000000${hex}`;
}

async function seedPersonality(letter: string, slug: string): Promise<void> {
  await prisma.$executeRaw`
    INSERT INTO personalities
      (id, name, slug, character_info, personality_traits, owner_id, updated_at)
    VALUES (${personalityId(letter)}::uuid, ${`Char ${letter}`}, ${slug}, 'info', 'traits',
            ${OWNER_ID}::uuid, NOW())
  `;
}

async function seedHistoryRow(
  letter: string,
  createdAt: Date,
  opts: { role?: 'user' | 'assistant'; messageMetadata?: Record<string, unknown> | null } = {}
): Promise<void> {
  const role = opts.role ?? 'user';
  const metaJson =
    opts.messageMetadata === undefined
      ? undefined
      : opts.messageMetadata === null
        ? null
        : JSON.stringify(opts.messageMetadata);
  if (metaJson === undefined) {
    await prisma.$executeRaw`
      INSERT INTO conversation_history
        (id, channel_id, personality_id, persona_id, role, content, created_at, updated_at)
      VALUES (gen_random_uuid(), '1', ${personalityId(letter)}::uuid, ${PERSONA_ID}::uuid,
              ${role}, 'hello', ${createdAt}::timestamptz, NOW())
    `;
    return;
  }
  await prisma.$executeRaw`
    INSERT INTO conversation_history
      (id, channel_id, personality_id, persona_id, role, content, message_metadata, created_at, updated_at)
    VALUES (gen_random_uuid(), '1', ${personalityId(letter)}::uuid, ${PERSONA_ID}::uuid,
            ${role}, 'hello', ${metaJson}::jsonb, ${createdAt}::timestamptz, NOW())
  `;
}

interface DigestSeed {
  letter: string;
  status: string;
  attempts?: number;
  promptVersion: number;
  sourceWatermark: Date | null;
  generatedAt: Date | null;
  requestedAt: Date | null;
}

async function seedDigest(seed: DigestSeed): Promise<void> {
  await prisma.$executeRaw`
    INSERT INTO persona_personality_digests
      (id, persona_id, personality_id, digest_status, digest_attempts, digest_prompt_version,
       source_watermark, generated_at, requested_at, updated_at)
    VALUES (gen_random_uuid(), ${PERSONA_ID}::uuid, ${personalityId(seed.letter)}::uuid,
            ${seed.status}, ${seed.attempts ?? 0}, ${seed.promptVersion},
            ${seed.sourceWatermark}, ${seed.generatedAt}, ${seed.requestedAt}, NOW())
  `;
}

function hoursAgo(h: number): Date {
  return new Date(NOW.getTime() - h * 60 * 60_000);
}

function minutesAgo(m: number): Date {
  return new Date(NOW.getTime() - m * 60_000);
}

beforeAll(async () => {
  pglite = createTestPGlite();
  await pglite.exec(loadPGliteSchema());
  prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) });
  await seedUserWithPersona(prisma, {
    userId: OWNER_ID,
    personaId: PERSONA_ID,
    discordId: '200000000000000001',
  });
});

afterAll(async () => {
  await prisma.$disconnect();
  await pglite.close();
});

beforeEach(async () => {
  await prisma.$executeRaw`DELETE FROM persona_personality_digests`;
  await prisma.$executeRaw`DELETE FROM conversation_history`;
  await prisma.$executeRaw`DELETE FROM personalities`;
});

/**
 * The six pairs the canary enumerates. Each personality carries exactly one
 * source row, positioned relative to its own digest's watermark so the
 * per-case assertion isolates the clause it names.
 */
async function seedSixPairs(): Promise<void> {
  // (a) rows newer than watermark, generated 3h ago -> selected
  await seedPersonality('a', 'char-a');
  const newestA = hoursAgo(1);
  await seedHistoryRow('a', newestA);
  await seedDigest({
    letter: 'a',
    status: 'done',
    promptVersion: PROMPT_VERSION,
    sourceWatermark: new Date(newestA.getTime() - 1000),
    generatedAt: hoursAgo(3),
    requestedAt: null,
  });

  // (b) same but generated 30 min ago -> NOT selected (interval gate)
  await seedPersonality('b', 'char-b');
  const newestB = hoursAgo(1);
  await seedHistoryRow('b', newestB);
  await seedDigest({
    letter: 'b',
    status: 'done',
    promptVersion: PROMPT_VERSION,
    sourceWatermark: new Date(newestB.getTime() - 1000),
    generatedAt: minutesAgo(30),
    requestedAt: null,
  });

  // (c) generated 30 min ago, requested_at now -> selected (refresh bypasses interval)
  await seedPersonality('c', 'char-c');
  const newestC = hoursAgo(1);
  await seedHistoryRow('c', newestC);
  await seedDigest({
    letter: 'c',
    status: 'done',
    promptVersion: PROMPT_VERSION,
    sourceWatermark: newestC,
    generatedAt: minutesAgo(30),
    requestedAt: NOW,
  });

  // (d) personality not in the slug list passed to the query -> excluded
  await seedPersonality('d', 'char-d');
  await seedHistoryRow('d', hoursAgo(1));
  await seedDigest({
    letter: 'd',
    status: 'pending',
    promptVersion: PROMPT_VERSION,
    sourceWatermark: null,
    generatedAt: null,
    requestedAt: null,
  });

  // (e) dead, watermark EQUAL to the newest row -> NOT selected (strict >)
  await seedPersonality('e', 'char-e');
  const newestE = hoursAgo(1);
  await seedHistoryRow('e', newestE);
  await seedDigest({
    letter: 'e',
    status: 'dead',
    attempts: 3,
    promptVersion: PROMPT_VERSION,
    sourceWatermark: newestE,
    generatedAt: hoursAgo(3),
    requestedAt: null,
  });

  // (f) done, digest_prompt_version 0 (stale) -> selected on version mismatch
  await seedPersonality('f', 'char-f');
  const newestF = hoursAgo(1);
  await seedHistoryRow('f', newestF);
  await seedDigest({
    letter: 'f',
    status: 'done',
    promptVersion: 0,
    sourceWatermark: newestF,
    generatedAt: hoursAgo(3),
    requestedAt: null,
  });
}

describe('selectDigestCandidatePairs', () => {
  it('returns [] without querying when personalitySlugs is empty', async () => {
    const result = await selectDigestCandidatePairs(prisma, {
      personalitySlugs: [],
      everyone: false,
      onIds: [],
      offIds: [],
      promptVersion: PROMPT_VERSION,
      limit: 10,
      now: NOW,
    });
    expect(result).toEqual([]);
  });

  it('selects exactly (a), (c), (f) from the six-pair fixture', async () => {
    await seedSixPairs();
    const result = await selectDigestCandidatePairs(prisma, {
      personalitySlugs: ['char-a', 'char-b', 'char-c', 'char-e', 'char-f'],
      everyone: false,
      onIds: [],
      offIds: [],
      promptVersion: PROMPT_VERSION,
      limit: 10,
      now: NOW,
    });
    const slugs = result.map(r => r.personalitySlug).sort();
    expect(slugs).toEqual(['char-a', 'char-c', 'char-f']);
  });

  it('(a) rows newer than watermark, generated 3h ago -> selected', async () => {
    await seedSixPairs();
    const result = await selectDigestCandidatePairs(prisma, {
      personalitySlugs: ['char-a'],
      everyone: false,
      onIds: [],
      offIds: [],
      promptVersion: PROMPT_VERSION,
      limit: 10,
      now: NOW,
    });
    expect(result).toHaveLength(1);
  });

  it('(b) same but generated 30 min ago -> NOT selected', async () => {
    await seedSixPairs();
    const result = await selectDigestCandidatePairs(prisma, {
      personalitySlugs: ['char-b'],
      everyone: false,
      onIds: [],
      offIds: [],
      promptVersion: PROMPT_VERSION,
      limit: 10,
      now: NOW,
    });
    expect(result).toHaveLength(0);
  });

  it('(c) generated 30 min ago, requested_at now -> selected (refresh bypasses interval)', async () => {
    await seedSixPairs();
    const result = await selectDigestCandidatePairs(prisma, {
      personalitySlugs: ['char-c'],
      everyone: false,
      onIds: [],
      offIds: [],
      promptVersion: PROMPT_VERSION,
      limit: 10,
      now: NOW,
    });
    expect(result).toHaveLength(1);
  });

  it('(d) personality not in the slug list -> excluded even though its row and digest exist', async () => {
    await seedSixPairs();
    const result = await selectDigestCandidatePairs(prisma, {
      personalitySlugs: ['char-a', 'char-b', 'char-c', 'char-e', 'char-f'],
      everyone: false,
      onIds: [],
      offIds: [],
      promptVersion: PROMPT_VERSION,
      limit: 10,
      now: NOW,
    });
    expect(result.some(r => r.personalitySlug === 'char-d')).toBe(false);
  });

  it('(e) dead, watermark equal to the newest row -> NOT selected', async () => {
    await seedSixPairs();
    const result = await selectDigestCandidatePairs(prisma, {
      personalitySlugs: ['char-e'],
      everyone: false,
      onIds: [],
      offIds: [],
      promptVersion: PROMPT_VERSION,
      limit: 10,
      now: NOW,
    });
    expect(result).toHaveLength(0);
  });

  it('(f) done, prompt version 0 -> selected on version mismatch', async () => {
    await seedSixPairs();
    const result = await selectDigestCandidatePairs(prisma, {
      personalitySlugs: ['char-f'],
      everyone: false,
      onIds: [],
      offIds: [],
      promptVersion: PROMPT_VERSION,
      limit: 10,
      now: NOW,
    });
    expect(result).toHaveLength(1);
  });

  it('orders purge/refresh first, then never-generated, then oldest-generated-first', async () => {
    // never-generated pair
    await seedPersonality('g', 'char-g');
    await seedHistoryRow('g', hoursAgo(1));

    // older done pair, no refresh
    await seedPersonality('h', 'char-h');
    await seedHistoryRow('h', hoursAgo(1));
    await seedDigest({
      letter: 'h',
      status: 'done',
      promptVersion: 0,
      sourceWatermark: hoursAgo(1),
      generatedAt: hoursAgo(5),
      requestedAt: null,
    });

    // refreshed pair (requested_at > generated_at) — must sort first
    await seedPersonality('i', 'char-i');
    await seedHistoryRow('i', hoursAgo(1));
    await seedDigest({
      letter: 'i',
      status: 'done',
      promptVersion: PROMPT_VERSION,
      sourceWatermark: hoursAgo(1),
      generatedAt: hoursAgo(4),
      requestedAt: NOW,
    });

    const result = await selectDigestCandidatePairs(prisma, {
      personalitySlugs: ['char-g', 'char-h', 'char-i'],
      everyone: false,
      onIds: [],
      offIds: [],
      promptVersion: PROMPT_VERSION,
      limit: 10,
      now: NOW,
    });
    expect(result.map(r => r.personalitySlug)).toEqual(['char-i', 'char-g', 'char-h']);
  });

  it('respects the epoch: a row before the pair epoch does not count toward the window', async () => {
    await seedPersonality('j', 'char-j');
    const beforeEpoch = hoursAgo(2);
    await seedHistoryRow('j', beforeEpoch);
    await prisma.$executeRaw`
      INSERT INTO user_persona_history_configs
        (id, user_id, personality_id, persona_id, last_context_reset, updated_at)
      VALUES (gen_random_uuid(), ${OWNER_ID}::uuid, ${personalityId('j')}::uuid, ${PERSONA_ID}::uuid,
              ${NOW}::timestamptz, NOW())
    `;
    const result = await selectDigestCandidatePairs(prisma, {
      personalitySlugs: ['char-j'],
      everyone: false,
      onIds: [],
      offIds: [],
      promptVersion: PROMPT_VERSION,
      limit: 10,
      now: NOW,
    });
    expect(result).toHaveLength(0);
  });

  it('caps at limit', async () => {
    await seedSixPairs();
    const result = await selectDigestCandidatePairs(prisma, {
      personalitySlugs: ['char-a', 'char-b', 'char-c', 'char-e', 'char-f'],
      everyone: false,
      onIds: [],
      offIds: [],
      promptVersion: PROMPT_VERSION,
      limit: 1,
      now: NOW,
    });
    expect(result).toHaveLength(1);
  });

  it('(k) dead + refresh stamp + unchanged watermark -> NOT selected', async () => {
    await seedPersonality('k', 'char-k');
    const NEWEST = hoursAgo(1);
    await seedHistoryRow('k', NEWEST);
    await seedDigest({
      letter: 'k',
      status: 'dead',
      attempts: 3,
      promptVersion: PROMPT_VERSION,
      sourceWatermark: NEWEST,
      generatedAt: null,
      requestedAt: NOW,
    });
    const result = await selectDigestCandidatePairs(prisma, {
      personalitySlugs: ['char-k'],
      everyone: false,
      onIds: [],
      offIds: [],
      promptVersion: PROMPT_VERSION,
      limit: 10,
      now: NOW,
    });
    expect(result).toHaveLength(0);
  });

  it('(l) dead + stamp, but a source row NEWER than the watermark -> selected', async () => {
    await seedPersonality('l', 'char-l');
    const NEWEST = hoursAgo(1);
    await seedHistoryRow('l', NEWEST);
    await seedDigest({
      letter: 'l',
      status: 'dead',
      attempts: 3,
      promptVersion: PROMPT_VERSION,
      sourceWatermark: new Date(NEWEST.getTime() - 1000),
      generatedAt: null,
      requestedAt: NOW,
    });
    const result = await selectDigestCandidatePairs(prisma, {
      personalitySlugs: ['char-l'],
      everyone: false,
      onIds: [],
      offIds: [],
      promptVersion: PROMPT_VERSION,
      limit: 10,
      now: NOW,
    });
    expect(result).toHaveLength(1);
  });

  it('(m) dead, NO stamp, stale prompt version -> selected', async () => {
    await seedPersonality('m', 'char-m');
    const NEWEST = hoursAgo(1);
    await seedHistoryRow('m', NEWEST);
    await seedDigest({
      letter: 'm',
      status: 'dead',
      attempts: 3,
      promptVersion: 0,
      sourceWatermark: NEWEST,
      generatedAt: hoursAgo(3),
      requestedAt: null,
    });
    const result = await selectDigestCandidatePairs(prisma, {
      personalitySlugs: ['char-m'],
      everyone: false,
      onIds: [],
      offIds: [],
      promptVersion: PROMPT_VERSION,
      limit: 10,
      now: NOW,
    });
    expect(result).toHaveLength(1);
  });

  // Pins the strict `>` on the new group's watermark arm at the equality
  // boundary, and differs from (k) by reaching the interval group through
  // `requested_at > generated_at` rather than the `generated_at IS NULL` arm.
  it('(n) dead + stamp on a pair that once succeeded, watermark EQUAL to the newest row -> NOT selected', async () => {
    await seedPersonality('n', 'char-n');
    const NEWEST = hoursAgo(1);
    await seedHistoryRow('n', NEWEST);
    await seedDigest({
      letter: 'n',
      status: 'dead',
      attempts: 3,
      promptVersion: PROMPT_VERSION,
      sourceWatermark: NEWEST,
      generatedAt: hoursAgo(3),
      requestedAt: NOW,
    });
    const result = await selectDigestCandidatePairs(prisma, {
      personalitySlugs: ['char-n'],
      everyone: false,
      onIds: [],
      offIds: [],
      promptVersion: PROMPT_VERSION,
      limit: 10,
      now: NOW,
    });
    expect(result).toHaveLength(0);
  });
});

describe('loadDigestPairForDryRun', () => {
  it('a dead + not-due pair is excluded by selectDigestCandidatePairs but loads for the dry run', async () => {
    await seedPersonality('o', 'char-o');
    const newestO = hoursAgo(1);
    await seedHistoryRow('o', newestO);
    await seedDigest({
      letter: 'o',
      status: 'dead',
      attempts: 3,
      promptVersion: PROMPT_VERSION,
      sourceWatermark: newestO,
      generatedAt: minutesAgo(30),
      requestedAt: null,
    });

    const swept = await selectDigestCandidatePairs(prisma, {
      personalitySlugs: ['char-o'],
      everyone: false,
      onIds: [],
      offIds: [],
      promptVersion: PROMPT_VERSION,
      limit: 10,
      now: NOW,
    });
    expect(swept).toHaveLength(0);

    const dryRun = await loadDigestPairForDryRun(
      prisma,
      { personaId: PERSONA_ID, personalitySlug: 'char-o' },
      NOW
    );
    expect(dryRun).not.toBeNull();
    expect(dryRun?.personaId).toBe(PERSONA_ID);
    expect(dryRun?.personalitySlug).toBe('char-o');
    expect(dryRun?.digestStatus).toBe('dead');
  });

  it('an unknown slug returns null', async () => {
    const result = await loadDigestPairForDryRun(
      prisma,
      { personaId: PERSONA_ID, personalitySlug: 'no-such-personality' },
      NOW
    );
    expect(result).toBeNull();
  });

  it('a persona with no rows inside the window returns null', async () => {
    await seedPersonality('p', 'char-p');
    const result = await loadDigestPairForDryRun(
      prisma,
      { personaId: PERSONA_ID, personalitySlug: 'char-p' },
      NOW
    );
    expect(result).toBeNull();
  });

  it('excludes incognito rows (session, summon, legacy; user and assistant) from selection and watermark', async () => {
    // Pair q has ONLY incognito rows -> neither selectDigestCandidatePairs nor dry-run selects it
    await seedPersonality('q', 'char-q');
    await seedHistoryRow('q', hoursAgo(1), {
      role: 'user',
      messageMetadata: { incognito: true, incognitoKind: 'session' },
    });
    await seedHistoryRow('q', hoursAgo(1), {
      role: 'assistant',
      messageMetadata: { incognito: true, incognitoKind: 'session' },
    });
    await seedHistoryRow('q', hoursAgo(1), {
      role: 'user',
      messageMetadata: { incognito: true, incognitoKind: 'summon' },
    });
    await seedHistoryRow('q', hoursAgo(1), {
      role: 'assistant',
      messageMetadata: { incognito: true, incognitoKind: 'summon' },
    });
    await seedHistoryRow('q', hoursAgo(1), {
      role: 'assistant',
      messageMetadata: { incognito: true },
    });

    const onlyIncognito = await selectDigestCandidatePairs(prisma, {
      personalitySlugs: ['char-q'],
      everyone: false,
      onIds: [],
      offIds: [],
      promptVersion: PROMPT_VERSION,
      limit: 10,
      now: NOW,
    });
    expect(onlyIncognito).toHaveLength(0);
    expect(
      await loadDigestPairForDryRun(
        prisma,
        { personaId: PERSONA_ID, personalitySlug: 'char-q' },
        NOW
      )
    ).toBeNull();

    // Pair r has normal rows (NULL, {}, incognito:false) PLUS newer incognito rows ->
    // windowRowCount counts only the 3 normal rows and newestRowAt ignores the newer incognito rows
    await seedPersonality('r', 'char-r');
    const normalNewest = hoursAgo(3);
    await seedHistoryRow('r', hoursAgo(5), { role: 'user', messageMetadata: null });
    await seedHistoryRow('r', hoursAgo(4), { role: 'assistant', messageMetadata: {} });
    await seedHistoryRow('r', normalNewest, {
      role: 'user',
      messageMetadata: { incognito: false },
    });
    await seedHistoryRow('r', hoursAgo(1), {
      role: 'user',
      messageMetadata: { incognito: true, incognitoKind: 'session' },
    });
    await seedHistoryRow('r', minutesAgo(30), {
      role: 'assistant',
      messageMetadata: { incognito: true, incognitoKind: 'summon' },
    });

    const selected = await selectDigestCandidatePairs(prisma, {
      personalitySlugs: ['char-r'],
      everyone: false,
      onIds: [],
      offIds: [],
      promptVersion: PROMPT_VERSION,
      limit: 10,
      now: NOW,
    });
    expect(selected).toHaveLength(1);
    expect(selected[0].windowRowCount).toBe(3);
    expect(selected[0].newestRowAt.toISOString()).toBe(normalNewest.toISOString());

    // 3 = the NULL, {} and incognito:false rows.
    const dryRun = await loadDigestPairForDryRun(
      prisma,
      { personaId: PERSONA_ID, personalitySlug: 'char-r' },
      NOW
    );
    expect(dryRun?.windowRowCount).toBe(3);
  });

  it('applies the stored turnMode to selection and watermark', async () => {
    await seedPersonality('s', 'char-s');
    const allOn = { usesPast: true, leavesTrace: true, knowsYou: true };
    const noTrace = { ...allOn, leavesTrace: false };
    const normalNewest = hoursAgo(2);
    await seedHistoryRow('s', hoursAgo(6), { role: 'user', messageMetadata: {} });
    await seedHistoryRow('s', hoursAgo(5), {
      role: 'assistant',
      messageMetadata: { turnMode: noTrace },
    });
    await seedHistoryRow('s', hoursAgo(4), {
      role: 'user',
      messageMetadata: { turnMode: { ...allOn, usesPast: false } },
    });
    await seedHistoryRow('s', hoursAgo(3), {
      role: 'assistant',
      messageMetadata: { turnMode: 'x' },
    });
    await seedHistoryRow('s', normalNewest, { role: 'user', messageMetadata: {} });
    await seedHistoryRow('s', hoursAgo(1), {
      role: 'assistant',
      messageMetadata: { turnMode: noTrace },
    });

    const selected = await selectDigestCandidatePairs(prisma, {
      personalitySlugs: ['char-s'],
      everyone: false,
      onIds: [],
      offIds: [],
      promptVersion: PROMPT_VERSION,
      limit: 10,
      now: NOW,
    });
    const dryRun = await loadDigestPairForDryRun(
      prisma,
      { personaId: PERSONA_ID, personalitySlug: 'char-s' },
      NOW
    );

    expect(selected).toHaveLength(1);
    for (const pair of [selected[0], dryRun]) {
      expect(pair?.windowRowCount).toBe(3);
      expect(pair?.newestRowAt.toISOString()).toBe(normalNewest.toISOString());
    }
  });
});

describe('selectDigestCandidatePairs with per-character recap switches', () => {
  /** Every combination of explicit choice and list membership. */
  const COMBINATIONS = [
    { letter: 't', recap: 'on', listed: true },
    { letter: 'u', recap: 'on', listed: false },
    { letter: 'v', recap: 'off', listed: true },
    { letter: 'w', recap: 'off', listed: false },
    { letter: 'x', recap: undefined, listed: true },
    { letter: 'y', recap: undefined, listed: false },
  ] as const;

  async function seedDue(letter: string): Promise<void> {
    await seedPersonality(letter, `char-${letter}`);
    await seedHistoryRow(letter, hoursAgo(1));
  }

  it.each([
    { everyone: false, expected: ['char-t', 'char-u', 'char-x'] },
    { everyone: true, expected: ['char-t', 'char-u', 'char-x', 'char-y'] },
  ])(
    'agrees with resolveRecentDaysRecap on every combination (everyone $everyone)',
    async ({ everyone, expected }) => {
      for (const { letter } of COMBINATIONS) {
        await seedDue(letter);
      }
      const characterMemorySwitches = Object.fromEntries(
        COMBINATIONS.flatMap(({ letter, recap }) =>
          recap === undefined ? [] : [[personalityId(letter), { recap }]]
        )
      );
      const recentDaysDigestPersonalities = COMBINATIONS.filter(c => c.listed).map(
        c => `char-${c.letter}`
      );

      const result = await selectDigestCandidatePairs(prisma, {
        personalitySlugs: recentDaysDigestPersonalities,
        everyone,
        ...partitionRecapSwitches(characterMemorySwitches),
        promptVersion: PROMPT_VERSION,
        limit: 10,
        now: NOW,
      });

      const selected = new Set(result.map(r => r.personalityId));
      const fromQuery = COMBINATIONS.map(c => [c.letter, selected.has(personalityId(c.letter))]);
      const fromResolver = COMBINATIONS.map(c => [
        c.letter,
        resolveRecentDaysRecap(
          { id: personalityId(c.letter), slug: `char-${c.letter}` },
          {
            characterMemorySwitches,
            recentDaysDigestForEveryone: everyone,
            recentDaysDigestPersonalities,
          }
        ).enabled,
      ]);
      expect(fromQuery).toEqual(fromResolver);
      expect(result.map(r => r.personalitySlug).sort()).toEqual(expected);
    }
  );

  it('selects a pair with everyone on, an empty slug list and no switches', async () => {
    await seedDue('y');

    const result = await selectDigestCandidatePairs(prisma, {
      personalitySlugs: [],
      everyone: true,
      onIds: [],
      offIds: [],
      promptVersion: PROMPT_VERSION,
      limit: 10,
      now: NOW,
    });

    expect(result.map(r => r.personalitySlug)).toEqual(['char-y']);
  });

  it('selects a switched-on character when the slug list is empty', async () => {
    await seedDue('u');

    const result = await selectDigestCandidatePairs(prisma, {
      personalitySlugs: [],
      everyone: false,
      onIds: [personalityId('u')],
      offIds: [],
      promptVersion: PROMPT_VERSION,
      limit: 10,
      now: NOW,
    });

    expect(result.map(r => r.personalitySlug)).toEqual(['char-u']);
  });

  it('does not let a switched-off pair use up the limit', async () => {
    await seedDue('v');
    await seedDue('x');
    // The switched-off pair has no digest row, so it would sort first.
    await seedDigest({
      letter: 'x',
      status: 'done',
      promptVersion: 0,
      sourceWatermark: hoursAgo(1),
      generatedAt: hoursAgo(3),
      requestedAt: null,
    });

    const result = await selectDigestCandidatePairs(prisma, {
      personalitySlugs: ['char-v', 'char-x'],
      everyone: false,
      onIds: [],
      offIds: [personalityId('v')],
      promptVersion: PROMPT_VERSION,
      limit: 1,
      now: NOW,
    });

    expect(result.map(r => r.personalitySlug)).toEqual(['char-x']);
  });
});
