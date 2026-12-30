import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { ConversationSyncEditHooks, StrippedAuthorQuotes } from '@tzurot/conversation-history';
import {
  AccountDeletionService,
  RetentionIneligibleError,
  SuperuserDeletionError,
} from './AccountDeletionService.js';

const { mockLoggerWarn, mockStripAuthorQuotesInTx, mockCutAuthorQuotesAfterCommit } = vi.hoisted(
  () => ({
    mockLoggerWarn: vi.fn(),
    mockStripAuthorQuotesInTx: vi.fn(),
    mockCutAuthorQuotesAfterCommit: vi.fn(),
  })
);

vi.mock('@tzurot/conversation-history', async importOriginal => {
  const actual = await importOriginal<typeof import('@tzurot/conversation-history')>();
  mockStripAuthorQuotesInTx.mockImplementation(actual.stripAuthorQuotesInTx);
  mockCutAuthorQuotesAfterCommit.mockImplementation(actual.cutAuthorQuotesAfterCommit);
  return {
    stripAuthorQuotesInTx: mockStripAuthorQuotesInTx,
    cutAuthorQuotesAfterCommit: mockCutAuthorQuotesAfterCommit,
  };
});

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: mockLoggerWarn,
      error: vi.fn(),
    }),
  };
});

function makeTx(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    $executeRaw: vi.fn().mockResolvedValue(0),
    $queryRaw: vi.fn().mockResolvedValue([]),
    user: {
      findUniqueOrThrow: vi.fn().mockResolvedValue({ username: 'Alice', isSuperuser: false }),
      delete: vi.fn().mockResolvedValue({}),
    },
    persona: {
      findMany: vi.fn().mockResolvedValue([{ id: 'p1', name: 'My Persona', preferredName: 'Vee' }]),
    },
    personality: {
      findMany: vi.fn().mockResolvedValue([{ id: 'x1', name: 'XBot', slug: 'xbot' }]),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    conversationHistory: { count: vi.fn().mockResolvedValue(3) },
    memory: { count: vi.fn().mockResolvedValue(2) },
    memoryFact: { count: vi.fn().mockResolvedValue(1) },
    pendingMemory: { deleteMany: vi.fn().mockResolvedValue({ count: 2 }) },
    channelSettings: {
      findMany: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    llmDiagnosticLog: { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) },
    commandEvent: { deleteMany: vi.fn().mockResolvedValue({ count: 2 }) },
    userFeedback: { findMany: vi.fn().mockResolvedValue([]) },
    erasedEntitySuppression: { create: vi.fn().mockResolvedValue({ id: 'supp-1' }) },
    retentionPurgeLog: { create: vi.fn().mockResolvedValue({ id: 'audit-1' }) },
    ...overrides,
  };
}

/**
 * A tx `$queryRaw` for retention mode, where raw queries run in a fixed order:
 * the eligibility re-check, cross-user-reach lookup, talked-personalities
 * lookup, then the post-cascade author quote and forwarded-origin scans.
 */
function retentionQueryRaw(opts: {
  eligible: boolean;
  reach: { personalityId: string }[];
  talked?: { personalityId: string }[];
}) {
  return vi
    .fn()
    .mockResolvedValueOnce(opts.eligible ? [{ eligible: true }] : [])
    .mockResolvedValueOnce(opts.reach)
    .mockResolvedValueOnce(opts.talked ?? [])
    .mockResolvedValue([]);
}

function makePrisma(tx: Record<string, unknown>): PrismaClient {
  return {
    $transaction: vi
      .fn()
      .mockImplementation(async (callback: (t: unknown) => Promise<unknown>) => callback(tx)),
    $queryRaw: vi.fn().mockResolvedValue([]),
    persona: { findMany: vi.fn().mockResolvedValue([{ id: 'p1' }]) },
    personality: { findMany: vi.fn().mockResolvedValue([{ id: 'x1', name: 'XBot' }]) },
    conversationHistory: { count: vi.fn().mockResolvedValue(3) },
    memory: { count: vi.fn().mockResolvedValue(2) },
    memoryFact: { count: vi.fn().mockResolvedValue(1) },
    exportJob: { findFirst: vi.fn().mockResolvedValue(null) },
  } as unknown as PrismaClient;
}

describe('AccountDeletionService.preview', () => {
  it('returns the fixed phrase, unused-only counts, and per-character reach', async () => {
    const prisma = makePrisma(makeTx());
    (prisma.personality.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 'x1', name: 'XBot' },
      { id: 'z1', name: 'SoloBot' },
    ]);
    (prisma.$queryRaw as ReturnType<typeof vi.fn>).mockResolvedValue([
      { personalityId: 'x1', otherUsers: 2 },
    ]);

    const preview = await new AccountDeletionService(prisma).preview('user-1');

    expect(preview.confirmationPhrase).toBe('DELETE MY ACCOUNT');
    // Only unused character (z1) counts toward deleted characters; x1 will be retained.
    expect(preview.counts).toEqual({
      personas: 1,
      characters: 1,
      conversationMessages: 3,
      memories: 2,
      facts: 1,
    });
    expect(prisma.conversationHistory.count).toHaveBeenCalledWith({
      where: {
        OR: [{ personaId: { in: ['p1'] } }, { personalityId: { in: ['z1'] } }],
      },
    });
    expect(preview.ownedCharacters).toEqual([
      { id: 'x1', name: 'XBot', otherUsersWithData: 2 },
      { id: 'z1', name: 'SoloBot', otherUsersWithData: 0 },
    ]);
    expect(preview.hasActiveExport).toBe(false);
  });

  it('skips the reach query entirely when the user owns no characters', async () => {
    const prisma = makePrisma(makeTx());
    (prisma.personality.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);

    const preview = await new AccountDeletionService(prisma).preview('user-1');

    expect(preview.ownedCharacters).toEqual([]);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });
});

describe('AccountDeletionService.deleteAccount', () => {
  let tx: Record<string, unknown>;
  let prisma: PrismaClient;

  beforeEach(() => {
    tx = makeTx();
    prisma = makePrisma(tx);
  });

  it('throws SuperuserDeletionError before touching any data', async () => {
    (
      tx.user as { findUniqueOrThrow: ReturnType<typeof vi.fn> }
    ).findUniqueOrThrow.mockResolvedValue({ username: 'owner', isSuperuser: true });

    await expect(
      new AccountDeletionService(prisma).deleteAccount('user-1', 'discord-1', 'self-serve')
    ).rejects.toThrow(SuperuserDeletionError);

    expect((tx.user as { delete: ReturnType<typeof vi.fn> }).delete).not.toHaveBeenCalled();
    expect(
      (tx.pendingMemory as { deleteMany: ReturnType<typeof vi.fn> }).deleteMany
    ).not.toHaveBeenCalled();
    expect(
      (tx.commandEvent as { deleteMany: ReturnType<typeof vi.fn> }).deleteMany
    ).not.toHaveBeenCalled();
  });

  it('builds a lowercased user: tag vocabulary from username + persona names', async () => {
    await new AccountDeletionService(prisma).deleteAccount('user-1', 'discord-1', 'self-serve');

    // $executeRaw is a template tag: call args are (strings, ...values); the
    // sweep's only interpolated value is the tag list. Call 0 is
    // SET CONSTRAINTS (no values), call 1 is the fact sweep.
    const executeCalls = (tx.$executeRaw as ReturnType<typeof vi.fn>).mock.calls;
    const sweepCall = executeCalls.find(call => call.length > 1);
    expect(sweepCall).toBeDefined();
    expect(sweepCall?.[1]).toEqual(
      expect.arrayContaining(['user:alice', 'user:my persona', 'user:vee'])
    );
  });

  it('sweeps pending memories in both arms and returns the full summary', async () => {
    const summary = await new AccountDeletionService(prisma).deleteAccount(
      'user-1',
      'discord-1',
      'self-serve'
    );

    const pendingWhere = (tx.pendingMemory as { deleteMany: ReturnType<typeof vi.fn> }).deleteMany
      .mock.calls[0][0].where;
    expect(pendingWhere.OR).toEqual([
      { personaId: { in: ['p1'] } },
      { personalityId: { in: ['x1'] } },
    ]);

    const diagWhere = (tx.llmDiagnosticLog as { deleteMany: ReturnType<typeof vi.fn> }).deleteMany
      .mock.calls[0][0].where;
    expect(diagWhere).toEqual({ userId: 'discord-1' });

    const commandEventsWhere = (tx.commandEvent as { deleteMany: ReturnType<typeof vi.fn> })
      .deleteMany.mock.calls[0][0].where;
    expect(commandEventsWhere).toEqual({ userId: 'discord-1' });

    expect((tx.user as { delete: ReturnType<typeof vi.fn> }).delete).toHaveBeenCalledWith({
      where: { id: 'user-1' },
    });
    expect(summary).toEqual(
      expect.objectContaining({
        personas: 1,
        characters: 1,
        conversationMessages: 3,
        memories: 2,
        facts: 1,
        pendingMemories: 2,
        diagnosticLogs: 1,
        commandEvents: 2,
        characterNames: ['XBot'],
        keptCharacterNames: [],
        charactersReHomed: 0,
        characterSlugs: ['xbot'],
        characterIds: ['x1'],
        reHomedCharacterIds: [],
        clearedChannelIds: [],
      })
    );
  });

  it('re-homes shared characters with originalOwnerDiscordId=null and closedToNewUsers=true in self-serve mode and clears departing user activations', async () => {
    const personalityUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    const channelSettingsFindMany = vi
      .fn()
      .mockResolvedValue([{ channelId: 'ch-user-1' }, { channelId: 'ch-user-2' }]);
    const channelSettingsUpdateMany = vi.fn().mockResolvedValue({ count: 2 });
    const sharedTx = makeTx({
      personality: {
        findMany: vi.fn().mockResolvedValue([
          { id: 'x1', name: 'Shared', slug: 'shared' },
          { id: 'z1', name: 'Solo', slug: 'solo' },
        ]),
        updateMany: personalityUpdateMany,
      },
      channelSettings: {
        findMany: channelSettingsFindMany,
        updateMany: channelSettingsUpdateMany,
      },
      $queryRaw: vi
        .fn()
        .mockResolvedValueOnce([{ personalityId: 'x1', otherUsers: 2 }])
        .mockResolvedValueOnce([{ personalityId: 'x1' }])
        .mockResolvedValue([]),
    });
    const sharedPrisma = makePrisma(sharedTx);
    (sharedPrisma.$queryRaw as ReturnType<typeof vi.fn>).mockResolvedValue([{ created: false }]);

    const summary = await new AccountDeletionService(sharedPrisma).deleteAccount(
      'user-1',
      'discord-1',
      'self-serve'
    );

    expect(personalityUpdateMany).toHaveBeenCalledWith({
      where: { id: { in: ['x1'] } },
      data: {
        ownerId: expect.any(String),
        originalOwnerDiscordId: null,
        closedToNewUsers: true,
      },
    });
    // Clears only the departing user's own activations on re-homed characters
    expect(channelSettingsFindMany).toHaveBeenCalledWith({
      where: { activatedPersonalityId: { in: ['x1'] }, createdBy: 'user-1' },
      select: { channelId: true },
    });
    expect(channelSettingsUpdateMany).toHaveBeenCalledWith({
      where: { activatedPersonalityId: { in: ['x1'] }, createdBy: 'user-1' },
      data: { activatedPersonalityId: null },
    });
    expect(summary.characters).toBe(1);
    expect(summary.characterIds).toEqual(['z1']);
    expect(summary.characterNames).toEqual(['Solo']);
    expect(summary.characterSlugs).toEqual(['solo']);
    expect(summary.keptCharacterNames).toEqual(['Shared']);
    expect(summary.reHomedCharacterIds).toEqual(['x1']);
    expect(summary.clearedChannelIds).toEqual(['ch-user-1', 'ch-user-2']);
    expect(summary.charactersReHomed).toBe(1);
    // Pending sweep only includes deleted character z1 (not re-homed x1)
    const pendingWhere = (sharedTx.pendingMemory as { deleteMany: ReturnType<typeof vi.fn> })
      .deleteMany.mock.calls[0][0].where;
    expect(pendingWhere.OR).toEqual([
      { personaId: { in: ['p1'] } },
      { personalityId: { in: ['z1'] } },
    ]);
  });
});

describe('AccountDeletionService.deleteAccount (retention mode)', () => {
  it('re-homes cross-user characters to the sentinel and excludes them from the summary + sweep scope', async () => {
    const personalityUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    const tx = makeTx({
      personality: {
        findMany: vi.fn().mockResolvedValue([
          { id: 'x1', name: 'Shared', slug: 'shared' }, // cross-user reach → re-home
          { id: 'z1', name: 'Solo', slug: 'solo' }, // nobody else → delete
        ]),
        updateMany: personalityUpdateMany,
      },
      // Still eligible; only x1 has cross-user reach.
      $queryRaw: retentionQueryRaw({ eligible: true, reach: [{ personalityId: 'x1' }] }),
      $executeRaw: vi.fn().mockResolvedValue(0),
    });
    const prisma = makePrisma(tx);
    // ensureOrphanSentinel's prisma.$queryRaw (the sentinel bootstrap CTE).
    (prisma.$queryRaw as ReturnType<typeof vi.fn>).mockResolvedValue([{ created: false }]);

    const summary = await new AccountDeletionService(prisma).deleteAccount(
      'user-1',
      'discord-1',
      'retention'
    );

    // Re-home is a Prisma client write (NOT raw SQL) so @updatedAt bumps and the
    // change wins the sync LWW. It targets ONLY the reach-holding character (x1),
    // stamps the departed owner's Discord id as provenance, and leaves it open.
    expect(personalityUpdateMany).toHaveBeenCalledWith({
      where: { id: { in: ['x1'] } },
      data: {
        ownerId: expect.any(String),
        originalOwnerDiscordId: 'discord-1',
        closedToNewUsers: false,
      },
    });

    // Summary + sweep scope cover ONLY the deleted (non-re-homed) character.
    expect(summary.characterIds).toEqual(['z1']);
    expect(summary.characterNames).toEqual(['Solo']);
    expect(summary.keptCharacterNames).toEqual(['Shared']);
    expect(summary.reHomedCharacterIds).toEqual(['x1']);
    expect(summary.clearedChannelIds).toEqual([]);
    expect(summary.charactersReHomed).toBe(1);
    expect(summary.characters).toBe(1);
    expect(
      (tx.channelSettings as { findMany: ReturnType<typeof vi.fn> }).findMany
    ).not.toHaveBeenCalled();

    const pendingWhere = (tx.pendingMemory as { deleteMany: ReturnType<typeof vi.fn> }).deleteMany
      .mock.calls[0][0].where;
    expect(pendingWhere.OR).toEqual([
      { personaId: { in: ['p1'] } },
      { personalityId: { in: ['z1'] } },
    ]);
  });

  it('deletes every owned character normally when none have cross-user reach', async () => {
    const personalityUpdateMany = vi.fn().mockResolvedValue({ count: 0 });
    const tx = makeTx({
      personality: {
        findMany: vi.fn().mockResolvedValue([{ id: 'z1', name: 'Solo', slug: 'solo' }]),
        updateMany: personalityUpdateMany,
      },
      $queryRaw: retentionQueryRaw({ eligible: true, reach: [] }), // no cross-user reach
      $executeRaw: vi.fn().mockResolvedValue(0),
    });
    const prisma = makePrisma(tx);
    (prisma.$queryRaw as ReturnType<typeof vi.fn>).mockResolvedValue([{ created: false }]);

    const summary = await new AccountDeletionService(prisma).deleteAccount(
      'user-1',
      'discord-1',
      'retention'
    );

    // No re-home fired — nothing had cross-user reach.
    expect(personalityUpdateMany).not.toHaveBeenCalled();
    expect(summary.characterIds).toEqual(['z1']);
    expect(summary.charactersReHomed).toBe(0);
  });

  it('ABORTS without deleting when the in-transaction re-check fails (D4 TOCTOU)', async () => {
    // The user became active between cohort selection and this purge — the
    // predicate no longer holds, so the transaction must roll back rather than
    // erase a live account.
    const tx = makeTx({
      $queryRaw: retentionQueryRaw({ eligible: false, reach: [] }),
      $executeRaw: vi.fn().mockResolvedValue(0),
    });
    const prisma = makePrisma(tx);
    (prisma.$queryRaw as ReturnType<typeof vi.fn>).mockResolvedValue([{ created: false }]);

    await expect(
      new AccountDeletionService(prisma).deleteAccount('user-1', 'discord-1', 'retention')
    ).rejects.toThrow(RetentionIneligibleError);

    const userDelete = (tx.user as { delete: ReturnType<typeof vi.fn> }).delete;
    const auditCreate = (tx.retentionPurgeLog as { create: ReturnType<typeof vi.fn> }).create;
    expect(userDelete).not.toHaveBeenCalled();
    expect(auditCreate).not.toHaveBeenCalled();
  });

  it('writes the audit row INSIDE the transaction so a purge can never go unlogged', async () => {
    const tx = makeTx({
      personality: {
        findMany: vi.fn().mockResolvedValue([{ id: 'z1', name: 'Solo', slug: 'solo' }]),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      $queryRaw: retentionQueryRaw({ eligible: true, reach: [] }),
      $executeRaw: vi.fn().mockResolvedValue(0),
    });
    const prisma = makePrisma(tx);
    (prisma.$queryRaw as ReturnType<typeof vi.fn>).mockResolvedValue([{ created: false }]);

    const summary = await new AccountDeletionService(prisma).deleteAccount(
      'user-1',
      'discord-1',
      'retention',
      'ops retention:purge (dev)'
    );

    const auditCreate = (tx.retentionPurgeLog as { create: ReturnType<typeof vi.fn> }).create;
    // The write goes through the TRANSACTION client, not the base client —
    // that is what makes it atomic with the deletion it records.
    expect(auditCreate).toHaveBeenCalledTimes(1);
    expect(auditCreate.mock.calls[0][0].data).toMatchObject({
      targetDiscordId: 'discord-1',
      runContext: 'ops retention:purge (dev)',
      dbOutcome: 'success',
      offDbReconciled: 'pending',
      // The slugs the off-DB retry sweep needs for the avatar unlink.
      offDbPending: { characterSlugs: ['solo'] },
    });
    expect(summary.auditLogId).toBe('audit-1');
  });

  it('writes NO audit row for a self-serve deletion', async () => {
    // The retention ledger records purges the operator initiated. A user
    // deleting their own account is not one, and logging it would put their
    // Discord id in a table their deletion was supposed to empty.
    const tx = makeTx();
    const prisma = makePrisma(tx);

    await new AccountDeletionService(prisma).deleteAccount('user-1', 'discord-1', 'self-serve');

    expect(
      (tx.retentionPurgeLog as { create: ReturnType<typeof vi.fn> }).create
    ).not.toHaveBeenCalled();
  });

  it('records salted name-hash suppression with surviving talked-to characters and no plaintext', async () => {
    const createSupp = vi.fn().mockResolvedValue({ id: 'supp-1' });
    const tx = makeTx({
      personality: {
        findMany: vi.fn().mockResolvedValue([
          { id: 'x1', name: 'Shared', slug: 'shared' },
          { id: 'z1', name: 'Solo', slug: 'solo' },
        ]),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      $queryRaw: vi
        .fn()
        .mockResolvedValueOnce([{ personalityId: 'x1', otherUsers: 2 }])
        .mockResolvedValueOnce([{ personalityId: 'x1' }])
        .mockResolvedValue([]),
      erasedEntitySuppression: { create: createSupp },
    });
    const prisma = makePrisma(tx);
    (prisma.$queryRaw as ReturnType<typeof vi.fn>).mockResolvedValue([{ created: false }]);

    await new AccountDeletionService(prisma).deleteAccount('user-1', 'discord-1', 'self-serve');

    expect(createSupp).toHaveBeenCalledTimes(1);
    const data = createSupp.mock.calls[0][0].data as {
      salt: string;
      nameHashes: string[];
      talkedPersonalityIds: string[];
      erasedAt: Date;
      expiresAt: Date;
    };
    expect(data.salt).toMatch(/^[0-9a-f]{32}$/);
    expect(data.nameHashes).toHaveLength(3);
    expect(data.nameHashes.join(',')).not.toContain('alice');
    expect(data.nameHashes.join(',')).not.toContain('vee');
    expect(data.talkedPersonalityIds).toEqual(['x1']);
    expect(data.expiresAt.getTime() - data.erasedAt.getTime()).toBe(90 * 24 * 60 * 60 * 1000);
  });

  it('records salted name-hash suppression in retention mode with surviving talked-to characters', async () => {
    const createSupp = vi.fn().mockResolvedValue({ id: 'supp-ret-1' });
    const tx = makeTx({
      personality: {
        findMany: vi.fn().mockResolvedValue([
          { id: 'x1', name: 'Shared', slug: 'shared' },
          { id: 'z1', name: 'Solo', slug: 'solo' },
        ]),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      $queryRaw: retentionQueryRaw({
        eligible: true,
        reach: [{ personalityId: 'x1' }],
        talked: [{ personalityId: 'x1' }],
      }),
      erasedEntitySuppression: { create: createSupp },
    });
    const prisma = makePrisma(tx);
    (prisma.$queryRaw as ReturnType<typeof vi.fn>).mockResolvedValue([{ created: false }]);

    await new AccountDeletionService(prisma).deleteAccount('user-1', 'discord-1', 'retention');

    expect(createSupp).toHaveBeenCalledTimes(1);
    const data = createSupp.mock.calls[0][0].data as {
      salt: string;
      nameHashes: string[];
      talkedPersonalityIds: string[];
      erasedAt: Date;
      expiresAt: Date;
    };
    expect(data.salt).toMatch(/^[0-9a-f]{32}$/);
    expect(data.nameHashes).toHaveLength(3);
    expect(data.talkedPersonalityIds).toEqual(['x1']);
    expect(data.expiresAt.getTime() - data.erasedAt.getTime()).toBe(90 * 24 * 60 * 60 * 1000);
  });

  it('does not record suppression when deletion aborts for superuser or ineligible account', async () => {
    const superCreate = vi.fn();
    const superTx = makeTx({
      user: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({ username: 'owner', isSuperuser: true }),
        delete: vi.fn(),
      },
      erasedEntitySuppression: { create: superCreate },
    });
    await expect(
      new AccountDeletionService(makePrisma(superTx)).deleteAccount(
        'user-1',
        'discord-1',
        'self-serve'
      )
    ).rejects.toThrow(SuperuserDeletionError);
    expect(superCreate).not.toHaveBeenCalled();

    const ineligCreate = vi.fn();
    const ineligTx = makeTx({
      $queryRaw: retentionQueryRaw({ eligible: false, reach: [] }),
      erasedEntitySuppression: { create: ineligCreate },
    });
    const ineligPrisma = makePrisma(ineligTx);
    (ineligPrisma.$queryRaw as ReturnType<typeof vi.fn>).mockResolvedValue([{ created: false }]);
    await expect(
      new AccountDeletionService(ineligPrisma).deleteAccount('user-1', 'discord-1', 'retention')
    ).rejects.toThrow(RetentionIneligibleError);
    expect(ineligCreate).not.toHaveBeenCalled();
  });

  it('calls cutAuthorQuotesAfterCommit with editHooks after commit and emits structured quote log counts', async () => {
    mockLoggerWarn.mockClear();
    mockStripAuthorQuotesInTx.mockClear();
    mockCutAuthorQuotesAfterCommit.mockClear();
    const editHooks: ConversationSyncEditHooks = {
      writeMemoryContent: vi.fn().mockResolvedValue(true),
      enqueueFactExtraction: vi.fn().mockResolvedValue(undefined),
    };
    const strippedFixture: StrippedAuthorQuotes = {
      quotesRemoved: 3,
      forwardedOriginsCleared: 2,
      quotingRows: [
        {
          channelId: 'ch-1',
          personalityId: 'pers-1',
          personaId: 'persona-1',
          discordMessageIds: ['d-q1'],
          quotedReferences: [{ discordMessageId: 'd-a1', storedTexts: ['alice quote'] }],
        },
      ],
      affectedDigestRows: [{ id: 'row-1', personalityId: 'pers-1' }],
    };
    mockStripAuthorQuotesInTx.mockResolvedValueOnce(strippedFixture);
    mockCutAuthorQuotesAfterCommit.mockResolvedValueOnce({
      memoriesCut: 2,
      pendingsCut: 1,
      lockedSkipped: 1,
      chunkedSkipped: 1,
    });

    const tx = makeTx();
    const prisma = makePrisma(tx);

    await new AccountDeletionService(prisma, editHooks).deleteAccount(
      'user-1',
      'discord-1',
      'self-serve'
    );

    expect(mockStripAuthorQuotesInTx).toHaveBeenCalledWith(tx, 'discord-1');
    expect(mockCutAuthorQuotesAfterCommit).toHaveBeenCalledWith(prisma, strippedFixture, editHooks);
    expect(
      (prisma.$transaction as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]
    ).toBeLessThan(mockCutAuthorQuotesAfterCommit.mock.invocationCallOrder[0] ?? Infinity);
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      expect.objectContaining({
        discordUserId: 'discord-1',
        quotesRemoved: 3,
        forwardedOriginsCleared: 2,
        quoteMemoriesCut: 2,
        quotePendingsCut: 1,
        quoteLockedSkipped: 1,
        quoteChunkedSkipped: 1,
      }),
      'ACCOUNT DELETED'
    );
  });

  it('collects non-null feedback ownerChannelMessageIds before tx.user.delete and persists them on retention audit', async () => {
    const userFeedbackFindMany = vi
      .fn()
      .mockResolvedValue([
        { ownerChannelMessageId: '830000000000000011' },
        { ownerChannelMessageId: null },
        { ownerChannelMessageId: '830000000000000022' },
      ]);
    const userDelete = vi.fn().mockResolvedValue({});
    const retentionPurgeLogCreate = vi.fn().mockResolvedValue({ id: 'audit-fb-1' });
    const tx = makeTx({
      $queryRaw: retentionQueryRaw({ eligible: true, reach: [] }),
      user: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({ username: 'Alice', isSuperuser: false }),
        delete: userDelete,
      },
      userFeedback: { findMany: userFeedbackFindMany },
      retentionPurgeLog: { create: retentionPurgeLogCreate },
    });
    const prisma = makePrisma(tx);
    (prisma.$queryRaw as ReturnType<typeof vi.fn>).mockResolvedValue([{ created: false }]);

    const summary = await new AccountDeletionService(prisma).deleteAccount(
      'user-1',
      'discord-1',
      'retention',
      'run-1'
    );

    expect(userFeedbackFindMany).toHaveBeenCalledWith({
      where: { userId: 'user-1', ownerChannelMessageId: { not: null } },
      select: { ownerChannelMessageId: true },
    });
    expect(userFeedbackFindMany.mock.invocationCallOrder[0]).toBeLessThan(
      userDelete.mock.invocationCallOrder[0] ?? Infinity
    );
    expect(summary.feedbackMessageIds).toEqual(['830000000000000011', '830000000000000022']);
    expect(retentionPurgeLogCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          offDbPending: {
            characterSlugs: ['xbot'],
            feedbackMessageIds: ['830000000000000011', '830000000000000022'],
          },
        }),
      })
    );
  });
});
