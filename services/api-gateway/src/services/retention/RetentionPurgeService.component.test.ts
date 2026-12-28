/**
 * Component test: the eligibility predicate over REAL PGLite. Seeds a user for
 * every arm of D4 — eligible via each unreachable signal, plus one excluded by
 * each exemption — and asserts the cohort is EXACTLY the eligible set.
 *
 * This is the load-bearing proof for the whole purge branch: every later phase
 * (nag, purge) reads this same predicate, so an over-inclusive predicate here
 * would eventually erase someone it shouldn't.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { type Queue } from 'bullmq';
import { type PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { generateUserUuid } from '@tzurot/common-types/utils/deterministicUuid';
import { ORPHAN_SENTINEL_DISCORD_ID } from '@tzurot/common-types/constants/persona';
import { RetentionPurgeService } from './RetentionPurgeService.js';
import {
  countEligibleUsers,
  filterStillNotifyEligible,
  isStillEligibleForPurge,
  selectEligibleUsers,
  selectNotifyCohort,
} from './eligibility.js';
import type { PurgeScope } from './purgeScope.js';

const UNRESTRICTED: PurgeScope = { kind: 'unrestricted' };

const OLD = new Date('2020-01-01T00:00:00Z'); // far past the 180-day window
const RECENT = new Date(); // inside the window
const GRACE_EXPIRED_STAMP = new Date(Date.now() - 31 * 24 * 3600 * 1000); // past the 30-day grace
const IN_GRACE_STAMP = new Date(Date.now() - 5 * 24 * 3600 * 1000); // inside the grace window

/** Users, one per predicate arm. */
const ELIGIBLE_UNREACHABLE = 'c0407000-0000-4000-8000-000000000001';
const ELIGIBLE_GONE = 'c0407000-0000-4000-8000-000000000002';
const ACTIVE_RECENTLY = 'c0407000-0000-4000-8000-000000000003';
const REACHABLE = 'c0407000-0000-4000-8000-000000000004';
const SUPERUSER = 'c0407000-0000-4000-8000-000000000005';
const EXEMPT = 'c0407000-0000-4000-8000-000000000006';
const NEVER_STAMPED_YOUNG = 'c0407000-0000-4000-8000-000000000007';
const GRACE_EXPIRED_USER = 'c0407000-0000-4000-8000-000000000008';
const IN_GRACE_USER = 'c0407000-0000-4000-8000-000000000009';
const MID_GRACE_BUT_BOUNCED = 'c0407000-0000-4000-8000-00000000000a';
const BYSTANDER = 'c0407000-0000-4000-8000-00000000000b';
const CO_OWNER = 'c0407000-0000-4000-8000-00000000000c';
const NOTIFIED_EVIDENCE_LOST = 'c0407000-0000-4000-8000-00000000000d';

const PERSONALITY_SHARED = 'c0407000-0000-4000-8000-0000000000a1';
const PERSONALITY_SOLO = 'c0407000-0000-4000-8000-0000000000a2';
const OTHER_USER = 'c0407000-0000-4000-8000-0000000000b1';
const OTHER_PERSONA = 'c0407000-0000-4000-8000-0000000000b2';

let seq = 0;
const nextId = (): string =>
  `c0407000-0000-4000-8000-0000000001${(seq++).toString().padStart(2, '0')}`;

describe('RetentionPurgeService (component, PGLite)', () => {
  let pglite: PGlite;
  let prisma: PrismaClient;
  let service: RetentionPurgeService;

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;
    service = new RetentionPurgeService({ prisma }, UNRESTRICTED);

    const seed = async (userId: string, name: string): Promise<void> => {
      await seedUserWithPersona(prisma, {
        userId,
        personaId: nextId(),
        discordId: `9000000000000000${(seq + 10).toString().padStart(2, '0')}`,
        username: name,
        personaName: `${name} Persona`,
        personaContent: 'x',
      });
    };

    for (const [id, name] of [
      [ELIGIBLE_UNREACHABLE, 'unreachable'],
      [ELIGIBLE_GONE, 'goneaccount'],
      [ACTIVE_RECENTLY, 'activerecent'],
      [REACHABLE, 'reachable'],
      [SUPERUSER, 'superowner'],
      [EXEMPT, 'exemptuser'],
      [NEVER_STAMPED_YOUNG, 'youngnostamp'],
      [GRACE_EXPIRED_USER, 'graceexpired'],
      [IN_GRACE_USER, 'ingrace'],
      [MID_GRACE_BUT_BOUNCED, 'gracebounced'],
      [BYSTANDER, 'bystanderrow'],
      [CO_OWNER, 'coownergrant'],
      [NOTIFIED_EVIDENCE_LOST, 'gracefloor'],
    ] as const) {
      await seed(id, name);
    }
    await seedUserWithPersona(prisma, {
      userId: OTHER_USER,
      personaId: OTHER_PERSONA,
      discordId: '900000000000000099',
      username: 'otheractive',
      personaName: 'Other Persona',
      personaContent: 'x',
    });

    // Raw SQL for the retention columns: they're deliberately off the Prisma
    // client path in production (sync-LWW), and created_at needs forcing too.
    await prisma.$executeRaw`
      UPDATE users SET dm_undeliverable_since = ${OLD}, last_active_at = ${OLD}
      WHERE id = ${ELIGIBLE_UNREACHABLE}::uuid
    `;
    await prisma.$executeRaw`
      UPDATE users SET discord_account_gone_at = ${OLD}, last_active_at = ${OLD}
      WHERE id = ${ELIGIBLE_GONE}::uuid
    `;
    // Unreachable but ACTIVE recently → excluded (the flag alone isn't enough).
    await prisma.$executeRaw`
      UPDATE users SET dm_undeliverable_since = ${OLD}, last_active_at = ${RECENT}
      WHERE id = ${ACTIVE_RECENTLY}::uuid
    `;
    // Inactive but REACHABLE and DELIBERATE (opted-in stamp) → the notify
    // cohort, never the silent-purge arm.
    await prisma.$executeRaw`
      UPDATE users SET last_active_at = ${OLD}, notify_opted_in_at = ${OLD}
      WHERE id = ${REACHABLE}::uuid
    `;
    // Inactive, reachable, and BYSTANDER-shaped (no usage, no stamp, no
    // characters, only the auto-persona) → purges WITHOUT notice. This fixture
    // also represents the command-only-history class: slash commands leave no
    // durable per-user trace, so a browse-only user is indistinguishable from
    // a pure bystander in the data — the owner ruled both purge silently, and
    // the policy text describes the evidence bar, not command history.
    await prisma.$executeRaw`
      UPDATE users SET last_active_at = ${OLD} WHERE id = ${BYSTANDER}::uuid
    `;
    // Inactive, reachable, and holding a co-ownership GRANT on someone else's
    // character as the ONLY deliberate-use evidence (the grant row is inserted
    // below, after its personality exists). Inert in prod today (the sole
    // writer self-duplicates ownerId), but a real grantee must classify
    // deliberate — silent erasure would revoke live access to the granted
    // character. Mirrors findCrossUserReachIds' fourth arm.
    await prisma.$executeRaw`
      UPDATE users SET last_active_at = ${OLD} WHERE id = ${CO_OWNER}::uuid
    `;
    // Unreachable + inactive, but exempted two different ways → excluded.
    await prisma.$executeRaw`
      UPDATE users SET dm_undeliverable_since = ${OLD}, last_active_at = ${OLD}, is_superuser = true
      WHERE id = ${SUPERUSER}::uuid
    `;
    await prisma.$executeRaw`
      UPDATE users SET dm_undeliverable_since = ${OLD}, last_active_at = ${OLD}, retention_exempt = true
      WHERE id = ${EXEMPT}::uuid
    `;
    // Never stamped (NULL last_active_at) but created recently → the COALESCE
    // fallback must read created_at and EXCLUDE them.
    await prisma.$executeRaw`
      UPDATE users SET dm_undeliverable_since = ${OLD}, last_active_at = NULL, created_at = ${RECENT}
      WHERE id = ${NEVER_STAMPED_YOUNG}::uuid
    `;
    // Phase 3 (reachable branch): warned 31 days ago, silent since → the
    // grace-expired arm makes them purge-eligible with NO unreachable flag.
    await prisma.$executeRaw`
      UPDATE users SET retention_notified_at = ${GRACE_EXPIRED_STAMP}, last_active_at = ${OLD},
                       notify_opted_in_at = ${OLD}
      WHERE id = ${GRACE_EXPIRED_USER}::uuid
    `;
    // Warned 5 days ago → mid-grace: excluded from the purge cohort AND from
    // the notify (warning) cohort, counted in inGrace.
    await prisma.$executeRaw`
      UPDATE users SET retention_notified_at = ${IN_GRACE_STAMP}, last_active_at = ${OLD},
                       notify_opted_in_at = ${OLD}
      WHERE id = ${IN_GRACE_USER}::uuid
    `;
    // Mid-grace AND a later DM bounced: the unreachable arm makes them
    // purge-eligible NOW — they must count once (cohort, as unreachable),
    // never also in inGrace. The disjointness case from review round 1.
    await prisma.$executeRaw`
      UPDATE users SET retention_notified_at = ${IN_GRACE_STAMP}, dm_undeliverable_since = ${OLD},
                       last_active_at = ${OLD}, notify_opted_in_at = ${OLD}
      WHERE id = ${MID_GRACE_BUT_BOUNCED}::uuid
    `;
    // Mid-grace with ZERO deliberate-use evidence (no opt-in stamp seeded).
    // Unreachable via any app path today — the activity clear wipes the grace
    // stamp on any evidence-losing action — but a non-user path (TTL prune,
    // moderation removal) could produce it. The bystander arm's never-notified
    // gate keeps the 30-day floor unconditional: excluded from the cohort
    // until grace actually expires, still counted in inGrace.
    await prisma.$executeRaw`
      UPDATE users SET retention_notified_at = ${IN_GRACE_STAMP}, last_active_at = ${OLD}
      WHERE id = ${NOTIFIED_EVIDENCE_LOST}::uuid
    `;

    // Characters owned by the unreachable user: SHARED has another user's
    // memory (→ re-home), SOLO has none (→ delete).
    await prisma.$executeRaw`
      INSERT INTO personalities (id, name, slug, character_info, personality_traits, owner_id, updated_at)
      VALUES (${PERSONALITY_SHARED}::uuid, 'Shared', 'shared-cohort', 'c', 'Warm', ${ELIGIBLE_UNREACHABLE}::uuid, NOW()),
             (${PERSONALITY_SOLO}::uuid, 'Solo', 'solo-cohort', 'c', 'Quiet', ${ELIGIBLE_UNREACHABLE}::uuid, NOW())
    `;
    await prisma.memory.create({
      data: {
        id: nextId(),
        personaId: OTHER_PERSONA,
        personalityId: PERSONALITY_SHARED,
        content: 'other-user-with-shared',
        senders: ['otheractive'],
      },
    });
    // CO_OWNER's grant (see the fixture comment above): a personality_owners
    // row naming a user other than the personality's owner.
    await prisma.$executeRaw`
      INSERT INTO personality_owners (personality_id, user_id, role, created_at, updated_at)
      VALUES (${PERSONALITY_SHARED}::uuid, ${CO_OWNER}::uuid, 'co-owner', NOW(), NOW())
    `;
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  });

  it('selects exactly the unreachable, gone, and grace-expired cohort', async () => {
    const cohort = await service.selectPurgeCohort();

    expect(cohort.map(row => row.userId).sort()).toEqual(
      [
        ELIGIBLE_UNREACHABLE,
        ELIGIBLE_GONE,
        GRACE_EXPIRED_USER,
        MID_GRACE_BUT_BOUNCED,
        BYSTANDER,
      ].sort()
    );
    // Every exclusion is load-bearing — name them so a regression is legible.
    const ids = cohort.map(row => row.userId);
    expect(ids).not.toContain(ACTIVE_RECENTLY); // active again
    expect(ids).not.toContain(REACHABLE); // reachable + DELIBERATE, never warned
    expect(ids).not.toContain(IN_GRACE_USER); // warned, grace window still running
    expect(ids).not.toContain(SUPERUSER); // bot owner
    expect(ids).not.toContain(EXEMPT); // retention_exempt (also the orphan sentinel)
    expect(ids).not.toContain(NEVER_STAMPED_YOUNG); // NULL last_active_at → created_at fallback
    expect(ids).not.toContain(CO_OWNER); // a co-ownership grant is deliberate use, never bystander
    // The grace floor is unconditional: a served notice blocks the bystander
    // arm even when every deliberate-use signal is gone.
    expect(ids).not.toContain(NOTIFIED_EVIDENCE_LOST);
  });

  it('labels each eligible user with the signal that made them eligible', async () => {
    const cohort = await service.selectPurgeCohort();
    const byId = new Map(cohort.map(row => [row.userId, row.reason]));

    expect(byId.get(ELIGIBLE_UNREACHABLE)).toBe('unreachable');
    expect(byId.get(ELIGIBLE_GONE)).toBe('account_gone');
    expect(byId.get(GRACE_EXPIRED_USER)).toBe('grace_expired');
    // Precedence in real SQL: the unreachable stamp outranks the grace clock.
    expect(byId.get(MID_GRACE_BUT_BOUNCED)).toBe('unreachable');
    // A never-used row qualifies by that fact alone — no notice, no stamps.
    expect(byId.get(BYSTANDER)).toBe('bystander');
  });

  it('threads each seeded username through to the preview rows', async () => {
    // End-to-end pin of the identity token the operator surfaces render beside
    // the id: real column → the cohort SELECT → toCohortRow → buildPreview.
    // Keyed on the two reasons exactly one seeded user holds.
    const preview = await service.buildPreview();

    expect(preview.users.find(user => user.reason === 'account_gone')?.username).toBe(
      'goneaccount'
    );
    expect(preview.users.find(user => user.reason === 'bystander')?.username).toBe('bystanderrow');
  });

  it('reports the character split and userbase share in the preview', async () => {
    const preview = await service.buildPreview();

    const unreachable = preview.users.find(user => user.reason === 'unreachable');
    // SHARED has another user's memory → re-home; SOLO has none → delete.
    expect(unreachable?.ownedCharacters).toEqual({ toDelete: 1, toReHome: 1 });
    expect(preview.totals.charactersToDelete).toBe(1);
    expect(preview.totals.charactersToReHome).toBe(1);

    expect(preview.totals.eligibleCount).toBe(5);
    expect(preview.totals.userbaseCount).toBe(14);
    // 5/14 ≈ 35.7% — over the 15% warn line, so the breaker annotation fires.
    expect(preview.totals.percentOfUserbase).toBe(35.7);
    expect(preview.totals.breakerWarning).toBe(true);
    // Reachable-branch pipeline: REACHABLE and CO_OWNER await a warning;
    // IN_GRACE_USER and NOTIFIED_EVIDENCE_LOST are mid-grace (the latter
    // exactly once — the grace floor keeps it out of the cohort); and
    // grace_expired is the labeled subset of the cohort above.
    // MID_GRACE_BUT_BOUNCED is in the cohort (unreachable) and must NOT also
    // count as in-grace — the counts partition, never double-report.
    expect(preview.totals.reachableToNotify).toBe(2);
    expect(preview.totals.inGrace).toBe(2);
    expect(preview.totals.graceExpired).toBe(1);
    expect(preview.totals.bystander).toBe(1);
  });

  it('selects the notify cohort disjoint from the purge cohort (real SQL)', async () => {
    const cohort = await selectNotifyCohort(prisma, null);

    // REACHABLE (opt-in stamp) and CO_OWNER (grant arm): inactive ≥180d, no
    // unreachable stamps, never warned, and DELIBERATE. Everyone warned,
    // flagged, exempt, young, recently active, or bystander-shaped is out —
    // bystanders purge without notice.
    expect(cohort.map(row => row.userId).sort()).toEqual([REACHABLE, CO_OWNER].sort());
  });

  it('narrows the notify cohort by the outbound-DM allowlist in SQL', async () => {
    const reachableRow = await prisma.user.findUnique({ where: { id: REACHABLE } });
    const someoneElse = new Set(['100000000000000001']);

    expect(await selectNotifyCohort(prisma, someoneElse)).toEqual([]);
    const narrowed = await selectNotifyCohort(prisma, new Set([reachableRow!.discordId]));
    expect(narrowed.map(row => row.userId)).toEqual([REACHABLE]);
  });

  it('narrows the purge cohort by an explicit scope allowlist in SQL', async () => {
    // ELIGIBLE_UNREACHABLE and ELIGIBLE_GONE are both purge-eligible (the
    // unreachable and account_gone arms) — scoping to just the first one's
    // Discord id must select exactly that one, excluding the other real
    // eligible row rather than merely a hypothetical non-member.
    const insideRow = await prisma.user.findUnique({ where: { id: ELIGIBLE_UNREACHABLE } });
    const outsideRow = await prisma.user.findUnique({ where: { id: ELIGIBLE_GONE } });
    expect(insideRow).not.toBeNull();
    expect(outsideRow).not.toBeNull();
    const insideAllowlist = new Set([insideRow!.discordId]);

    const narrowed = await selectEligibleUsers(prisma, insideAllowlist);
    expect(narrowed.map(row => row.userId)).toEqual([ELIGIBLE_UNREACHABLE]);
    expect(await countEligibleUsers(prisma, insideAllowlist)).toBe(1);

    expect(await selectEligibleUsers(prisma, new Set())).toEqual([]);
    expect(await countEligibleUsers(prisma, new Set())).toBe(0);
  });

  it('filterStillNotifyEligible drops users who no longer qualify (real SQL)', async () => {
    const eligible = await filterStillNotifyEligible(prisma, [
      REACHABLE,
      CO_OWNER, // deliberate via the grant arm — stays notify-eligible
      IN_GRACE_USER, // already warned
      ACTIVE_RECENTLY, // unreachable-stamped
      BYSTANDER, // never deliberately used the bot — silent-purge arm, no DM
    ]);

    expect(eligible).toEqual(new Set([REACHABLE, CO_OWNER]));
  });
});

/**
 * The destructive path, end to end over real PGLite: a genuine cascade, the
 * real re-home, the real audit write, and the real tombstone triggers.
 *
 * Its own PGLite instance — the predicate suite above asserts on a fixed
 * userbase, and purging inside it would delete the fixtures the later
 * assertions read.
 */
describe('RetentionPurgeService.purgeUser (component, PGLite)', () => {
  const DEPARTED = 'c0407100-0000-4000-8000-000000000001';
  const DEPARTED_PERSONA = 'c0407100-0000-4000-8000-000000000002';
  const SURVIVOR = 'c0407100-0000-4000-8000-000000000003';
  const SURVIVOR_PERSONA = 'c0407100-0000-4000-8000-000000000004';
  const SHARED_CHAR = 'c0407100-0000-4000-8000-0000000000a1';
  const SOLO_CHAR = 'c0407100-0000-4000-8000-0000000000a2';
  const GRANTED_CHAR = 'c0407100-0000-4000-8000-0000000000a3';
  const DEPARTED_DISCORD = '900000000000000201';
  const SURVIVOR_DISCORD = '900000000000000202';
  const SENTINEL_ID = generateUserUuid(ORPHAN_SENTINEL_DISCORD_ID);
  const OLD_ISO = '2020-01-01T00:00:00Z';

  let pseq = 0;
  const pid = (): string =>
    `c0407100-0000-4000-8000-0000000003${(pseq++).toString().padStart(2, '0')}`;

  let pglite: PGlite;
  let prisma: PrismaClient;
  let service: RetentionPurgeService;
  const queueAdd = vi.fn().mockResolvedValue({ id: 'job' });

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;
    service = new RetentionPurgeService(
      { prisma, aiQueue: { add: queueAdd } as unknown as Queue },
      UNRESTRICTED
    );

    await seedUserWithPersona(prisma, {
      userId: DEPARTED,
      personaId: DEPARTED_PERSONA,
      discordId: DEPARTED_DISCORD,
      username: 'departeduser',
      personaName: 'Departed Persona',
      personaContent: 'x',
    });
    await seedUserWithPersona(prisma, {
      userId: SURVIVOR,
      personaId: SURVIVOR_PERSONA,
      discordId: SURVIVOR_DISCORD,
      username: 'survivoruser',
      personaName: 'Survivor Persona',
      personaContent: 'x',
    });

    // Filler users so the cohort is a plausible SHARE of the userbase. Without
    // them 1 eligible of 2 users is 50%, which correctly trips the hard-ceiling
    // breaker and blocks every purge in this suite — the breaker doing its job,
    // but not what these tests are here to prove (the unit suite pins that).
    for (let i = 0; i < 8; i++) {
      await seedUserWithPersona(prisma, {
        userId: pid(),
        personaId: pid(),
        discordId: `90000000000000031${String(i)}`,
        username: `filler${String(i)}`,
        personaName: `Filler ${String(i)} Persona`,
        personaContent: 'x',
      });
    }

    await prisma.$executeRaw`
      UPDATE users SET dm_undeliverable_since = ${OLD_ISO}::timestamptz,
                       last_active_at = ${OLD_ISO}::timestamptz
      WHERE id = ${DEPARTED}::uuid
    `;

    await prisma.$executeRaw`
      INSERT INTO personalities (id, name, slug, character_info, personality_traits, owner_id, updated_at)
      VALUES (${SHARED_CHAR}::uuid, 'Shared', 'shared-purge', 'c', 'Warm', ${DEPARTED}::uuid, NOW()),
             (${SOLO_CHAR}::uuid, 'Solo', 'solo-purge', 'c', 'Quiet', ${DEPARTED}::uuid, NOW()),
             (${GRANTED_CHAR}::uuid, 'Granted', 'granted-purge', 'c', 'Shy', ${DEPARTED}::uuid, NOW())
    `;
    // GRANTED_CHAR has an explicit co-ownership GRANT and zero activity — the
    // one case only the personality_owners reach arm can catch. Its whole point
    // is a co-owner who hasn't chatted yet: every activity-based arm sees
    // nothing, so without the grant arm this character would be DELETED,
    // silently revoking live access. Inert in production today (the sole writer
    // inserts userId === ownerId), which is why it needs a real-DB assertion.
    await prisma.$executeRaw`
      INSERT INTO personality_owners (personality_id, user_id, created_at, updated_at)
      VALUES (${GRANTED_CHAR}::uuid, ${SURVIVOR}::uuid, NOW(), NOW())
    `;
    // The survivor's data on the shared character is what makes it cross-user.
    await prisma.memory.create({
      data: {
        id: pid(),
        personaId: SURVIVOR_PERSONA,
        personalityId: SHARED_CHAR,
        content: 'survivor-with-shared',
        senders: ['survivoruser'],
      },
    });
    // Conversation history on the SOLO character: it cascades with the account,
    // and the tombstone trigger must capture it (D8's purge-side proof).
    await prisma.conversationHistory.create({
      data: {
        id: pid(),
        personaId: DEPARTED_PERSONA,
        personalityId: SOLO_CHAR,
        role: 'user',
        content: 'departed-solo-chat',
        channelId: '700000000000000001',
      },
    });
    // A clean slate so the assertions read this purge's tombstones, not the
    // seeding's.
    await prisma.$executeRawUnsafe('DELETE FROM "sync_tombstones"');
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  });

  it('a scope allowlist not containing the target skips it, leaving the row untouched', async () => {
    // Runs BEFORE the destructive test below so DEPARTED still exists to
    // prove it survives — a service constructed with a scope that excludes it.
    const scopedService = new RetentionPurgeService(
      { prisma },
      { kind: 'allowlist', discordIds: new Set(['900000000000000999']) }
    );

    const outcome = await scopedService.purgeUser({
      discordId: DEPARTED_DISCORD,
      runContext: 'component-test',
    });

    expect(outcome).toEqual({
      status: 'skipped',
      discordId: DEPARTED_DISCORD,
      reason: 'outside_allowlist',
    });
    expect(await prisma.user.findUnique({ where: { id: DEPARTED } })).not.toBeNull();
  });

  it('erases the account, re-homes the shared character, and logs the purge', async () => {
    const outcome = await service.purgeUser({
      discordId: DEPARTED_DISCORD,
      runContext: 'component-test',
    });

    expect(outcome).toMatchObject({
      status: 'purged',
      charactersDeleted: 1,
      charactersReHomed: 2,
    });

    expect(await prisma.user.findUnique({ where: { id: DEPARTED } })).toBeNull();
    expect(await prisma.personality.findUnique({ where: { id: SOLO_CHAR } })).toBeNull();

    const shared = await prisma.personality.findUnique({ where: { id: SHARED_CHAR } });
    expect(shared?.ownerId).toBe(SENTINEL_ID);
    expect(shared?.originalOwnerDiscordId).toBe(DEPARTED_DISCORD);

    // The grant-only character survives too — proving the personality_owners
    // arm works against a real database, not just in the SQL-text assertion.
    const granted = await prisma.personality.findUnique({ where: { id: GRANTED_CHAR } });
    expect(granted?.ownerId).toBe(SENTINEL_ID);
    expect(granted?.originalOwnerDiscordId).toBe(DEPARTED_DISCORD);

    // The survivor is untouched — the whole reason re-homing exists.
    expect(await prisma.user.findUnique({ where: { id: SURVIVOR } })).not.toBeNull();
    expect(await prisma.memory.count({ where: { content: 'survivor-with-shared' } })).toBe(1);

    // The ledger row settled: committed, and the off-DB cleanup ran to
    // completion (so its pending payload is cleared rather than kept forever).
    const audit = await prisma.retentionPurgeLog.findMany();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      targetDiscordId: DEPARTED_DISCORD,
      runContext: 'component-test',
      dbOutcome: 'success',
      offDbReconciled: 'done',
      offDbPending: null,
    });
    // Only the deleted character's stored voice is queued; the re-homed ones keep theirs.
    expect(queueAdd).toHaveBeenCalledTimes(1);
    expect(queueAdd.mock.calls[0]?.[1]).toMatchObject({ slugs: ['solo-purge'] });
  });

  it('tombstones the cascaded conversation_history so a sync cannot resurrect it', async () => {
    // D8: conversation_history became a normal sync table in Phase 1.5, so the
    // purge needs no CH-specific handling — but "needs none" is a claim about
    // the cascade actually firing the trigger, which only a real DB can prove.
    const tombstoned = await prisma.syncTombstone.findMany({
      where: { tableName: 'conversation_history' },
    });

    expect(tombstoned.length).toBeGreaterThan(0);
  });

  it('is idempotent — re-running reports already_gone instead of erroring', async () => {
    const outcome = await service.purgeUser({
      discordId: DEPARTED_DISCORD,
      runContext: 'component-test',
    });

    expect(outcome).toEqual({
      status: 'skipped',
      discordId: DEPARTED_DISCORD,
      reason: 'already_gone',
    });
    // No second ledger row: nothing was purged, so nothing is audited.
    expect(await prisma.retentionPurgeLog.count()).toBe(1);
  });

  it('leaves an ineligible user completely alone', async () => {
    const outcome = await service.purgeUser({
      discordId: SURVIVOR_DISCORD,
      runContext: 'component-test',
    });

    expect(outcome).toMatchObject({ status: 'skipped', reason: 'no_longer_eligible' });
    expect(await prisma.user.findUnique({ where: { id: SURVIVOR } })).not.toBeNull();
    expect(await prisma.persona.count({ where: { ownerId: SURVIVOR } })).toBe(1);
  });

  it('never selects the orphan sentinel it just created', async () => {
    // The sentinel now holds a re-homed character and is itself unreachable by
    // construction. If the predicate could pick it up, a later purge run would
    // delete exactly the characters this one preserved.
    const cohort = await service.selectPurgeCohort();

    expect(cohort.map(row => row.userId)).not.toContain(SENTINEL_ID);
  });
});

describe('deliberate-use classification by stored memories (component, PGLite)', () => {
  const WITH_MEMORY = 'c0407200-0000-4000-8000-000000000001';
  const NO_MEMORY = 'c0407200-0000-4000-8000-000000000002';
  const NULL_PERSONA_MEMORY = 'c0407200-0000-4000-8000-000000000003';
  const FOREIGN_PERSONA_MEMORY = 'c0407200-0000-4000-8000-000000000004';
  const OTHER = 'c0407200-0000-4000-8000-000000000005';
  const OTHER_PERSONA_ID = 'c0407200-0000-4000-8000-0000000000b2';
  const CHARACTER = 'c0407200-0000-4000-8000-0000000000a1';

  let mseq = 0;
  const mid = (): string =>
    `c0407200-0000-4000-8000-0000000003${(mseq++).toString().padStart(2, '0')}`;

  let pglite: PGlite;
  let prisma: PrismaClient;
  const personaIds = new Map<string, string>();

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;

    // Every target owns exactly ONE persona and none of the other deliberate
    // arms (no opt-in stamp, usage, characters, grants or keys), so the
    // memories arm is the only thing that can classify one as deliberate.
    for (const [id, name, discordId] of [
      [WITH_MEMORY, 'withmemory', '900000000000000301'],
      [NO_MEMORY, 'nomemory', '900000000000000302'],
      [NULL_PERSONA_MEMORY, 'nullpersonamemory', '900000000000000303'],
      [FOREIGN_PERSONA_MEMORY, 'foreignpersonamemory', '900000000000000304'],
    ] as const) {
      const personaId = mid();
      personaIds.set(id, personaId);
      await seedUserWithPersona(prisma, {
        userId: id,
        personaId,
        discordId,
        username: name,
        personaName: `${name} Persona`,
        personaContent: 'x',
      });
      await prisma.$executeRaw`
        UPDATE users SET last_active_at = ${OLD} WHERE id = ${id}::uuid
      `;
    }
    // A recently created user: stays out of both cohorts, and owns the persona
    // and the character the foreign-persona memory hangs off.
    await seedUserWithPersona(prisma, {
      userId: OTHER,
      personaId: OTHER_PERSONA_ID,
      discordId: '900000000000000399',
      username: 'othermemoryowner',
      personaName: 'Other Persona',
      personaContent: 'x',
    });
    await prisma.$executeRaw`
      INSERT INTO personalities (id, name, slug, character_info, personality_traits, owner_id, updated_at)
      VALUES (${CHARACTER}::uuid, 'MemChar', 'mem-char', 'c', 'Warm', ${OTHER}::uuid, NOW())
    `;

    await prisma.memory.create({
      data: {
        id: mid(),
        personaId: personaIds.get(WITH_MEMORY)!,
        personalityId: CHARACTER,
        content: 'own-persona-memory',
        senders: ['withmemory'],
      },
    });
    await prisma.memory.create({
      data: {
        id: mid(),
        personaId: null,
        personalityId: CHARACTER,
        content: 'no-owner-link-memory',
        senders: ['nullpersonamemory'],
      },
    });
    await prisma.memory.create({
      data: {
        id: mid(),
        personaId: OTHER_PERSONA_ID,
        personalityId: CHARACTER,
        content: 'another-users-persona-memory',
        senders: ['foreignpersonamemory'],
      },
    });
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  });

  it('puts an owner of a persona holding a memory in the notify cohort', async () => {
    const notifyIds = (await selectNotifyCohort(prisma, null)).map(row => row.userId);

    expect(notifyIds).toContain(WITH_MEMORY);
  });

  it('keeps an owner of a persona holding a memory out of the purge cohort', async () => {
    const purgeIds = (await selectEligibleUsers(prisma, null)).map(row => row.userId);

    expect(purgeIds).not.toContain(WITH_MEMORY);
  });

  it('keeps a one-persona owner with no memory a bystander: purge cohort, not notify', async () => {
    const notifyIds = (await selectNotifyCohort(prisma, null)).map(row => row.userId);
    const purge = await selectEligibleUsers(prisma, null);

    expect(notifyIds).not.toContain(NO_MEMORY);
    expect(purge.find(row => row.userId === NO_MEMORY)?.reason).toBe('bystander');
  });

  it('does not count a memory with no persona link as deliberate use', async () => {
    const notifyIds = (await selectNotifyCohort(prisma, null)).map(row => row.userId);
    const purge = await selectEligibleUsers(prisma, null);

    expect(notifyIds).not.toContain(NULL_PERSONA_MEMORY);
    expect(purge.find(row => row.userId === NULL_PERSONA_MEMORY)?.reason).toBe('bystander');
  });

  it("does not count a memory under another user's persona as deliberate use", async () => {
    const notifyIds = (await selectNotifyCohort(prisma, null)).map(row => row.userId);
    const purge = await selectEligibleUsers(prisma, null);

    expect(notifyIds).not.toContain(FOREIGN_PERSONA_MEMORY);
    expect(purge.find(row => row.userId === FOREIGN_PERSONA_MEMORY)?.reason).toBe('bystander');
  });

  it('fails the in-transaction purge re-check for an owner of a persona holding a memory', async () => {
    expect(await isStillEligibleForPurge(prisma, WITH_MEMORY)).toBe(false);
  });
});

describe('deliberate-use classification by conversation history (component, PGLite)', () => {
  const WITH_HISTORY = 'c0407300-0000-4000-8000-000000000001';
  const NO_HISTORY = 'c0407300-0000-4000-8000-000000000002';
  const FOREIGN_PERSONA_HISTORY = 'c0407300-0000-4000-8000-000000000003';
  const OTHER = 'c0407300-0000-4000-8000-000000000004';
  const OTHER_PERSONA_ID = 'c0407300-0000-4000-8000-0000000000b2';
  const CHARACTER = 'c0407300-0000-4000-8000-0000000000a1';

  let hseq = 0;
  const hid = (): string =>
    `c0407300-0000-4000-8000-0000000003${(hseq++).toString().padStart(2, '0')}`;

  let pglite: PGlite;
  let prisma: PrismaClient;
  const personaIds = new Map<string, string>();

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;

    // Every target owns exactly ONE persona and none of the other deliberate
    // arms (no opt-in stamp, usage, characters, grants, keys or memories), so
    // the conversation-history arm is the only thing that can classify one as
    // deliberate.
    for (const [id, name, discordId] of [
      [WITH_HISTORY, 'withhistory', '900000000000000401'],
      [NO_HISTORY, 'nohistory', '900000000000000402'],
      [FOREIGN_PERSONA_HISTORY, 'foreignpersonahistory', '900000000000000403'],
    ] as const) {
      const personaId = hid();
      personaIds.set(id, personaId);
      await seedUserWithPersona(prisma, {
        userId: id,
        personaId,
        discordId,
        username: name,
        personaName: `${name} Persona`,
        personaContent: 'x',
      });
      await prisma.$executeRaw`
        UPDATE users SET last_active_at = ${OLD} WHERE id = ${id}::uuid
      `;
    }
    // A recently created user: stays out of both cohorts, and owns the persona
    // and the character the foreign-persona history row hangs off.
    await seedUserWithPersona(prisma, {
      userId: OTHER,
      personaId: OTHER_PERSONA_ID,
      discordId: '900000000000000499',
      username: 'otherhistoryowner',
      personaName: 'Other Persona',
      personaContent: 'x',
    });
    await prisma.$executeRaw`
      INSERT INTO personalities (id, name, slug, character_info, personality_traits, owner_id, updated_at)
      VALUES (${CHARACTER}::uuid, 'HistChar', 'hist-char', 'c', 'Warm', ${OTHER}::uuid, NOW())
    `;

    await prisma.conversationHistory.create({
      data: {
        id: hid(),
        channelId: '900000000000000490',
        personalityId: CHARACTER,
        personaId: personaIds.get(WITH_HISTORY)!,
        role: 'user',
        content: 'own-persona-history',
      },
    });
    await prisma.conversationHistory.create({
      data: {
        id: hid(),
        channelId: '900000000000000490',
        personalityId: CHARACTER,
        personaId: OTHER_PERSONA_ID,
        role: 'user',
        content: 'another-users-persona-history',
      },
    });
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  });

  it('puts an owner of a persona holding conversation history in the notify cohort', async () => {
    const notifyIds = (await selectNotifyCohort(prisma, null)).map(row => row.userId);

    expect(notifyIds).toContain(WITH_HISTORY);
  });

  it('keeps an owner of a persona holding conversation history out of the purge cohort', async () => {
    const purgeIds = (await selectEligibleUsers(prisma, null)).map(row => row.userId);

    expect(purgeIds).not.toContain(WITH_HISTORY);
  });

  it('fails the in-transaction purge re-check for an owner of a persona holding conversation history', async () => {
    expect(await isStillEligibleForPurge(prisma, WITH_HISTORY)).toBe(false);
  });

  it('keeps a one-persona owner with no conversation history a bystander: purge cohort, not notify', async () => {
    const notifyIds = (await selectNotifyCohort(prisma, null)).map(row => row.userId);
    const purge = await selectEligibleUsers(prisma, null);

    expect(notifyIds).not.toContain(NO_HISTORY);
    expect(purge.find(row => row.userId === NO_HISTORY)?.reason).toBe('bystander');
  });

  it("does not count conversation history under another user's persona as deliberate use", async () => {
    const notifyIds = (await selectNotifyCohort(prisma, null)).map(row => row.userId);
    const purge = await selectEligibleUsers(prisma, null);

    expect(notifyIds).not.toContain(FOREIGN_PERSONA_HISTORY);
    expect(purge.find(row => row.userId === FOREIGN_PERSONA_HISTORY)?.reason).toBe('bystander');
  });
});
