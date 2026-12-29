import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { RECENT_DAYS_DIGEST_STATUS } from '@tzurot/common-types/constants/recentDaysDigest';
import { assembleAccountExport } from './AccountExportAssembler.js';

function emptyModel(): { findMany: ReturnType<typeof vi.fn> } {
  return { findMany: vi.fn().mockResolvedValue([]) };
}

function makePrisma(): Record<string, { findMany?: ReturnType<typeof vi.fn> }> {
  return {
    user: {
      findUniqueOrThrow: vi.fn().mockResolvedValue({
        username: 'alice',
        discordId: '1',
        configDefaults: null,
        isSuperuser: false,
      }),
    } as never,
    adminSettings: { findUnique: vi.fn().mockResolvedValue(null) } as never,
    persona: emptyModel(),
    personaPersonalityDigest: emptyModel(),
    personalityOwner: emptyModel(),
    personality: emptyModel(),
    conversationHistory: emptyModel(),
    memory: emptyModel(),
    memoryFact: emptyModel(),
    pendingMemory: emptyModel(),
    shapesPersonaMapping: emptyModel(),
    commandEvent: emptyModel(),
    userPersonalityConfig: emptyModel(),
    userPersonaHistoryConfig: emptyModel(),
    llmConfig: emptyModel(),
    ttsConfig: emptyModel(),
    personalityAlias: emptyModel(),
    userApiKey: emptyModel(),
    userCredential: emptyModel(),
    usageLog: { groupBy: vi.fn().mockResolvedValue([]) } as never,
    userFeedback: emptyModel(),
    importJob: emptyModel(),
    exportJob: emptyModel(),
    releaseDeliveryLog: emptyModel(),
    userGuildInfo: emptyModel(),
  };
}

describe('assembleAccountExport', () => {
  let prisma: ReturnType<typeof makePrisma>;

  beforeEach(() => {
    prisma = makePrisma();
  });

  it('assembles every section with the disclosure notes', async () => {
    const payload = await assembleAccountExport(prisma as unknown as PrismaClient, 'user-1');

    expect(payload.profile).toEqual({
      username: 'alice',
      discordId: '1',
      configDefaults: null,
    });
    // A non-superuser export never includes admin settings.
    expect(payload.adminSettings).toBeNull();
    for (const section of [
      'personas',
      'characters',
      'personalityDirectory',
      'conversationHistory',
      'memories',
      'facts',
      'pendingMemories',
      'personalAliases',
      'guildInfos',
      'usageSummary',
      'feedback',
      'apiKeyMetadata',
      'credentialMetadata',
      'shapesMappings',
      'commandEvents',
    ] as const) {
      expect(payload[section]).toEqual([]);
    }
    expect(payload.meta.formatVersion).toBe(3);
    expect(payload.meta.notes.join(' ')).toContain('secret material is never exported');
  });

  it('includes admin settings only for a superuser', async () => {
    (
      prisma.user as unknown as { findUniqueOrThrow: ReturnType<typeof vi.fn> }
    ).findUniqueOrThrow.mockResolvedValue({
      username: 'owner',
      discordId: '1',
      configDefaults: { maxImages: 4 },
      isSuperuser: true,
    });
    (
      prisma.adminSettings as unknown as { findUnique: ReturnType<typeof vi.fn> }
    ).findUnique.mockResolvedValue({ id: 'admin-1', systemSettings: { fallbackModel: 'x' } });

    const payload = await assembleAccountExport(prisma as unknown as PrismaClient, 'user-1');

    expect(payload.adminSettings).toEqual({
      id: 'admin-1',
      systemSettings: { fallbackModel: 'x' },
    });
    // Personal config defaults ride in the profile.
    expect((payload.profile as { configDefaults: unknown }).configDefaults).toEqual({
      maxImages: 4,
    });
  });

  it('filters out dead all-null personality-config anchor rows', async () => {
    prisma.userPersonalityConfig.findMany?.mockResolvedValue([
      {
        id: 'live',
        personaId: 'p',
        llmConfigId: null,
        visionConfigId: null,
        ttsConfigId: null,
        configOverrides: null,
      },
      {
        id: 'dead',
        personaId: null,
        llmConfigId: null,
        visionConfigId: null,
        ttsConfigId: null,
        configOverrides: null,
      },
    ]);

    const payload = await assembleAccountExport(prisma as unknown as PrismaClient, 'user-1');

    expect(payload.personalityConfigs).toEqual([expect.objectContaining({ id: 'live' })]);
  });

  it('selects only metadata columns for keys and credentials (never secret columns)', async () => {
    await assembleAccountExport(prisma as unknown as PrismaClient, 'user-1');

    const keySelect = prisma.userApiKey.findMany?.mock.calls[0][0].select;
    expect(keySelect).toEqual({ id: true, provider: true, createdAt: true, updatedAt: true });
    const credSelect = prisma.userCredential.findMany?.mock.calls[0][0].select;
    expect(credSelect).toEqual({
      id: true,
      service: true,
      credentialType: true,
      createdAt: true,
      expiresAt: true,
    });
  });

  it('scopes the recent-days digest fetch to the exported personas, text-only, bounded, with the personality directory fields', async () => {
    prisma.persona.findMany?.mockResolvedValue([{ id: 'persona-1' }, { id: 'persona-2' }]);
    prisma.personaPersonalityDigest.findMany?.mockResolvedValue([]);

    await assembleAccountExport(prisma as unknown as PrismaClient, 'user-1');

    const call = prisma.personaPersonalityDigest.findMany?.mock.calls[0][0];
    // An exact object match: dropping either the persona scope (cross-user
    // isolation) or the text-only filter reds this test.
    expect(call.where).toEqual({
      personaId: { in: ['persona-1', 'persona-2'] },
      digestText: { not: null },
      digestStatus: RECENT_DAYS_DIGEST_STATUS.DONE,
    });
    expect(call.take).toBeGreaterThan(0);
    expect(call.include).toEqual({ personality: { select: { slug: true, name: true } } });
  });

  it('drops a digest row whose text is an empty string', async () => {
    prisma.persona.findMany?.mockResolvedValue([{ id: 'persona-1' }]);
    prisma.personaPersonalityDigest.findMany?.mockResolvedValue([
      {
        personaId: 'persona-1',
        personalityId: 'c1',
        digestText: '',
        generatedAt: null,
        windowStart: null,
        personality: { slug: 's', name: 'n' },
      },
    ]);

    const payload = await assembleAccountExport(prisma as unknown as PrismaClient, 'user-1');

    expect(payload.personas[0].digests).toEqual([]);
  });

  it('sweeps the small sections too — feedback past the page boundary is not clipped', async () => {
    const pageOne = Array.from({ length: 1000 }, (_, i) => ({ id: `fb-${i}` }));
    prisma.userFeedback.findMany
      ?.mockResolvedValueOnce(pageOne)
      .mockResolvedValueOnce([{ id: 'fb-1000' }]);

    const payload = await assembleAccountExport(prisma as unknown as PrismaClient, 'user-1');

    expect(payload.feedback).toHaveLength(1001);
  });

  it('cursor-sweeps big tables past the page boundary without clipping', async () => {
    // Personas drive the sweep filters; one persona is enough.
    prisma.persona.findMany?.mockResolvedValue([{ id: 'persona-1' }]);
    const pageOne = Array.from({ length: 1000 }, (_, i) => ({
      id: `row-${i}`,
      personalityId: 'char-1',
    }));
    const pageTwo = [{ id: 'row-1000', personalityId: 'char-1' }];
    prisma.conversationHistory.findMany
      ?.mockResolvedValueOnce(pageOne)
      .mockResolvedValueOnce(pageTwo);

    const payload = await assembleAccountExport(prisma as unknown as PrismaClient, 'user-1');

    expect(payload.conversationHistory).toHaveLength(1001);
    const secondCall = prisma.conversationHistory.findMany?.mock.calls[1][0];
    expect(secondCall.cursor).toEqual({ id: 'row-999' });
    expect(secondCall.skip).toBe(1);
  });

  it('directory covers unowned personalities referenced by conversations', async () => {
    prisma.persona.findMany?.mockResolvedValue([{ id: 'persona-1' }]);
    // No owned characters (personality.findMany first two calls return []),
    // but conversations reference someone else's character.
    prisma.conversationHistory.findMany?.mockResolvedValue([
      { id: 'msg-1', personalityId: 'char-unowned' },
    ]);
    prisma.personality.findMany
      ?.mockResolvedValueOnce([]) // directlyOwned id scan
      .mockResolvedValueOnce([]) // owned+co-owned definition fetch
      .mockResolvedValueOnce([{ id: 'char-unowned', name: 'Azura', slug: 'azura' }]); // directory fill

    const payload = await assembleAccountExport(prisma as unknown as PrismaClient, 'user-1');

    expect(payload.characters).toEqual([]);
    expect(payload.personalityDirectory).toEqual([
      { id: 'char-unowned', name: 'Azura', slug: 'azura' },
    ]);
    // Directory lookup fetches only name/slug — never the full definition of
    // a character the user doesn't own.
    const directoryCall = prisma.personality.findMany?.mock.calls[2][0];
    expect(directoryCall.select).toEqual({ id: true, name: true, slug: true });
  });

  it('sweeps command events keyed on the Discord id, not the internal UUID', async () => {
    prisma.commandEvent.findMany?.mockResolvedValue([{ id: 'ce-1', command: 'help' }]);

    const payload = await assembleAccountExport(prisma as unknown as PrismaClient, 'user-1');

    expect(payload.commandEvents).toEqual([{ id: 'ce-1', command: 'help' }]);
    // The bug this test exists to catch: passing the internal UUID ('user-1')
    // instead of the profile's discordId ('1') would silently return nothing
    // in production, since command_events has no user-UUID FK at all.
    const call = prisma.commandEvent.findMany?.mock.calls[0][0];
    expect(call.where).toEqual({ userId: '1' });
  });

  it('omits summarizer/retrieval bookkeeping columns from the memory fetch, keeping assistantSummary', async () => {
    await assembleAccountExport(prisma as unknown as PrismaClient, 'user-1');

    const call = prisma.memory.findMany?.mock.calls[0][0];
    expect(call.omit).toEqual({
      summaryStatus: true,
      summaryAttempts: true,
      summaryModel: true,
      summaryPromptVersion: true,
      sourceContentHash: true,
      summaryRequestedAt: true,
      summaryCompletedAt: true,
      summaryLastError: true,
      lastRetrievedAt: true,
      retrievalCount: true,
      factsExtractedAt: true,
    });
    expect(call.omit).not.toHaveProperty('assistantSummary');
    expect(call.omit).not.toHaveProperty('thinkingContent');
  });

  it('excludes deleted rows from the history, memory and fact fetches, keeping superseded facts', async () => {
    prisma.persona.findMany?.mockResolvedValue([{ id: 'persona-1' }]);

    await assembleAccountExport(prisma as unknown as PrismaClient, 'user-1');

    expect(prisma.conversationHistory.findMany?.mock.calls[0][0].where).toEqual({
      personaId: { in: ['persona-1'] },
      deletedAt: null,
    });
    expect(prisma.memory.findMany?.mock.calls[0][0].where).toEqual({
      personaId: { in: ['persona-1'] },
      visibility: { not: 'deleted' },
    });
    // No supersededAt filter: a superseded fact with normal visibility stays in.
    expect(prisma.memoryFact.findMany?.mock.calls[0][0].where).toEqual({
      personaId: { in: ['persona-1'] },
      visibility: { not: 'deleted' },
      forgotten: false,
    });
  });

  it('states in the notes that forgotten and deleted rows are not exported', async () => {
    const payload = await assembleAccountExport(prisma as unknown as PrismaClient, 'user-1');

    const notes = payload.meta.notes.join(' ');
    expect(notes).toContain(
      'Forgotten memories and facts, deleted messages and rerolled replies are not included. A deleted message or rerolled reply is erased by a daily cleanup at most about 30 days after it was deleted. A forgotten memory is erased by a daily cleanup about 30 days after it was forgotten. A forgotten fact stays stored, hidden, until its persona or character is deleted, or the account is erased.'
    );
    expect(notes).toContain('memories you have not forgotten are included');
  });

  it('falls back to unknown-<id8> for directory ids that no longer resolve', async () => {
    prisma.persona.findMany?.mockResolvedValue([{ id: 'persona-1' }]);
    prisma.memory.findMany?.mockResolvedValue([
      { id: 'mem-1', personalityId: 'deadbeef-0000-0000-0000-000000000000' },
    ]);
    // Directory fill finds nothing for the referenced id.
    prisma.personality.findMany?.mockResolvedValue([]);

    const payload = await assembleAccountExport(prisma as unknown as PrismaClient, 'user-1');

    expect(payload.personalityDirectory).toEqual([
      {
        id: 'deadbeef-0000-0000-0000-000000000000',
        name: 'Unknown character',
        slug: 'unknown-deadbeef',
      },
    ]);
  });

  it('omits internal retry bookkeeping from pendingMemory fetches and scopes to exported personas', async () => {
    prisma.persona.findMany?.mockResolvedValue([{ id: 'persona-1' }]);

    await assembleAccountExport(prisma as unknown as PrismaClient, 'user-1');

    const call = prisma.pendingMemory.findMany?.mock.calls[0][0];
    expect(call.where).toEqual({ personaId: { in: ['persona-1'] } });
    expect(call.omit).toEqual({
      attempts: true,
      lastAttemptAt: true,
      error: true,
    });
  });

  it('queries personalityAlias scoped to userId and userGuildInfo ordered by guildId ascending', async () => {
    await assembleAccountExport(prisma as unknown as PrismaClient, 'user-1');

    const aliasCall = prisma.personalityAlias.findMany?.mock.calls[0][0];
    expect(aliasCall.where).toEqual({ userId: 'user-1' });

    const guildCall = prisma.userGuildInfo.findMany?.mock.calls[0][0];
    expect(guildCall.where).toEqual({ userId: 'user-1' });
    expect(guildCall.orderBy).toEqual({ guildId: 'asc' });
  });

  it('includes personalities referenced by personal aliases and pending memories in personalityDirectory', async () => {
    prisma.persona.findMany?.mockResolvedValue([{ id: 'persona-1' }]);
    prisma.pendingMemory.findMany?.mockResolvedValue([
      { id: 'pm-1', personalityId: 'char-from-pending' },
    ]);
    prisma.personalityAlias.findMany?.mockResolvedValue([
      { id: 'alias-1', alias: 'nick', personalityId: 'char-from-alias', userId: 'user-1' },
    ]);
    prisma.personality.findMany
      ?.mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: 'char-from-pending', name: 'Pending Char', slug: 'pending-char' },
        { id: 'char-from-alias', name: 'Alias Char', slug: 'alias-char' },
      ]);

    const payload = await assembleAccountExport(prisma as unknown as PrismaClient, 'user-1');

    expect(payload.personalityDirectory).toEqual(
      expect.arrayContaining([
        { id: 'char-from-pending', name: 'Pending Char', slug: 'pending-char' },
        { id: 'char-from-alias', name: 'Alias Char', slug: 'alias-char' },
      ])
    );
  });

  it('discloses held replies, diagnostic logs, preset change notices, account timestamps, and pending-memory retry bookkeeping in EXPORT_NOTES', async () => {
    const payload = await assembleAccountExport(prisma as unknown as PrismaClient, 'user-1');

    const notes = payload.meta.notes.join(' ');
    expect(notes).toContain('Pending memories omit internal retry bookkeeping');
    expect(notes).toContain('Held replies awaiting delivery confirmation');
    expect(notes).toContain('7-day diagnostic logs');
    expect(notes).toContain('one-time model-preset change notices');
    expect(notes).toContain('internal account activity and retention timestamps');
  });
});
