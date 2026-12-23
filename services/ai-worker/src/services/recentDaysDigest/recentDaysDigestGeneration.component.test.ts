/**
 * Component test for `loadWindowRows` (PGLite), and one real chain from the
 * window load through the guarded store, the recap clear and re-selection.
 *
 * Pins the real Postgres JSONB filter against `conversation_history` so both
 * user and assistant rows carrying `incognito: true` (any kind or legacy), or a
 * stored `turnMode` that leaves no trace, stay out of the digest input window
 * while normal rows (NULL, `{}`, `incognito: false`) load in newest-first order.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import {
  selectDigestCandidatePairs,
  type DigestCandidatePair,
} from '@tzurot/common-types/services/recentDaysDigestSelection';
import { RECENT_DAYS_DIGEST_PROMPT_VERSION } from '@tzurot/common-types/constants/recentDaysDigest';
import { clearDigestsUsingRows } from '@tzurot/conversation-history';
import type { PGlite } from '@electric-sql/pglite';
import { buildPairGenerationContext, loadWindowRows } from './recentDaysDigestGeneration.js';
import { materializePendingRows, storeDigestSuccess } from './recentDaysDigestStore.js';

let pglite: PGlite;
let prisma: PrismaClient;

const OWNER_ID = '5a1b0f66-1111-4000-8000-000000000001';
const PERSONA_ID = '5a1b0f66-1111-4000-8000-000000000002';
const PERSONALITY_ID = '5a1b0f66-1111-4000-8000-000000000003';
const NOW = new Date('2026-09-18T12:00:00.000Z');

function minutesAgo(m: number): Date {
  return new Date(NOW.getTime() - m * 60_000);
}

function makePair(): DigestCandidatePair {
  return {
    personaId: PERSONA_ID,
    personalityId: PERSONALITY_ID,
    personalitySlug: 'nova',
    ownerId: OWNER_ID,
    ownerTimezone: 'UTC',
    personaName: 'Jules',
    personaPreferredName: null,
    personalityName: 'Nova',
    personalityDisplayName: null,
    epoch: null,
    newestRowAt: minutesAgo(5),
    windowRowCount: 3,
    digestId: null,
    digestStatus: null,
    digestAttempts: 0,
    sourceWatermark: null,
    generatedAt: null,
    requestedAt: null,
  };
}

async function seedRow(
  content: string,
  role: 'user' | 'assistant',
  createdAt: Date,
  messageMetadata?: Record<string, unknown> | null
): Promise<void> {
  if (messageMetadata === undefined) {
    await prisma.$executeRaw`
      INSERT INTO conversation_history
        (id, channel_id, personality_id, persona_id, role, content, created_at, updated_at)
      VALUES (gen_random_uuid(), 'ch-1', ${PERSONALITY_ID}::uuid, ${PERSONA_ID}::uuid,
              ${role}, ${content}, ${createdAt}::timestamptz, NOW())
    `;
    return;
  }
  const metaJson = messageMetadata === null ? null : JSON.stringify(messageMetadata);
  await prisma.$executeRaw`
    INSERT INTO conversation_history
      (id, channel_id, personality_id, persona_id, role, content, message_metadata, created_at, updated_at)
    VALUES (gen_random_uuid(), 'ch-1', ${PERSONALITY_ID}::uuid, ${PERSONA_ID}::uuid,
            ${role}, ${content}, ${metaJson}::jsonb, ${createdAt}::timestamptz, NOW())
  `;
}

beforeAll(async () => {
  pglite = createTestPGlite();
  await pglite.exec(loadPGliteSchema());
  prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) });
  await seedUserWithPersona(prisma, {
    userId: OWNER_ID,
    personaId: PERSONA_ID,
    discordId: '200000000000000009',
  });
  await prisma.$executeRaw`
    INSERT INTO personalities
      (id, name, slug, character_info, personality_traits, owner_id, updated_at)
    VALUES (${PERSONALITY_ID}::uuid, 'Nova', 'nova', 'info', 'traits', ${OWNER_ID}::uuid, NOW())
  `;
});

afterAll(async () => {
  await prisma.$disconnect();
  await pglite.close();
});

beforeEach(async () => {
  await prisma.$executeRaw`DELETE FROM conversation_history`;
  await prisma.$executeRaw`DELETE FROM persona_personality_digests`;
});

describe('a source row edited while a recap is generated (PGLite)', () => {
  it('refuses the store, and clearing the recap that used the row re-selects the pair', async () => {
    const now = new Date();
    await seedRow('first message', 'user', new Date(now.getTime() - 20 * 60_000), {});
    await seedRow('second message', 'assistant', new Date(now.getTime() - 10 * 60_000), {});
    // A row already edited once, so the first store proves editedAt round-trips.
    await prisma.$executeRaw`
      UPDATE conversation_history SET edited_at = ${now} WHERE content = 'first message'
    `;

    const ids = await materializePendingRows(prisma, [
      { personaId: PERSONA_ID, personalityId: PERSONALITY_ID, digestId: null },
    ]);
    const digestId = ids.get(`${PERSONA_ID}:${PERSONALITY_ID}`) as string;

    const readDigest = () =>
      prisma.personaPersonalityDigest.findUniqueOrThrow({ where: { id: digestId } });
    // Load the window, run `whileGenerating` in the model call's place, store.
    const generate = async (
      text: string,
      whileGenerating: (sourceRowIds: string[]) => Promise<void> = async () => {}
    ): Promise<number> => {
      const { requestedAt } = await readDigest();
      const rows = await loadWindowRows(prisma, makePair(), new Date());
      const { windowInput } = buildPairGenerationContext(makePair(), rows);
      await whileGenerating(windowInput.sourceRowIds);
      return storeDigestSuccess(prisma, {
        id: digestId,
        seenRequestedAt: requestedAt,
        text,
        model: 'z-ai/glm-5.2',
        promptVersion: RECENT_DAYS_DIGEST_PROMPT_VERSION,
        sourceWatermark: windowInput.sourceWatermark,
        windowStart: windowInput.windowStart,
        sourceRowCount: windowInput.sourceRowCount,
        sourceRowIds: windowInput.sourceRowIds,
        sourceRowEditedAts: windowInput.sourceRowEditedAts,
        sourceEpoch: null,
      });
    };
    const selectPairs = () =>
      selectDigestCandidatePairs(prisma, {
        personalitySlugs: [],
        everyone: true,
        onIds: [],
        offIds: [],
        promptVersion: RECENT_DAYS_DIGEST_PROMPT_VERSION,
        limit: 10,
        now: new Date(),
      });

    expect(await generate('first recap')).toBe(1);
    expect(await selectPairs()).toEqual([]);

    // The second generation reads the window, then a row changes before it stores.
    let editedId = '';
    const refused = await generate('recap of the old wording', async sourceRowIds => {
      editedId = sourceRowIds[1];
      await prisma.conversationHistory.update({
        where: { id: editedId },
        data: { content: 'a source message, reworded', editedAt: new Date() },
      });
    });
    expect(refused).toBe(0);
    expect((await readDigest()).digestText).toBe('first recap');

    await clearDigestsUsingRows(prisma, {
      personalityId: PERSONALITY_ID,
      rowIds: [editedId],
    });

    expect((await readDigest()).digestText).toBeNull();
    expect((await selectPairs()).map(p => p.digestId)).toEqual([digestId]);
  });
});

describe('loadWindowRows (PGLite)', () => {
  it('excludes incognito rows across kinds and roles while keeping normal metadata shapes', async () => {
    await seedRow('null metadata', 'user', minutesAgo(70), null);
    await seedRow('empty metadata', 'assistant', minutesAgo(60), {});
    await seedRow('explicit false', 'user', minutesAgo(50), { incognito: false });
    await seedRow('session user', 'user', minutesAgo(40), {
      incognito: true,
      incognitoKind: 'session',
    });
    await seedRow('session assistant', 'assistant', minutesAgo(35), {
      incognito: true,
      incognitoKind: 'session',
    });
    await seedRow('summon user', 'user', minutesAgo(30), {
      incognito: true,
      incognitoKind: 'summon',
    });
    await seedRow('summon assistant', 'assistant', minutesAgo(25), {
      incognito: true,
      incognitoKind: 'summon',
    });
    await seedRow('legacy assistant', 'assistant', minutesAgo(20), { incognito: true });

    const rows = await loadWindowRows(prisma, makePair(), NOW);

    expect(rows.map(r => r.content)).toEqual(['explicit false', 'empty metadata', 'null metadata']);
  });

  it('applies the stored turnMode to the window', async () => {
    const allOn = { usesPast: true, leavesTrace: true, knowsYou: true };
    await seedRow('ordinary older', 'user', minutesAgo(60), {});
    await seedRow('no trace', 'assistant', minutesAgo(50), {
      turnMode: { ...allOn, leavesTrace: false },
    });
    await seedRow('no past', 'user', minutesAgo(40), {
      turnMode: { ...allOn, usesPast: false },
    });
    await seedRow('malformed', 'assistant', minutesAgo(30), { turnMode: 'x' });
    await seedRow('ordinary newer', 'user', minutesAgo(20), {});

    const rows = await loadWindowRows(prisma, makePair(), NOW);

    expect(rows.map(r => r.content)).toEqual(['ordinary newer', 'no past', 'ordinary older']);
  });
});
