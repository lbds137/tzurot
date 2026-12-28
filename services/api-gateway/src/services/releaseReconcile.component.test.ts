/**
 * Component test (real SQL over PGLite): the failed_transient retry path —
 * reopenTransientFailures re-opens eligible rows, and the same run's
 * sweepIncompleteBroadcasts re-enqueues them, terminalizing anyone who
 * became ineligible in the meantime.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { type PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import type { Queue } from 'bullmq';

const addValidatedJobMock = vi.hoisted(() => vi.fn().mockResolvedValue({ id: 'job-1' }));
vi.mock('../utils/validatedQueue.js', () => ({
  addValidatedJob: addValidatedJobMock,
}));

import {
  reopenBotLevelFailures,
  reopenTransientFailures,
  sweepIncompleteBroadcasts,
} from './releaseReconcile.js';
import { resolvePreviousDms } from './releaseBroadcast.js';

const USER_A = 'ab1e0000-0000-4000-8000-0000000000a1';
const USER_B = 'ab1e0000-0000-4000-8000-0000000000b1';
const USER_C = 'ab1e0000-0000-4000-8000-0000000000c1';
const USER_D = 'ab1e0000-0000-4000-8000-0000000000d1';
const USER_E = 'ab1e0000-0000-4000-8000-0000000000e1';
const DISCORD_A = '900000000000000101';
const DISCORD_B = '900000000000000102';
const DISCORD_C = '900000000000000103';
const DISCORD_D = '900000000000000104';
const DISCORD_E = '900000000000000105';

const RELEASE_IN = 'ab1e0000-0000-4000-8000-0000000010a1';
const RELEASE_OUT = 'ab1e0000-0000-4000-8000-0000000010b1';

const ROW_IN_A = 'ab1e0000-0000-4000-8000-00000000a0a1';
const ROW_IN_B = 'ab1e0000-0000-4000-8000-00000000a0b1';
const ROW_IN_C = 'ab1e0000-0000-4000-8000-00000000a0c1';
const ROW_IN_D = 'ab1e0000-0000-4000-8000-00000000a0d1';
const ROW_IN_E = 'ab1e0000-0000-4000-8000-00000000a0e1';
const ROW_OUT_A = 'ab1e0000-0000-4000-8000-00000000b0a1';

describe('reopenTransientFailures + sweepIncompleteBroadcasts (component, PGLite)', () => {
  let pglite: PGlite;
  let prisma: PrismaClient;
  const queue = {} as Queue;

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;

    await seedUserWithPersona(prisma, {
      userId: USER_A,
      personaId: 'ab1e0000-0000-4000-8000-0000000020a1',
      discordId: DISCORD_A,
      username: 'usera',
    });
    await seedUserWithPersona(prisma, {
      userId: USER_B,
      personaId: 'ab1e0000-0000-4000-8000-0000000020b1',
      discordId: DISCORD_B,
      username: 'userb',
    });
    await seedUserWithPersona(prisma, {
      userId: USER_C,
      personaId: 'ab1e0000-0000-4000-8000-0000000020c1',
      discordId: DISCORD_C,
      username: 'userc',
    });
    await seedUserWithPersona(prisma, {
      userId: USER_D,
      personaId: 'ab1e0000-0000-4000-8000-0000000020d1',
      discordId: DISCORD_D,
      username: 'userd',
    });
    await seedUserWithPersona(prisma, {
      userId: USER_E,
      personaId: 'ab1e0000-0000-4000-8000-0000000020e1',
      discordId: DISCORD_E,
      username: 'usere',
    });
    // E opted out (auto-disable / /notifications disable) sometime before this
    // run — the seam this test proves: a row reopened to pending must still
    // be re-terminalized if the user is no longer eligible.
    await prisma.user.update({ where: { id: USER_E }, data: { notifyEnabled: false } });

    const now = Date.now();
    // level: 'major' — eligibleThresholds('major') is every notifyLevel, so
    // eligibility here turns only on notifyEnabled (every seeded user keeps
    // the schema default notifyLevel='major').
    await prisma.releaseAnnouncement.create({
      data: {
        id: RELEASE_IN,
        version: 'v-in-window',
        level: 'major',
        githubReleaseId: '101',
        body: 'notes',
        createdAt: new Date(now - 2 * 60 * 60 * 1000),
        completedAt: new Date(now - 60 * 60 * 1000),
      },
    });
    await prisma.releaseAnnouncement.create({
      data: {
        id: RELEASE_OUT,
        version: 'v-out-of-window',
        level: 'major',
        githubReleaseId: '102',
        body: 'notes',
        createdAt: new Date(now - 25 * 60 * 60 * 1000),
        completedAt: new Date(now - 24 * 60 * 60 * 1000),
      },
    });

    await prisma.releaseDeliveryLog.createMany({
      data: [
        { id: ROW_IN_A, releaseId: RELEASE_IN, userId: USER_A, status: 'failed_transient' },
        {
          id: ROW_IN_B,
          releaseId: RELEASE_IN,
          userId: USER_B,
          status: 'failed_permanent',
          errorCode: '50007',
        },
        { id: ROW_IN_C, releaseId: RELEASE_IN, userId: USER_C, status: 'failed_bot_level' },
        { id: ROW_IN_D, releaseId: RELEASE_IN, userId: USER_D, status: 'sent' },
        { id: ROW_IN_E, releaseId: RELEASE_IN, userId: USER_E, status: 'failed_transient' },
        { id: ROW_OUT_A, releaseId: RELEASE_OUT, userId: USER_A, status: 'failed_transient' },
      ],
    });
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  });

  it('reopens the in-window failed_transient rows, re-enqueues the still-eligible one, and re-terminalizes the opted-out one', async () => {
    await reopenTransientFailures(prisma);
    await sweepIncompleteBroadcasts({ prisma, queue });

    // Exactly one batch enqueued, for A only — E must not be in it.
    expect(addValidatedJobMock).toHaveBeenCalledTimes(1);
    const jobData = addValidatedJobMock.mock.calls[0][2] as {
      recipients: { deliveryLogId: string }[];
    };
    expect(jobData.recipients).toHaveLength(1);
    expect(jobData.recipients[0].deliveryLogId).toBe(ROW_IN_A);

    // A: reopened to pending by reopenTransientFailures, left pending by the
    // sweep (re-enqueued, not stamped).
    const rowA = await prisma.releaseDeliveryLog.findUniqueOrThrow({ where: { id: ROW_IN_A } });
    expect(rowA.status).toBe('pending');
    expect(rowA.errorCode).toBeNull();

    // E: reopened to pending, then re-terminalized as opted-out by the
    // sweep's eligibility re-check.
    const rowE = await prisma.releaseDeliveryLog.findUniqueOrThrow({ where: { id: ROW_IN_E } });
    expect(rowE.status).toBe('failed_permanent');
    expect(rowE.errorCode).toBe('opted_out');

    // B, C, D: untouched — reopenTransientFailures only targets
    // failed_transient, and the sweep only acts on pending rows.
    const rowB = await prisma.releaseDeliveryLog.findUniqueOrThrow({ where: { id: ROW_IN_B } });
    expect(rowB.status).toBe('failed_permanent');
    expect(rowB.errorCode).toBe('50007');
    const rowC = await prisma.releaseDeliveryLog.findUniqueOrThrow({ where: { id: ROW_IN_C } });
    expect(rowC.status).toBe('failed_bot_level');
    expect(rowC.errorCode).toBeNull();
    const rowD = await prisma.releaseDeliveryLog.findUniqueOrThrow({ where: { id: ROW_IN_D } });
    expect(rowD.status).toBe('sent');

    // OUT announcement/row: outside the retry window, untouched by either pass.
    const rowOutA = await prisma.releaseDeliveryLog.findUniqueOrThrow({ where: { id: ROW_OUT_A } });
    expect(rowOutA.status).toBe('failed_transient');
    const announcementOut = await prisma.releaseAnnouncement.findUniqueOrThrow({
      where: { id: RELEASE_OUT },
    });
    expect(announcementOut.completedAt).not.toBeNull();

    // IN announcement: reopened to incomplete by reopenTransientFailures, and
    // still incomplete after the sweep (A's still-eligible row keeps it open).
    const announcementIn = await prisma.releaseAnnouncement.findUniqueOrThrow({
      where: { id: RELEASE_IN },
    });
    expect(announcementIn.completedAt).toBeNull();
  });
});

describe('reopenBotLevelFailures (component, PGLite)', () => {
  const HOUR_MS = 60 * 60 * 1000;
  const BOT_USER = 'ab1e0000-0000-4000-8000-0000000000f1';
  const BOT_DISCORD = '900000000000000106';
  const OTHER_USER = 'ab1e0000-0000-4000-8000-0000000000f2';
  const OTHER_DISCORD = '900000000000000107';
  const queue = {} as Queue;
  let pglite: PGlite;
  let prisma: PrismaClient;
  let seq = 0;

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;
    await seedUserWithPersona(prisma, {
      userId: BOT_USER,
      personaId: 'ab1e0000-0000-4000-8000-0000000020f1',
      discordId: BOT_DISCORD,
      username: 'userbot',
    });
    await seedUserWithPersona(prisma, {
      userId: OTHER_USER,
      personaId: 'ab1e0000-0000-4000-8000-0000000020f2',
      discordId: OTHER_DISCORD,
      username: 'userother',
    });
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  });

  beforeEach(async () => {
    addValidatedJobMock.mockClear();
    // Each case owns its data: the sweep scans every wedged announcement, so
    // leftovers from a previous case would leak into the end-to-end one.
    await prisma.releaseDeliveryLog.deleteMany({});
    await prisma.releaseAnnouncement.deleteMany({});
  });

  /** One completed announcement created `ageHours` ago with one ledger row. */
  async function seedReleaseWithRow(options: {
    ageHours: number;
    /** Hours before now the row was attempted; defaults to the release age. */
    attemptedHoursAgo?: number;
    status: 'failed_bot_level' | 'failed_permanent' | 'failed_transient' | 'sent';
    botLevelRetriedAt?: Date;
  }): Promise<{ releaseId: string; rowId: string }> {
    seq += 1;
    const suffix = String(seq).padStart(4, '0');
    const releaseId = `ab1e0000-0000-4000-8000-0000c1${suffix}00`;
    const rowId = `ab1e0000-0000-4000-8000-0000d1${suffix}00`;
    const now = Date.now();
    await prisma.releaseAnnouncement.create({
      data: {
        id: releaseId,
        version: `v-bot-level-${suffix}`,
        level: 'major',
        githubReleaseId: `2${suffix}`,
        body: 'notes',
        createdAt: new Date(now - options.ageHours * HOUR_MS),
        completedAt: new Date(now - (options.ageHours - 1) * HOUR_MS),
      },
    });
    await prisma.releaseDeliveryLog.create({
      data: {
        id: rowId,
        releaseId,
        userId: BOT_USER,
        status: options.status,
        attemptedAt: new Date(now - (options.attemptedHoursAgo ?? options.ageHours) * HOUR_MS),
        errorCode: options.status === 'failed_bot_level' ? '20026' : null,
        ...(options.botLevelRetriedAt !== undefined
          ? { botLevelRetriedAt: options.botLevelRetriedAt }
          : {}),
      },
    });
    return { releaseId, rowId };
  }

  const readRow = (id: string) => prisma.releaseDeliveryLog.findUniqueOrThrow({ where: { id } });
  const readRelease = (id: string) =>
    prisma.releaseAnnouncement.findUniqueOrThrow({ where: { id } });

  it('reopens an unspent failed_bot_level row mid-window, stamping the marker and reopening the announcement', async () => {
    const { releaseId, rowId } = await seedReleaseWithRow({
      ageHours: 14,
      status: 'failed_bot_level',
    });

    const result = await reopenBotLevelFailures(prisma);

    expect(result).toEqual({ announcementsReopened: 1, rowsReopened: 1 });
    const row = await readRow(rowId);
    expect(row.status).toBe('pending');
    expect(row.errorCode).toBeNull();
    expect(row.botLevelRetriedAt).not.toBeNull();
    expect((await readRelease(releaseId)).completedAt).toBeNull();
  });

  it('does not reopen a row whose one retry is already spent', async () => {
    const spentAt = new Date(Date.now() - HOUR_MS);
    const { releaseId, rowId } = await seedReleaseWithRow({
      ageHours: 14,
      status: 'failed_bot_level',
      botLevelRetriedAt: spentAt,
    });

    const result = await reopenBotLevelFailures(prisma);

    expect(result).toEqual({ announcementsReopened: 0, rowsReopened: 0 });
    const row = await readRow(rowId);
    expect(row.status).toBe('failed_bot_level');
    expect(row.botLevelRetriedAt?.getTime()).toBe(spentAt.getTime());
    expect((await readRelease(releaseId)).completedAt).not.toBeNull();
  });

  it('retries exactly once: a second bot-level failure after the reopen stays terminal', async () => {
    const { releaseId, rowId } = await seedReleaseWithRow({
      ageHours: 14,
      status: 'failed_bot_level',
    });

    await reopenBotLevelFailures(prisma);
    const afterFirst = await readRow(rowId);
    expect(afterFirst.status).toBe('pending');

    // A second report from bot-client: the bot is still blocked.
    await prisma.releaseDeliveryLog.update({
      where: { id: rowId },
      data: {
        status: 'failed_bot_level',
        errorCode: '20026',
        attemptedAt: new Date(Date.now() - 13 * HOUR_MS),
      },
    });
    await prisma.releaseAnnouncement.update({
      where: { id: releaseId },
      data: { completedAt: new Date() },
    });

    const second = await reopenBotLevelFailures(prisma);

    expect(second).toEqual({ announcementsReopened: 0, rowsReopened: 0 });
    const row = await readRow(rowId);
    expect(row.status).toBe('failed_bot_level');
    expect(row.botLevelRetriedAt?.getTime()).toBe(afterFirst.botLevelRetriedAt?.getTime());
    expect((await readRelease(releaseId)).completedAt).not.toBeNull();
  });

  it('does not reopen a failed_bot_level row on a release older than the retry window', async () => {
    const { releaseId, rowId } = await seedReleaseWithRow({
      ageHours: 25,
      status: 'failed_bot_level',
    });

    const result = await reopenBotLevelFailures(prisma);

    expect(result).toEqual({ announcementsReopened: 0, rowsReopened: 0 });
    const row = await readRow(rowId);
    expect(row.status).toBe('failed_bot_level');
    expect(row.botLevelRetriedAt).toBeNull();
    expect((await readRelease(releaseId)).completedAt).not.toBeNull();
  });

  it('never reopens a failed_permanent row', async () => {
    const { releaseId, rowId } = await seedReleaseWithRow({
      ageHours: 14,
      status: 'failed_permanent',
    });

    const result = await reopenBotLevelFailures(prisma);

    expect(result).toEqual({ announcementsReopened: 0, rowsReopened: 0 });
    const row = await readRow(rowId);
    expect(row.status).toBe('failed_permanent');
    expect(row.botLevelRetriedAt).toBeNull();
    expect((await readRelease(releaseId)).completedAt).not.toBeNull();
  });

  it('leaves failed_transient to its own pass, which reopens it without stamping the bot-level marker', async () => {
    const { rowId } = await seedReleaseWithRow({ ageHours: 14, status: 'failed_transient' });

    await reopenBotLevelFailures(prisma);
    const untouched = await readRow(rowId);
    expect(untouched.status).toBe('failed_transient');
    expect(untouched.botLevelRetriedAt).toBeNull();

    await reopenTransientFailures(prisma);
    const reopened = await readRow(rowId);
    expect(reopened.status).toBe('pending');
    expect(reopened.botLevelRetriedAt).toBeNull();
  });

  it('keeps an announcement completed when its only failed row is not reopenable', async () => {
    const permanent = await seedReleaseWithRow({ ageHours: 14, status: 'failed_permanent' });
    const spent = await seedReleaseWithRow({
      ageHours: 15,
      status: 'failed_bot_level',
      botLevelRetriedAt: new Date(Date.now() - HOUR_MS),
    });

    await reopenBotLevelFailures(prisma);

    expect((await readRelease(permanent.releaseId)).completedAt).not.toBeNull();
    expect((await readRelease(spent.releaseId)).completedAt).not.toBeNull();
  });

  it('leaves a row alone while its attempt is younger than the delay, inside the window', async () => {
    const { releaseId, rowId } = await seedReleaseWithRow({
      ageHours: 14,
      attemptedHoursAgo: 11,
      status: 'failed_bot_level',
    });

    const result = await reopenBotLevelFailures(prisma);

    expect(result).toEqual({ announcementsReopened: 0, rowsReopened: 0 });
    expect((await readRow(rowId)).status).toBe('failed_bot_level');
    expect((await readRelease(releaseId)).completedAt).not.toBeNull();
  });

  it('does not reopen a row attempted 13 hours ago on a 15-minute-old release (lower bound)', async () => {
    const { releaseId, rowId } = await seedReleaseWithRow({
      ageHours: 0.25,
      attemptedHoursAgo: 13,
      status: 'failed_bot_level',
    });

    const result = await reopenBotLevelFailures(prisma);

    expect(result).toEqual({ announcementsReopened: 0, rowsReopened: 0 });
    expect((await readRow(rowId)).status).toBe('failed_bot_level');
    expect((await readRelease(releaseId)).completedAt).not.toBeNull();
  });

  it('skips a row whose user has a delivery row for a newer release', async () => {
    const older = await seedReleaseWithRow({ ageHours: 14, status: 'failed_bot_level' });
    await seedReleaseWithRow({ ageHours: 5, status: 'sent' });

    const result = await reopenBotLevelFailures(prisma);

    expect(result).toEqual({ announcementsReopened: 0, rowsReopened: 0 });
    const row = await readRow(older.rowId);
    expect(row.status).toBe('failed_bot_level');
    expect(row.botLevelRetriedAt).toBeNull();
    expect((await readRelease(older.releaseId)).completedAt).not.toBeNull();
  });

  it('reopens only the user with no newer-release row on a shared older release', async () => {
    const older = await seedReleaseWithRow({ ageHours: 14, status: 'failed_bot_level' });
    const otherRowId = 'ab1e0000-0000-4000-8000-0000d1ffff01';
    await prisma.releaseDeliveryLog.create({
      data: {
        id: otherRowId,
        releaseId: older.releaseId,
        userId: OTHER_USER,
        status: 'failed_bot_level',
        errorCode: '20026',
        attemptedAt: new Date(Date.now() - 14 * HOUR_MS),
      },
    });
    await seedReleaseWithRow({ ageHours: 5, status: 'sent' });

    const result = await reopenBotLevelFailures(prisma);

    expect(result).toEqual({ announcementsReopened: 1, rowsReopened: 1 });
    expect((await readRow(otherRowId)).status).toBe('pending');
    const botUserRow = await readRow(older.rowId);
    expect(botUserRow.status).toBe('failed_bot_level');
    expect(botUserRow.botLevelRetriedAt).toBeNull();
  });

  it('does not let an OLDER release with a row for the user block the retry', async () => {
    await seedReleaseWithRow({ ageHours: 20, status: 'sent' });
    const { rowId } = await seedReleaseWithRow({ ageHours: 14, status: 'failed_bot_level' });

    const result = await reopenBotLevelFailures(prisma);

    expect(result).toEqual({ announcementsReopened: 1, rowsReopened: 1 });
    expect((await readRow(rowId)).status).toBe('pending');
  });

  it('feeds the same run sweep: the reopened row is re-enqueued', async () => {
    const { rowId } = await seedReleaseWithRow({ ageHours: 14, status: 'failed_bot_level' });

    await reopenBotLevelFailures(prisma);
    await sweepIncompleteBroadcasts({ prisma, queue });

    expect(addValidatedJobMock).toHaveBeenCalledTimes(1);
    const jobData = addValidatedJobMock.mock.calls[0][2] as {
      recipients: { deliveryLogId: string }[];
    };
    expect(jobData.recipients.map(recipient => recipient.deliveryLogId)).toEqual([rowId]);
  });
});

describe('reopenTransientFailures + sweepIncompleteBroadcasts supersession (component, PGLite)', () => {
  const HOUR_MS = 60 * 60 * 1000;
  const USER_SUPERSEDED = 'ab1e0000-0000-4000-8000-0000000001a1';
  const USER_RETRY = 'ab1e0000-0000-4000-8000-0000000001b1';
  const DISCORD_SUPERSEDED = '900000000000000201';
  const DISCORD_RETRY = '900000000000000202';
  const queue = {} as Queue;
  let pglite: PGlite;
  let prisma: PrismaClient;
  let seq = 0;

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;
    await seedUserWithPersona(prisma, {
      userId: USER_SUPERSEDED,
      personaId: 'ab1e0000-0000-4000-8000-0000000021a1',
      discordId: DISCORD_SUPERSEDED,
      username: 'supersededuser',
    });
    await seedUserWithPersona(prisma, {
      userId: USER_RETRY,
      personaId: 'ab1e0000-0000-4000-8000-0000000021b1',
      discordId: DISCORD_RETRY,
      username: 'retryuser',
    });
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  });

  beforeEach(async () => {
    addValidatedJobMock.mockClear();
    await prisma.releaseDeliveryLog.deleteMany({});
    await prisma.releaseAnnouncement.deleteMany({});
  });

  async function seedRelease(options: {
    ageHours: number;
    completedHoursAgo?: number | null;
    rows: {
      userId: string;
      status: 'pending' | 'sent' | 'failed_transient' | 'failed_permanent' | 'failed_bot_level';
      sentMessageId?: string;
      attemptedHoursAgo?: number;
    }[];
  }): Promise<{ releaseId: string; createdAt: Date; rowIds: Record<string, string> }> {
    seq += 1;
    const suffix = String(seq).padStart(4, '0');
    const releaseId = `ab1e0000-0000-4000-8000-0000e1${suffix}00`;
    const now = Date.now();
    const createdAt = new Date(now - options.ageHours * HOUR_MS);
    const completedAt =
      options.completedHoursAgo === null
        ? null
        : new Date(now - (options.completedHoursAgo ?? options.ageHours - 1) * HOUR_MS);
    await prisma.releaseAnnouncement.create({
      data: {
        id: releaseId,
        version: `v-supersede-${suffix}`,
        level: 'major',
        githubReleaseId: `3${suffix}`,
        body: 'notes',
        createdAt,
        completedAt,
      },
    });
    const rowIds: Record<string, string> = {};
    for (let i = 0; i < options.rows.length; i++) {
      const row = options.rows[i];
      const rowId = `ab1e0000-0000-4000-8000-0000f1${suffix}${String(i + 1).padStart(2, '0')}`;
      await prisma.releaseDeliveryLog.create({
        data: {
          id: rowId,
          releaseId,
          userId: row.userId,
          status: row.status,
          errorCode: row.status === 'failed_transient' ? 'ECONNRESET' : null,
          sentMessageId: row.sentMessageId ?? null,
          attemptedAt: new Date(now - (row.attemptedHoursAgo ?? options.ageHours) * HOUR_MS),
        },
      });
      rowIds[row.userId] = rowId;
    }
    return { releaseId, createdAt, rowIds };
  }

  const readRow = (id: string) => prisma.releaseDeliveryLog.findUniqueOrThrow({ where: { id } });
  const readRelease = (id: string) =>
    prisma.releaseAnnouncement.findUniqueOrThrow({ where: { id } });

  it('skips the user with a newer release and retries the user without one', async () => {
    const older = await seedRelease({
      ageHours: 5,
      completedHoursAgo: 4,
      rows: [
        { userId: USER_SUPERSEDED, status: 'failed_transient' },
        { userId: USER_RETRY, status: 'failed_transient' },
      ],
    });
    const newer = await seedRelease({
      ageHours: 2,
      completedHoursAgo: 1,
      rows: [{ userId: USER_SUPERSEDED, status: 'sent', sentMessageId: 'msg-newer' }],
    });

    const reopened = await reopenTransientFailures(prisma);
    await sweepIncompleteBroadcasts({ prisma, queue });

    expect(reopened).toEqual({ announcementsReopened: 1, rowsReopened: 1 });
    expect(addValidatedJobMock).toHaveBeenCalledTimes(1);
    const jobData = addValidatedJobMock.mock.calls[0][2] as {
      releaseId: string;
      recipients: {
        deliveryLogId: string;
        userId: string;
        previousDm?: { deliveryLogId: string; messageId: string };
      }[];
    };
    expect(jobData.releaseId).toBe(older.releaseId);
    expect(jobData.recipients).toHaveLength(1);
    expect(jobData.recipients[0].userId).toBe(USER_RETRY);
    expect(jobData.recipients[0].deliveryLogId).toBe(older.rowIds[USER_RETRY]);
    expect(jobData.recipients[0].previousDm).toBeUndefined();

    // Superseded user stays failed_transient on the older release and keeps the newer DM intact.
    expect((await readRow(older.rowIds[USER_SUPERSEDED])).status).toBe('failed_transient');
    const newerRow = await readRow(newer.rowIds[USER_SUPERSEDED]);
    expect(newerRow.sentMessageId).toBe('msg-newer');
    expect(newerRow.messageDeletedAt).toBeNull();

    // Unsuperseded user is reopened to pending.
    const retryRow = await readRow(older.rowIds[USER_RETRY]);
    expect(retryRow.status).toBe('pending');
    expect(retryRow.errorCode).toBeNull();
  });

  it('keeps an older completed announcement closed when all its transient rows are superseded', async () => {
    const older = await seedRelease({
      ageHours: 5,
      completedHoursAgo: 4,
      rows: [{ userId: USER_SUPERSEDED, status: 'failed_transient' }],
    });
    await seedRelease({
      ageHours: 2,
      completedHoursAgo: 1,
      rows: [{ userId: USER_SUPERSEDED, status: 'sent', sentMessageId: 'msg-newer' }],
    });

    const reopened = await reopenTransientFailures(prisma);
    await sweepIncompleteBroadcasts({ prisma, queue });

    expect(reopened).toEqual({ announcementsReopened: 0, rowsReopened: 0 });
    expect(addValidatedJobMock).not.toHaveBeenCalled();
    expect((await readRow(older.rowIds[USER_SUPERSEDED])).status).toBe('failed_transient');
    expect((await readRelease(older.releaseId)).completedAt).not.toBeNull();
  });

  it('allows an older release standing DM as previousDm without blocking retry of a middle release', async () => {
    const earliest = await seedRelease({
      ageHours: 10,
      completedHoursAgo: 9,
      rows: [{ userId: USER_RETRY, status: 'sent', sentMessageId: 'msg-earliest' }],
    });
    const middle = await seedRelease({
      ageHours: 5,
      completedHoursAgo: 4,
      rows: [{ userId: USER_RETRY, status: 'failed_transient' }],
    });
    await seedRelease({
      ageHours: 2,
      completedHoursAgo: 1,
      rows: [{ userId: USER_SUPERSEDED, status: 'sent', sentMessageId: 'msg-newest' }],
    });

    const reopened = await reopenTransientFailures(prisma);
    await sweepIncompleteBroadcasts({ prisma, queue });

    expect(reopened).toEqual({ announcementsReopened: 1, rowsReopened: 1 });
    expect(addValidatedJobMock).toHaveBeenCalledTimes(1);
    const jobData = addValidatedJobMock.mock.calls[0][2] as {
      releaseId: string;
      recipients: {
        userId: string;
        previousDm?: { deliveryLogId: string; messageId: string };
      }[];
    };
    expect(jobData.releaseId).toBe(middle.releaseId);
    expect(jobData.recipients).toHaveLength(1);
    expect(jobData.recipients[0].userId).toBe(USER_RETRY);
    expect(jobData.recipients[0].previousDm).toEqual({
      deliveryLogId: earliest.rowIds[USER_RETRY],
      messageId: 'msg-earliest',
    });
  });

  it('terminalizes superseded pending rows on a wedged announcement and re-enqueues only unsuperseded users', async () => {
    const wedged = await seedRelease({
      ageHours: 5,
      completedHoursAgo: null,
      rows: [
        { userId: USER_SUPERSEDED, status: 'pending' },
        { userId: USER_RETRY, status: 'pending' },
      ],
    });
    await seedRelease({
      ageHours: 2,
      completedHoursAgo: 1,
      rows: [{ userId: USER_SUPERSEDED, status: 'sent', sentMessageId: 'msg-newer' }],
    });

    await sweepIncompleteBroadcasts({ prisma, queue });

    const supersededRow = await readRow(wedged.rowIds[USER_SUPERSEDED]);
    expect(supersededRow.status).toBe('failed_permanent');
    expect(supersededRow.errorCode).toBe('superseded');
    expect((await readRow(wedged.rowIds[USER_RETRY])).status).toBe('pending');
    expect(addValidatedJobMock).toHaveBeenCalledTimes(1);
    const jobData = addValidatedJobMock.mock.calls[0][2] as {
      recipients: { userId: string }[];
    };
    expect(jobData.recipients.map(recipient => recipient.userId)).toEqual([USER_RETRY]);
  });

  it('stamps a wedged announcement complete when every remaining pending row is superseded', async () => {
    const wedged = await seedRelease({
      ageHours: 5,
      completedHoursAgo: null,
      rows: [{ userId: USER_SUPERSEDED, status: 'pending' }],
    });
    await seedRelease({
      ageHours: 2,
      completedHoursAgo: 1,
      rows: [{ userId: USER_SUPERSEDED, status: 'sent', sentMessageId: 'msg-newer' }],
    });

    const summary = await sweepIncompleteBroadcasts({ prisma, queue });

    const supersededRow = await readRow(wedged.rowIds[USER_SUPERSEDED]);
    expect(supersededRow.status).toBe('failed_permanent');
    expect(supersededRow.errorCode).toBe('superseded');
    expect((await readRelease(wedged.releaseId)).completedAt).not.toBeNull();
    expect(summary.reEnqueued).toEqual([]);
    expect(summary.stamped).toHaveLength(1);
    expect(addValidatedJobMock).not.toHaveBeenCalled();
  });

  it('resolvePreviousDms never returns a standing DM from a newer release', async () => {
    const older = await seedRelease({
      ageHours: 5,
      completedHoursAgo: 4,
      rows: [{ userId: USER_SUPERSEDED, status: 'failed_transient' }],
    });
    await seedRelease({
      ageHours: 2,
      completedHoursAgo: 1,
      rows: [{ userId: USER_SUPERSEDED, status: 'sent', sentMessageId: 'msg-newer' }],
    });

    const previousDms = await resolvePreviousDms(prisma, older.releaseId, older.createdAt, [
      USER_SUPERSEDED,
    ]);

    expect(previousDms.size).toBe(0);
  });

  it('reopens unsuperseded failed_transient rows on an already-incomplete announcement', async () => {
    const incomplete = await seedRelease({
      ageHours: 5,
      completedHoursAgo: null,
      rows: [
        { userId: USER_SUPERSEDED, status: 'failed_transient' },
        { userId: USER_RETRY, status: 'pending' },
      ],
    });

    const reopened = await reopenTransientFailures(prisma);
    await sweepIncompleteBroadcasts({ prisma, queue });

    expect(reopened).toEqual({ announcementsReopened: 0, rowsReopened: 1 });
    expect((await readRow(incomplete.rowIds[USER_SUPERSEDED])).status).toBe('pending');
    expect((await readRow(incomplete.rowIds[USER_RETRY])).status).toBe('pending');
    expect(addValidatedJobMock).toHaveBeenCalledTimes(1);
    const jobData = addValidatedJobMock.mock.calls[0][2] as {
      releaseId: string;
      recipients: { userId: string }[];
    };
    expect(jobData.releaseId).toBe(incomplete.releaseId);
    expect(jobData.recipients.map(recipient => recipient.userId).sort()).toEqual(
      [USER_RETRY, USER_SUPERSEDED].sort()
    );
  });
});
