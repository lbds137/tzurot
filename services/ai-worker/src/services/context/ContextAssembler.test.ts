import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => mockLogger,
  };
});

import { MessageRole } from '@tzurot/common-types/constants/message';
import { type ResolvedConfigOverrides } from '@tzurot/common-types/schemas/api/configOverrides';
import { type ConversationMessage } from '@tzurot/common-types/types/conversationMessage';
import { type JobContext } from '@tzurot/common-types/types/jobs';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { rawAssemblyInputsSchema } from '@tzurot/common-types/types/schemas/rawEnvelope';
import { formatConversationHistoryAsXml } from '../../jobs/utils/conversationUtils.js';
import { ContextAssembler, type ContextAssemblerDeps } from './ContextAssembler.js';
import type { ContextDataSource } from './types.js';

const PERSONALITY = { id: 'pers-1', name: 'Lila' } as LoadedPersonality;

/**
 * Mock the windowed history fetch. The assembler destructures `.messages` and
 * `.meta`, so a bare-array mock hands it `undefined` for both — which throws
 * far from the cause. Meta describes an unfull window (nothing evicted), which
 * is what every case here wants unless it says otherwise.
 */
function mockHistoryWindow(messages: { id?: string; [key: string]: unknown }[] = []) {
  return vi.fn().mockResolvedValue({
    messages,
    meta: {
      inScopeCount: messages.length,
      evicted: 0,
      take: messages.length,
      chunk: 0,
      headRowId: messages[0]?.id ?? null,
      degraded: false,
    },
  });
}

function makeDeps(overrides: Partial<Record<string, unknown>> = {}): ContextAssemblerDeps {
  return {
    dataSource: {
      getChannelHistoryWindow: mockHistoryWindow(),
      getCrossChannelHistory: vi.fn().mockResolvedValue([]),
      getUserTimezone: vi.fn().mockResolvedValue('UTC'),
      getContextEpoch: vi.fn().mockResolvedValue(undefined),
      getMessageByDiscordId: vi.fn().mockResolvedValue(null),
      findUserByDiscordId: vi.fn().mockResolvedValue(null),
      findUserIdsByDiscordIds: vi.fn().mockResolvedValue(new Map()),
      getPersonalityNamesByIds: vi.fn().mockResolvedValue(new Map()),
      getUserIdentitiesByDiscordIds: vi.fn().mockResolvedValue(new Map()),
      getDeniedMessageIdsForLiveCopies: vi.fn().mockResolvedValue([]),
      getStoredTurnMessageIds: vi.fn().mockResolvedValue([]),
      getUsableAssistantSummariesByTriggerIds: vi.fn().mockResolvedValue(new Map()),
      ...(overrides.dataSource as object),
    } as unknown as ContextDataSource,
    userService: {
      getOrCreateUser: vi.fn().mockResolvedValue({ userId: 'internal-1' }),
      ...(overrides.userService as object),
    },
    personaResolver: {
      resolve: vi
        .fn()
        .mockResolvedValue({ config: { personaId: 'persona-1', preferredName: 'Vee' } }),
      ...(overrides.personaResolver as object),
    },
    guildInfoRecorder: {
      record: vi.fn().mockResolvedValue(undefined),
      ...(overrides.guildInfoRecorder as object),
    },
  } as unknown as ContextAssemblerDeps;
}

function makeJobContext(partial: Partial<JobContext> = {}): JobContext {
  return {
    userId: '123456789012345678',
    userName: 'lbds137',
    channelId: 'chan-1',
    rawAssemblyInputs: { rawMessageContent: 'hello' },
    turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
    ...partial,
  } as JobContext;
}

describe('ContextAssembler.assembleCore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('throws when the raw envelope is absent (assembler is envelope-only)', async () => {
    const assembler = new ContextAssembler(makeDeps());
    await expect(
      assembler.assembleCore(
        makeJobContext({ rawAssemblyInputs: undefined }),
        PERSONALITY,
        undefined
      )
    ).rejects.toThrow('rawAssemblyInputs missing');
  });

  it('throws when channelId is missing', async () => {
    const assembler = new ContextAssembler(makeDeps());
    await expect(
      assembler.assembleCore(makeJobContext({ channelId: undefined }), PERSONALITY, undefined)
    ).rejects.toThrow('channelId missing');
  });

  it('weigh-in: nulls the output persona AND applies no context-epoch cutoff', async () => {
    const epoch = new Date('2026-05-01T00:00:00Z');
    const deps = makeDeps({
      dataSource: { getContextEpoch: vi.fn().mockResolvedValue(epoch) },
    });
    const assembler = new ContextAssembler(deps);

    const core = await assembler.assembleCore(
      makeJobContext({ isWeighIn: true }),
      PERSONALITY,
      undefined
    );

    // Output persona is nulled for the anonymous poke...
    expect(core.activePersonaId).toBeNull();
    expect(core.activePersonaName).toBeNull();
    // ...and the persona-scoped STM-reset epoch is NOT applied: weigh-in is a
    // channel-scoped summon, so one user's personal /conversation reset must
    // not bound the shared channel history. The lookup is skipped entirely
    // (not just discarded) — no wasted query, no cutoff.
    expect(deps.personaResolver.resolve).toHaveBeenCalledWith('123456789012345678', 'pers-1');
    expect(deps.dataSource.getContextEpoch).not.toHaveBeenCalled();
    expect(core.contextEpoch).toBeUndefined();
  });

  it('incognito=false on a weigh-in job keeps the persona + applies the epoch', async () => {
    const epoch = new Date('2026-05-01T00:00:00Z');
    const deps = makeDeps({
      dataSource: { getContextEpoch: vi.fn().mockResolvedValue(epoch) },
    });
    const assembler = new ContextAssembler(deps);

    // isWeighIn drives the read-the-room framing; incognito=false makes the
    // summon PERSONAL — the persona attribution and the STM-reset epoch are
    // restored even though the framing stays weigh-in.
    const core = await assembler.assembleCore(
      makeJobContext({ isWeighIn: true, incognito: false }),
      PERSONALITY,
      undefined
    );

    expect(core.activePersonaId).toBe('persona-1');
    expect(core.activePersonaName).toBe('Vee');
    expect(deps.dataSource.getContextEpoch).toHaveBeenCalled();
    expect(core.contextEpoch).toEqual(epoch);
  });

  it('assembles the core surfaces: upsert, persona, timezone, epoch, history', async () => {
    const epoch = new Date('2026-05-01T00:00:00Z');
    const deps = makeDeps({
      dataSource: {
        getContextEpoch: vi.fn().mockResolvedValue(epoch),
        getChannelHistoryWindow: mockHistoryWindow([
          {
            id: 'm1',
            role: MessageRole.User,
            content: 'hi',
            createdAt: new Date(),
            discordMessageId: ['d1'],
          },
        ]),
      },
    });
    const assembler = new ContextAssembler(deps);

    const core = await assembler.assembleCore(
      makeJobContext({
        rawAssemblyInputs: { rawMessageContent: 'hello', rawAuthorDisplayName: 'Vladlena' },
      }),
      PERSONALITY,
      { maxMessages: 30, maxAge: 7200 } as ResolvedConfigOverrides
    );

    expect(deps.userService.getOrCreateUser).toHaveBeenCalledWith(
      '123456789012345678',
      'lbds137',
      'Vladlena'
    );
    expect(deps.personaResolver.resolve).toHaveBeenCalledWith('123456789012345678', 'pers-1');
    // Epoch lookup uses the freshly-derived internal id + persona id.
    expect(deps.dataSource.getContextEpoch).toHaveBeenCalledWith(
      'internal-1',
      'pers-1',
      'persona-1'
    );
    // History hydration mirrors the bot-side dbLimit derivation + epoch + maxAge.
    expect(deps.dataSource.getChannelHistoryWindow).toHaveBeenCalledWith({
      channelId: 'chan-1',
      cap: 30,
      contextEpoch: epoch,
      maxAgeSeconds: 7200,
      excludeDiscordMessageId: undefined,
    });

    expect(core.userInternalId).toBe('internal-1');
    expect(core.activePersonaId).toBe('persona-1');
    expect(core.activePersonaName).toBe('Vee');
    expect(core.userTimezone).toBe('UTC');
    expect(core.contextEpoch).toBe(epoch);
    expect(core.history).toHaveLength(1);
  });

  it('delegates trigger-message exclusion to the fetch predicate, un-compensated', async () => {
    // bot-client persists the trigger before submitting the job, so the channel
    // history fetch would otherwise include it and the message would appear
    // twice: in the assembled history and as the current user turn.
    //
    // The exclusion is now the fetch's own predicate rather than a post-filter
    // here, so what this layer owns is passing it down — and NOT inflating the
    // cap to compensate, which the post-filter era required. The exclusion's
    // effect on the rows is pinned in ConversationHistoryService.test.ts
    // ('excludes the trigger message DB-side'); there is nothing left for a
    // mocked data source to demonstrate about it.
    const deps = makeDeps();
    const assembler = new ContextAssembler(deps);

    await assembler.assembleCore(makeJobContext({ triggerMessageId: 'd-trigger' }), PERSONALITY, {
      maxMessages: 30,
      maxAge: 7200,
    } as ResolvedConfigOverrides);

    expect(deps.dataSource.getChannelHistoryWindow).toHaveBeenCalledWith(
      expect.objectContaining({ cap: 30, excludeDiscordMessageId: 'd-trigger' })
    );
  });

  it('passes the cap through unchanged when no triggerMessageId is present', async () => {
    const deps = makeDeps();
    const assembler = new ContextAssembler(deps);

    await assembler.assembleCore(makeJobContext({ triggerMessageId: undefined }), PERSONALITY, {
      maxMessages: 30,
      maxAge: 7200,
    } as ResolvedConfigOverrides);

    expect(deps.dataSource.getChannelHistoryWindow).toHaveBeenCalledWith({
      channelId: 'chan-1',
      cap: 30,
      contextEpoch: undefined,
      maxAgeSeconds: 7200,
      excludeDiscordMessageId: undefined,
    });
  });

  it('keeps all history when no triggerMessageId is present', async () => {
    const deps = makeDeps({
      dataSource: {
        getChannelHistoryWindow: mockHistoryWindow([
          {
            id: 'm-a',
            role: MessageRole.User,
            content: 'a',
            createdAt: new Date('2026-05-01T00:00:00Z'),
            discordMessageId: ['d-a'],
          },
        ]),
      },
    });
    const assembler = new ContextAssembler(deps);

    const core = await assembler.assembleCore(
      makeJobContext({ triggerMessageId: undefined }),
      PERSONALITY,
      undefined
    );

    expect(core.history).toHaveLength(1);
  });

  it('falls back to the username when rawAuthorDisplayName is absent', async () => {
    const deps = makeDeps();
    const assembler = new ContextAssembler(deps);

    await assembler.assembleCore(makeJobContext(), PERSONALITY, undefined);

    expect(deps.userService.getOrCreateUser).toHaveBeenCalledWith(
      '123456789012345678',
      'lbds137',
      'lbds137'
    );
  });

  it('throws when getOrCreateUser returns null', async () => {
    const deps = makeDeps({
      userService: { getOrCreateUser: vi.fn().mockResolvedValue(null) },
    });
    const assembler = new ContextAssembler(deps);

    await expect(assembler.assembleCore(makeJobContext(), PERSONALITY, undefined)).rejects.toThrow(
      'getOrCreateUser refused to provision'
    );
  });

  it('merges envelope extended context: user lookup + REAL placeholder resolution + REAL merge', async () => {
    const dbRow = {
      id: 'db-1',
      role: MessageRole.User,
      content: 'older message',
      createdAt: new Date('2026-06-01T00:00:00Z'),
      personaId: 'persona-9',
      discordMessageId: ['d-db'],
    };
    const deps = makeDeps({
      dataSource: {
        getChannelHistoryWindow: mockHistoryWindow([dbRow]),
        // The extended-context author has an existing account.
        findUserIdsByDiscordIds: vi.fn().mockResolvedValue(new Map([['555', 'internal-555']])),
      },
      userService: {
        getOrCreateUser: vi.fn().mockResolvedValue({ userId: 'internal-1' }),
      },
      personaResolver: {
        resolve: vi
          .fn()
          .mockResolvedValue({ config: { personaId: 'persona-555', preferredName: 'Ext' } }),
      },
    });
    const assembler = new ContextAssembler(deps);

    const core = await assembler.assembleCore(
      makeJobContext({
        rawAssemblyInputs: {
          rawMessageContent: 'hello',
          rawExtendedContextMessages: [
            {
              id: 'd-ext',
              role: MessageRole.User,
              content: 'extended message',
              createdAt: '2026-06-02T00:00:00.000Z',
              personaId: 'discord:555', // pre-resolution placeholder
              discordMessageId: ['d-ext'],
            },
          ],
          rawExtendedContextUsers: [
            { discordId: '555', username: 'extuser', displayName: 'Ext User' },
          ],
        },
      }),
      PERSONALITY,
      undefined
    );

    expect(deps.dataSource.findUserIdsByDiscordIds).toHaveBeenCalledWith(['555']);
    // Merged: db row + extended row, sorted oldest-first by the REAL merge.
    expect(core.history.map(m => m.id)).toEqual(['db-1', 'd-ext']);
    // The REAL shared resolver replaced the discord: placeholder with a UUID.
    const ext = core.history.find(m => m.id === 'd-ext');
    expect(ext?.personaId).toBe('persona-555');
    expect(ext?.createdAt).toBeInstanceOf(Date);
    // Wire shape lacks channelId/guildId; the assembler fills them from the
    // job (same-channel by construction) so assembled rows are structurally
    // complete ConversationMessages.
    expect(ext?.channelId).toBe('chan-1');
    expect(ext?.guildId).toBeNull();
  });

  it('keeps extended-context messages and skips persona resolution when the account lookup fails', async () => {
    const resolve = vi
      .fn()
      .mockResolvedValue({ config: { personaId: 'persona-555', preferredName: 'Ext' } });
    const deps = makeDeps({
      dataSource: {
        findUserIdsByDiscordIds: vi.fn().mockRejectedValue(new Error('db down')),
      },
      personaResolver: { resolve },
    });
    const assembler = new ContextAssembler(deps);

    const core = await assembler.assembleCore(
      makeJobContext({
        rawAssemblyInputs: {
          rawMessageContent: 'hello',
          rawExtendedContextMessages: [
            {
              id: 'd-ext',
              role: MessageRole.User,
              content: 'extended message',
              createdAt: '2026-06-02T00:00:00.000Z',
              personaId: 'discord:555',
              discordMessageId: ['d-ext'],
            },
          ],
          rawExtendedContextUsers: [
            { discordId: '555', username: 'extuser', displayName: 'Ext User' },
          ],
        },
      }),
      PERSONALITY,
      undefined
    );

    // The turn goes on: the message survives with its content and no persona.
    const ext = core.history.find(m => m.id === 'd-ext');
    expect(ext?.content).toBe('extended message');
    expect(ext?.personaId).toBe('');
    // The active speaker still resolves; the failed lookup adds no persona call for user 555.
    const resolvedIds = resolve.mock.calls.map(call => call[0]);
    expect(resolvedIds).not.toContain('555');
  });

  it('leaves referencedMessages undefined when the envelope carries no raw references', async () => {
    const assembler = new ContextAssembler(makeDeps());
    const core = await assembler.assembleCore(makeJobContext(), PERSONALITY, undefined);
    expect(core.referencedMessages).toBeUndefined();
  });

  it('re-keys the raw guild map to persona UUIDs without mutating the envelope copy', async () => {
    // Models the real resolution chain the shared resolver walks:
    //   discordId '555' --findUserIdsByDiscordIds--> internal UUID 'internal-555'
    //   --personaResolver.resolve--> persona UUID 'persona-555'
    // so the guild map's `discord:555` key remaps to `persona-555`.
    const deps = makeDeps({
      dataSource: {
        findUserIdsByDiscordIds: vi.fn().mockResolvedValue(new Map([['555', 'internal-555']])),
      },
      userService: {
        getOrCreateUser: vi.fn().mockResolvedValue({ userId: 'internal-1' }),
      },
      personaResolver: {
        resolve: vi
          .fn()
          .mockResolvedValue({ config: { personaId: 'persona-555', preferredName: 'Ext' } }),
      },
    });
    const assembler = new ContextAssembler(deps);
    const jobContext = makeJobContext({
      rawAssemblyInputs: {
        rawMessageContent: 'hello',
        rawExtendedContextMessages: [
          {
            id: 'd-ext',
            role: MessageRole.User,
            content: 'extended message',
            createdAt: '2026-06-02T00:00:00.000Z',
            personaId: 'discord:555',
            discordMessageId: ['d-ext'],
          },
        ],
        rawExtendedContextUsers: [
          { discordId: '555', username: 'extuser', displayName: 'Ext User' },
        ],
        rawParticipantGuildInfo: {
          'discord:555': { roles: ['Admin', 'Dev'], displayColor: '#FF00FF' },
        },
        rawActiveGuildMemberInfo: { roles: ['Mod'], joinedAt: '2024-01-01T00:00:00.000Z' },
      },
    });

    const core = await assembler.assembleCore(jobContext, PERSONALITY, undefined);

    // The REAL shared resolver re-keyed discord:555 → the resolved persona UUID.
    expect(core.participantGuildInfo).toEqual({
      'persona-555': { roles: ['Admin', 'Dev'], displayColor: '#FF00FF' },
    });
    // The envelope's own copy stays pristine (clone isolation).
    expect(jobContext.rawAssemblyInputs?.rawParticipantGuildInfo).toEqual({
      'discord:555': { roles: ['Admin', 'Dev'], displayColor: '#FF00FF' },
    });
    // The trigger user's guild info passes through unchanged.
    expect(core.activePersonaGuildInfo).toEqual({
      roles: ['Mod'],
      joinedAt: '2024-01-01T00:00:00.000Z',
    });
  });

  it('leaves the guild surfaces undefined when the envelope carries no raw forms', async () => {
    const assembler = new ContextAssembler(makeDeps());
    const core = await assembler.assembleCore(makeJobContext(), PERSONALITY, undefined);
    expect(core.participantGuildInfo).toBeUndefined();
    expect(core.activePersonaGuildInfo).toBeUndefined();
  });

  it('preserves an EMPTY guild map (not undefined) when no extended-context messages merge', async () => {
    // ABSENT (undefined) vs EMPTY ({}) must survive the no-messages early
    // return: the ContextStep adopt-guard keys off the raw field's presence,
    // so collapsing {} → undefined here would clobber a valid empty payload.
    const assembler = new ContextAssembler(makeDeps());
    const core = await assembler.assembleCore(
      makeJobContext({
        rawAssemblyInputs: {
          rawMessageContent: 'hello',
          rawParticipantGuildInfo: {},
        },
      }),
      PERSONALITY,
      undefined
    );
    expect(core.participantGuildInfo).toEqual({});
  });

  it('enriches raw references: stubs against assembled history, DB transcripts for the rest', async () => {
    const historyRow = {
      id: 'db-1',
      role: MessageRole.User,
      content: 'already in history',
      createdAt: new Date('2026-06-01T00:00:00Z'),
      discordMessageId: ['d-in-history'],
    };
    const deps = makeDeps({
      dataSource: {
        getChannelHistoryWindow: mockHistoryWindow([historyRow]),
        // Transcript lookup for the voice reference.
        getMessageByDiscordId: vi.fn().mockResolvedValue({ content: 'db transcript' }),
      },
    });
    const assembler = new ContextAssembler(deps);

    const baseRef = {
      discordUserId: 'u1',
      authorUsername: 'a',
      authorDisplayName: 'A',
      embeds: '',
      timestamp: '2026-06-01T00:01:00.000Z',
      locationContext: '',
    };
    const core = await assembler.assembleCore(
      makeJobContext({
        rawAssemblyInputs: {
          rawMessageContent: 'hello',
          rawReferencedMessages: [
            { ...baseRef, referenceNumber: 1, discordMessageId: 'd-in-history', content: 'dup' },
            {
              ...baseRef,
              referenceNumber: 2,
              discordMessageId: 'd-voice',
              content: 'voice msg',
              attachments: [
                {
                  url: 'https://cdn/v.ogg',
                  contentType: 'audio/ogg',
                  name: 'v.ogg',
                  isVoiceMessage: true,
                },
              ],
            },
          ],
        },
      }),
      PERSONALITY,
      undefined,
      { referenceDedupNowMs: new Date('2026-06-01T00:01:30Z').getTime() }
    );

    expect(core.referencedMessages).toHaveLength(2);
    expect(core.referencedMessages?.[0].isDeduplicated).toBe(true);
    expect(core.referencedMessages?.[1].content).toBe(
      'voice msg\n\n[Voice transcript]: db transcript'
    );
    expect(deps.dataSource.getMessageByDiscordId).toHaveBeenCalledWith('d-voice');
  });

  it('rewrites a mentioned NON-participant through the REAL shared kernels to the Discord name', async () => {
    const deps = makeDeps({
      personaResolver: {
        // The mention's persona (persona-7) differs from the trigger user's
        // active persona (persona-active), so only history can make the
        // mentioned person a participant.
        resolve: vi.fn(async (discordUserId: string) =>
          discordUserId === '567890123456789012'
            ? { config: { personaId: 'persona-7', preferredName: 'Mentioned' } }
            : { config: { personaId: 'persona-active', preferredName: 'Active One' } }
        ),
      },
    });
    const assembler = new ContextAssembler(deps);

    const core = await assembler.assembleCore(
      makeJobContext({
        rawAssemblyInputs: {
          rawMessageContent: 'hi <@567890123456789012>',
          rawMentionedUsers: [
            { discordId: '567890123456789012', username: 'someone', displayName: 'Someone' },
          ],
        },
      }),
      PERSONALITY,
      undefined
    );

    // Empty history: the mentioned person takes part in no past turn, so the
    // persona's preferred name stays out of the prompt and the Discord name
    // ships instead.
    expect(core.messageContent).toBe('hi @Someone');
  });

  it('rewrites a mentioned user WITH a history row to the preferred persona name', async () => {
    const deps = makeDeps({
      personaResolver: {
        resolve: vi.fn(async (discordUserId: string) =>
          discordUserId === '567890123456789012'
            ? { config: { personaId: 'persona-7', preferredName: 'Mentioned' } }
            : { config: { personaId: 'persona-active', preferredName: 'Active One' } }
        ),
      },
      dataSource: {
        // The mentioned person has an account.
        findUserByDiscordId: vi.fn().mockResolvedValue({ id: 'internal-7', username: 'mentioned' }),
        getChannelHistoryWindow: mockHistoryWindow([
          {
            id: 'db-7',
            role: MessageRole.User,
            content: 'a past turn',
            createdAt: new Date('2026-06-01T00:00:00Z'),
            personaId: 'persona-7',
            personaName: 'Mentioned',
            discordMessageId: ['d-7'],
          },
        ]),
      },
    });
    const assembler = new ContextAssembler(deps);

    const core = await assembler.assembleCore(
      makeJobContext({
        rawAssemblyInputs: {
          rawMessageContent: 'hi <@567890123456789012>',
          rawMentionedUsers: [
            { discordId: '567890123456789012', username: 'someone', displayName: 'Someone' },
          ],
        },
      }),
      PERSONALITY,
      undefined
    );

    // The history row makes the mentioned person a participant, so the
    // preferred persona name ships.
    expect(core.messageContent).toBe('hi @Mentioned');
  });

  it('keeps an anonymous-turn history row from earning the preferred persona name', async () => {
    const deps = makeDeps({
      personaResolver: {
        resolve: vi.fn(async (discordUserId: string) =>
          discordUserId === '567890123456789012'
            ? { config: { personaId: 'persona-7', preferredName: 'Mentioned' } }
            : { config: { personaId: 'persona-active', preferredName: 'Active One' } }
        ),
      },
      dataSource: {
        getChannelHistoryWindow: mockHistoryWindow([
          {
            id: 'db-7',
            role: MessageRole.User,
            content: 'anonymous turn',
            createdAt: new Date('2026-06-01T00:00:00Z'),
            personaId: 'persona-7',
            personaName: 'Mentioned',
            discordMessageId: ['d-7'],
            messageMetadata: {
              turnMode: { usesPast: true, leavesTrace: false, knowsYou: false },
            },
          },
        ]),
      },
    });
    const assembler = new ContextAssembler(deps);

    const core = await assembler.assembleCore(
      makeJobContext({
        rawAssemblyInputs: {
          rawMessageContent: 'hi <@567890123456789012>',
          rawMentionedUsers: [
            { discordId: '567890123456789012', username: 'someone', displayName: 'Someone' },
          ],
        },
      }),
      PERSONALITY,
      undefined
    );

    // The row's stored mode says the summon was anonymous: the row earns no
    // persona card, so the mention resolves to the Discord name.
    expect(core.messageContent).toBe('hi @Someone');
  });

  it('routes out-of-map mention ids through the dataSource DB fallback', async () => {
    const deps = makeDeps();
    const assembler = new ContextAssembler(deps);

    const core = await assembler.assembleCore(
      makeJobContext({
        rawAssemblyInputs: {
          // Mention id not present in rawMentionedUsers — DB fallback path.
          rawMessageContent: 'hi <@678901234567890123>',
          rawMentionedUsers: [],
        },
      }),
      PERSONALITY,
      undefined
    );

    expect(deps.dataSource.findUserByDiscordId).toHaveBeenCalledWith('678901234567890123');
    // Unknown user: the tag stays raw.
    expect(core.messageContent).toBe('hi <@678901234567890123>');
  });

  it('skips ALL content rewriting in weigh-in mode (no mention upserts)', async () => {
    const deps = makeDeps();
    const assembler = new ContextAssembler(deps);
    const content = 'hi <@567890123456789012>';

    const core = await assembler.assembleCore(
      makeJobContext({
        isWeighIn: true,
        rawAssemblyInputs: {
          rawMessageContent: content,
          rawMentionedUsers: [
            { discordId: '567890123456789012', username: 'someone', displayName: 'Someone' },
          ],
        },
      }),
      PERSONALITY,
      undefined
    );

    expect(core.messageContent).toBe(content);
    // The anonymous-poke path must not create users for mentioned people —
    // only the author upsert from step 1 runs.
    expect(deps.userService.getOrCreateUser).toHaveBeenCalledTimes(1);
  });

  it('leaves crossChannelHistory undefined when the feature is disabled', async () => {
    const deps = makeDeps();
    const assembler = new ContextAssembler(deps);
    const core = await assembler.assembleCore(makeJobContext(), PERSONALITY, {
      maxMessages: 30,
      crossChannelHistoryEnabled: false,
    } as ResolvedConfigOverrides);
    expect(core.crossChannelHistory).toBeUndefined();
    expect(deps.dataSource.getCrossChannelHistory).not.toHaveBeenCalled();
  });

  it('skips cross-channel for a default weigh-in (incognito → null persona) even when enabled', async () => {
    // A bare weigh-in defaults to incognito, which nulls the persona; cross-channel
    // is persona-scoped, so it's skipped — because of the null persona, NOT the
    // weigh-in framing (a personal weigh-in still gets it — see below).
    const deps = makeDeps();
    const assembler = new ContextAssembler(deps);
    const core = await assembler.assembleCore(makeJobContext({ isWeighIn: true }), PERSONALITY, {
      maxMessages: 30,
      crossChannelHistoryEnabled: true,
    } as ResolvedConfigOverrides);
    expect(core.crossChannelHistory).toBeUndefined();
    expect(deps.dataSource.getCrossChannelHistory).not.toHaveBeenCalled();
  });

  it('skips cross-channel for an incognito chat (persona nulled) even when enabled', async () => {
    // Regression: /random with a message + incognito:true has
    // isWeighIn=false (a real chat turn) but incognito nulls the persona.
    // Cross-channel is persona-scoped, so it must be skipped rather than throwing
    // "[ContextAssembler] cross-channel enabled with a null persona".
    const deps = makeDeps();
    const assembler = new ContextAssembler(deps);
    const core = await assembler.assembleCore(makeJobContext({ incognito: true }), PERSONALITY, {
      maxMessages: 30,
      crossChannelHistoryEnabled: true,
    } as ResolvedConfigOverrides);
    expect(core.activePersonaId).toBeNull();
    expect(core.crossChannelHistory).toBeUndefined();
    expect(deps.dataSource.getCrossChannelHistory).not.toHaveBeenCalled();
  });

  it('gives an anonymous summon the default clock and reads no zone', async () => {
    const deps = makeDeps({
      dataSource: { getUserTimezone: vi.fn().mockResolvedValue('America/New_York') },
    });
    const core = await new ContextAssembler(deps).assembleCore(
      makeJobContext({ incognito: true }),
      PERSONALITY,
      undefined
    );
    expect(core.userTimezone).toBe('UTC');
    expect(deps.dataSource.getUserTimezone).not.toHaveBeenCalled();
  });

  it('reads the personal summoner zone for a non-anonymous turn (control)', async () => {
    const deps = makeDeps({
      dataSource: { getUserTimezone: vi.fn().mockResolvedValue('America/New_York') },
    });
    const core = await new ContextAssembler(deps).assembleCore(
      makeJobContext({ incognito: false }),
      PERSONALITY,
      undefined
    );
    expect(core.userTimezone).toBe('America/New_York');
    expect(deps.dataSource.getUserTimezone).toHaveBeenCalled();
  });

  it('enables cross-channel for a PERSONAL weigh-in (incognito=false keeps the persona)', async () => {
    // Cross-channel and the persona are a unit: a personal weigh-in
    // (isWeighIn=true, incognito=false) keeps its persona, so cross-channel runs.
    // The weigh-in framing does NOT disable it.
    const deps = makeDeps();
    const assembler = new ContextAssembler(deps);
    const core = await assembler.assembleCore(
      makeJobContext({ isWeighIn: true, incognito: false }),
      PERSONALITY,
      { maxMessages: 30, crossChannelHistoryEnabled: true } as ResolvedConfigOverrides
    );
    expect(core.activePersonaId).not.toBeNull();
    expect(deps.dataSource.getCrossChannelHistory).toHaveBeenCalled();
  });

  it('decorates cross-channel groups from the env map, falling back for cache misses', async () => {
    const knownEnv = {
      type: 'guild' as const,
      guild: { id: 'g1', name: 'Guild' },
      channel: { id: 'other-1', name: 'general', type: 'text' },
    };
    const row = {
      id: 'cc-1',
      role: MessageRole.User,
      content: 'cross msg',
      createdAt: new Date('2026-06-01T00:00:00Z'),
      personaId: 'p1',
      channelId: 'other-1',
      guildId: 'g1',
      discordMessageId: ['d-cc'],
    };
    const deps = makeDeps({
      dataSource: {
        getCrossChannelHistory: vi.fn().mockResolvedValue([
          { channelId: 'other-1', guildId: 'g1', messages: [row] },
          { channelId: 'uncached-2', guildId: 'g1', messages: [] },
        ]),
      },
    });
    const assembler = new ContextAssembler(deps);

    const core = await assembler.assembleCore(
      makeJobContext({
        rawAssemblyInputs: {
          rawMessageContent: 'hello',
          knownChannelEnvironments: { 'other-1': knownEnv },
        },
      }),
      PERSONALITY,
      { maxMessages: 30, maxAge: 7200, crossChannelHistoryEnabled: true } as ResolvedConfigOverrides
    );

    expect(deps.dataSource.getCrossChannelHistory).toHaveBeenCalledWith({
      personaId: 'persona-1',
      personalityId: 'pers-1',
      excludeChannelId: 'chan-1',
      limit: 30,
      maxAgeSeconds: 7200,
      contextEpoch: undefined,
    });
    expect(core.crossChannelHistory).toHaveLength(2);
    // Cached channel: decorated with the envelope's environment.
    expect(core.crossChannelHistory?.[0].channelEnvironment).toEqual(knownEnv);
    // Wire serialization via the SHARED mapper (Date → ISO string).
    expect(core.crossChannelHistory?.[0].messages[0].createdAt).toBe('2026-06-01T00:00:00.000Z');
    // Cache miss: shared fallback environment.
    expect(core.crossChannelHistory?.[1].channelEnvironment).toEqual({
      type: 'guild',
      guild: { id: 'g1', name: 'unknown-server' },
      channel: { id: 'uncached-2', name: 'unknown-channel', type: 'text' },
    });
  });

  it('uses crossChannelMaxMessages as the cross-channel limit when set, overriding the channel cap', async () => {
    const deps = makeDeps();
    const assembler = new ContextAssembler(deps);

    await assembler.assembleCore(makeJobContext(), PERSONALITY, {
      maxMessages: 30,
      crossChannelHistoryEnabled: true,
      crossChannelMaxMessages: 20,
    } as ResolvedConfigOverrides);

    expect(deps.dataSource.getCrossChannelHistory).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 20 })
    );
  });

  it('falls through to the channel cap when crossChannelMaxMessages is null (follow maxMessages)', async () => {
    const deps = makeDeps();
    const assembler = new ContextAssembler(deps);

    await assembler.assembleCore(makeJobContext(), PERSONALITY, {
      maxMessages: 30,
      crossChannelHistoryEnabled: true,
      crossChannelMaxMessages: null,
    } as ResolvedConfigOverrides);

    expect(deps.dataSource.getCrossChannelHistory).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 30 })
    );
  });

  it('defaults cross-channel renderMode to summarized when absent (substitutes summary, falls back to verbatim when none)', async () => {
    const row = {
      id: 'cc-def-1',
      role: MessageRole.User,
      content: 'user turn',
      createdAt: new Date('2026-06-01T00:00:00Z'),
      personaId: 'p1',
      channelId: 'other-1',
      guildId: 'g1',
      discordMessageId: ['d-cc-1'],
    };
    const assistantRow = {
      id: 'cc-def-2',
      role: MessageRole.Assistant,
      content: 'assistant turn',
      personalityId: PERSONALITY.id,
      createdAt: new Date('2026-06-01T00:01:00Z'),
      channelId: 'other-1',
      guildId: 'g1',
      discordMessageId: ['d-cc-2'],
    };

    const getSummaries = vi.fn().mockResolvedValue(new Map([['d-cc-1', 'stored summary']]));
    const depsWithSummary = makeDeps({
      dataSource: {
        getCrossChannelHistory: vi
          .fn()
          .mockResolvedValue([
            { channelId: 'other-1', guildId: 'g1', messages: [row, assistantRow] },
          ]),
        getUsableAssistantSummariesByTriggerIds: getSummaries,
      },
    });
    const coreWithSummary = await new ContextAssembler(depsWithSummary).assembleCore(
      makeJobContext(),
      PERSONALITY,
      {
        maxMessages: 30,
        crossChannelHistoryEnabled: true,
      } as ResolvedConfigOverrides
    );

    expect(getSummaries).toHaveBeenCalledWith(PERSONALITY.id, ['d-cc-1']);
    expect(coreWithSummary.crossChannelHistory?.[0].messages[1]).toMatchObject({
      content: 'stored summary',
      renderedAs: 'summary',
    });

    const getEmptySummaries = vi.fn().mockResolvedValue(new Map());
    const depsWithoutSummary = makeDeps({
      dataSource: {
        getCrossChannelHistory: vi
          .fn()
          .mockResolvedValue([
            { channelId: 'other-1', guildId: 'g1', messages: [row, assistantRow] },
          ]),
        getUsableAssistantSummariesByTriggerIds: getEmptySummaries,
      },
    });
    const coreWithoutSummary = await new ContextAssembler(depsWithoutSummary).assembleCore(
      makeJobContext(),
      PERSONALITY,
      {
        maxMessages: 30,
        crossChannelHistoryEnabled: true,
      } as ResolvedConfigOverrides
    );

    expect(getEmptySummaries).toHaveBeenCalledWith(PERSONALITY.id, ['d-cc-1']);
    expect(coreWithoutSummary.crossChannelHistory?.[0].messages).toHaveLength(2);
    expect(coreWithoutSummary.crossChannelHistory?.[0].messages[1]).toMatchObject({
      content: 'assistant turn',
    });
    expect(coreWithoutSummary.crossChannelHistory?.[0].messages[1]?.renderedAs).toBeUndefined();
  });

  it('renders both sides verbatim without summary lookup when sameChannelRenderMode is explicitly "both"', async () => {
    const row = {
      id: 'cc-both-1',
      role: MessageRole.User,
      content: 'user turn',
      createdAt: new Date('2026-06-01T00:00:00Z'),
      personaId: 'p1',
      channelId: 'other-1',
      guildId: 'g1',
      discordMessageId: ['d-cc-1'],
    };
    const assistantRow = {
      id: 'cc-both-2',
      role: MessageRole.Assistant,
      content: 'assistant turn',
      personalityId: PERSONALITY.id,
      createdAt: new Date('2026-06-01T00:01:00Z'),
      channelId: 'other-1',
      guildId: 'g1',
      discordMessageId: ['d-cc-2'],
    };
    const getSummaries = vi.fn().mockResolvedValue(new Map([['d-cc-1', 'should not be used']]));
    const deps = makeDeps({
      dataSource: {
        getCrossChannelHistory: vi
          .fn()
          .mockResolvedValue([
            { channelId: 'other-1', guildId: 'g1', messages: [row, assistantRow] },
          ]),
        getUsableAssistantSummariesByTriggerIds: getSummaries,
      },
    });
    const assembler = new ContextAssembler(deps);

    const core = await assembler.assembleCore(makeJobContext(), PERSONALITY, {
      maxMessages: 30,
      crossChannelHistoryEnabled: true,
      sameChannelRenderMode: 'both',
    } as ResolvedConfigOverrides);

    expect(getSummaries).not.toHaveBeenCalled();
    expect(core.crossChannelHistory?.[0].messages).toHaveLength(2);
    expect(core.crossChannelHistory?.[0].messages[1]).toMatchObject({
      content: 'assistant turn',
    });
    expect(core.crossChannelHistory?.[0].messages[1]?.renderedAs).toBeUndefined();
  });

  it("renders only the user's turns when sameChannelRenderMode is 'user-only'", async () => {
    const row = {
      id: 'cc-uo-1',
      role: MessageRole.User,
      content: 'user turn',
      createdAt: new Date('2026-06-01T00:00:00Z'),
      personaId: 'p1',
      channelId: 'other-1',
      guildId: 'g1',
      discordMessageId: ['d-cc-3'],
    };
    const assistantRow = {
      id: 'cc-uo-2',
      role: MessageRole.Assistant,
      content: 'assistant turn',
      createdAt: new Date('2026-06-01T00:01:00Z'),
      channelId: 'other-1',
      guildId: 'g1',
      discordMessageId: ['d-cc-4'],
    };
    const deps = makeDeps({
      dataSource: {
        getCrossChannelHistory: vi
          .fn()
          .mockResolvedValue([
            { channelId: 'other-1', guildId: 'g1', messages: [row, assistantRow] },
          ]),
      },
    });
    const assembler = new ContextAssembler(deps);

    const core = await assembler.assembleCore(makeJobContext(), PERSONALITY, {
      maxMessages: 30,
      crossChannelHistoryEnabled: true,
      sameChannelRenderMode: 'user-only',
    } as ResolvedConfigOverrides);

    expect(core.crossChannelHistory?.[0].messages).toHaveLength(1);
    expect(core.crossChannelHistory?.[0].messages[0].role).toBe(MessageRole.User);
  });

  it("summarizes a cross-channel reply under 'summarized' via the responder's lookup", async () => {
    const row = {
      id: 'cc-sum-1',
      role: MessageRole.User,
      content: 'user turn',
      createdAt: new Date('2026-06-01T00:00:00Z'),
      personaId: 'p1',
      channelId: 'other-1',
      guildId: 'g1',
      discordMessageId: ['d-cc-5'],
    };
    const assistantRow = {
      id: 'cc-sum-2',
      role: MessageRole.Assistant,
      content: 'assistant turn',
      personalityId: PERSONALITY.id,
      createdAt: new Date('2026-06-01T00:01:00Z'),
      channelId: 'other-1',
      guildId: 'g1',
      discordMessageId: ['d-cc-6'],
    };
    const getSummaries = vi.fn().mockResolvedValue(new Map([['d-cc-5', 'stored summary']]));
    const deps = makeDeps({
      dataSource: {
        getCrossChannelHistory: vi
          .fn()
          .mockResolvedValue([
            { channelId: 'other-1', guildId: 'g1', messages: [row, assistantRow] },
          ]),
        getUsableAssistantSummariesByTriggerIds: getSummaries,
      },
    });
    const assembler = new ContextAssembler(deps);

    const core = await assembler.assembleCore(makeJobContext(), PERSONALITY, {
      maxMessages: 30,
      crossChannelHistoryEnabled: true,
      sameChannelRenderMode: 'summarized',
    } as ResolvedConfigOverrides);

    expect(getSummaries).toHaveBeenCalledWith(PERSONALITY.id, ['d-cc-5']);
    expect(core.crossChannelHistory?.[0].messages[1]).toMatchObject({
      content: 'stored summary',
      renderedAs: 'summary',
    });
  });

  it('scopes stored references in guild cross-channel groups while keeping all refs in DM groups', async () => {
    const guildSameRef = {
      discordMessageId: 'ref-same',
      sourceChannelId: 'other-guild-chan',
      authorUsername: 'alice',
      authorDisplayName: 'Alice',
      content: 'same channel',
      timestamp: '2026-06-01T00:00:00.000Z',
      locationContext: '',
    };
    const guildOtherRef = {
      discordMessageId: 'ref-other',
      sourceChannelId: 'third-chan',
      authorUsername: 'bob',
      authorDisplayName: 'Bob',
      content: 'different channel',
      timestamp: '2026-06-01T00:00:00.000Z',
      locationContext: '',
    };
    const untaggedRef = {
      discordMessageId: 'ref-legacy',
      authorUsername: 'carol',
      authorDisplayName: 'Carol',
      content: 'legacy row',
      timestamp: '2026-06-01T00:00:00.000Z',
      locationContext: '',
    };

    const guildRow = {
      id: 'cc-guild-1',
      role: MessageRole.User,
      content: 'guild turn',
      createdAt: new Date('2026-06-01T00:00:00Z'),
      personaId: 'p1',
      channelId: 'other-guild-chan',
      guildId: 'g1',
      discordMessageId: ['d-g1'],
      messageMetadata: {
        referencedMessages: [guildSameRef, guildOtherRef, untaggedRef],
        embedsXml: ['<embed/>'],
      },
    };
    const dmRow = {
      id: 'cc-dm-1',
      role: MessageRole.User,
      content: 'dm turn',
      createdAt: new Date('2026-06-01T00:01:00Z'),
      personaId: 'p1',
      channelId: 'dm-chan-1',
      guildId: null,
      discordMessageId: ['d-dm1'],
      messageMetadata: {
        referencedMessages: [guildOtherRef, untaggedRef],
      },
    };

    const deps = makeDeps({
      dataSource: {
        getCrossChannelHistory: vi.fn().mockResolvedValue([
          { channelId: 'other-guild-chan', guildId: 'g1', messages: [guildRow] },
          { channelId: 'dm-chan-1', guildId: null, messages: [dmRow] },
        ]),
      },
    });
    const assembler = new ContextAssembler(deps);

    const core = await assembler.assembleCore(makeJobContext(), PERSONALITY, {
      maxMessages: 30,
      crossChannelHistoryEnabled: true,
    } as ResolvedConfigOverrides);

    expect(core.crossChannelHistory?.[0].messages[0].messageMetadata).toEqual({
      referencedMessages: [guildSameRef],
      embedsXml: ['<embed/>'],
    });
    expect(core.crossChannelHistory?.[1].messages[0].messageMetadata).toEqual({
      referencedMessages: [guildOtherRef, untaggedRef],
    });
  });

  it('returns plain DB history when the envelope carries no extended context', async () => {
    const dbRow = {
      id: 'db-1',
      role: MessageRole.User,
      content: 'hi',
      createdAt: new Date(),
      discordMessageId: ['d1'],
    };
    const deps = makeDeps({
      dataSource: { getChannelHistoryWindow: mockHistoryWindow([dbRow]) },
    });
    const assembler = new ContextAssembler(deps);

    const core = await assembler.assembleCore(makeJobContext(), PERSONALITY, undefined);

    expect(core.history).toEqual([dbRow]);
    expect(deps.dataSource.findUserIdsByDiscordIds).not.toHaveBeenCalled();
  });

  it('does not read the fields applyAssembledContext writes (idempotency invariant)', async () => {
    // applyAssembledContext (ContextStep) overwrites jobContext.referencedMessages /
    // activePersonaId / userTimezone / etc. with assembled output IN PLACE.
    // That's only safe — and assemble+apply only idempotent — if assembleCore
    // never reads those written fields back. Guard it: poison every written
    // field with junk, then assert the assembled output is byte-identical to a
    // clean run. A future read-set expansion breaks here.
    const dbRow = {
      id: 'db-1',
      role: MessageRole.User,
      content: 'hi',
      createdAt: new Date('2026-06-01T00:00:00Z'),
      discordMessageId: ['d1'],
    };
    const deps = makeDeps({
      dataSource: { getChannelHistoryWindow: mockHistoryWindow([dbRow]) },
    });
    const assembler = new ContextAssembler(deps);

    const clean = await assembler.assembleCore(makeJobContext(), PERSONALITY, undefined);
    const poisoned = await assembler.assembleCore(
      makeJobContext({
        referencedMessages: [{ referenceNumber: 99, content: 'JUNK', authorName: 'X' }] as never,
        referencedChannels: [{ channelId: 'junk', channelName: 'junk' }] as never,
        activePersonaId: 'JUNK-PERSONA',
        activePersonaName: 'JUNK',
        userTimezone: 'Junk/Zone',
        userInternalId: 'junk-internal',
        crossChannelHistory: [{ channelEnvironment: {}, messages: [] }] as never,
        participantGuildInfo: { junk: { roles: ['JUNK'] } } as never,
        activePersonaGuildInfo: { roles: ['JUNK'] } as never,
      }),
      PERSONALITY,
      undefined
    );

    expect(poisoned).toEqual(clean);
  });
});

describe('ContextAssembler.assembleCore — schema-coupled re-derivation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // The cases above feed hand-built envelope objects. This one first round-trips a
  // realistic envelope through `rawAssemblyInputsSchema` (the EXACT wire shape
  // bot-client ships) and assembles from the PARSED result — proving the consumer
  // re-derives correctly from a schema-valid envelope, not just from ad-hoc TS
  // objects whose fields the schema might strip or coerce. Consumer half of the
  // producer↔schema↔consumer contract (producer half: RawEnvelopeBuilder.test.ts;
  // real-data half: ContextAssembler.component.test.ts).
  it('assembles core surfaces from a schema-validated envelope', async () => {
    const envelope = rawAssemblyInputsSchema.parse({
      rawMessageContent: 'hello from the wire',
      rawAuthorDisplayName: 'Vladlena',
      rawParticipantGuildInfo: { 'discord:111': { roles: ['Admin'] } },
      rawExtendedContextMessages: [
        {
          role: MessageRole.User,
          content: 'earlier message',
          createdAt: '2026-06-01T00:00:00.000Z',
          personaId: 'discord:111',
          discordUsername: 'alice',
          discordMessageId: ['m-ext-1'],
        },
      ],
      rawExtendedContextUsers: [{ discordId: '111', username: 'alice', displayName: 'Alice' }],
    });

    const deps = makeDeps({
      dataSource: {
        getChannelHistoryWindow: mockHistoryWindow(),
        getUserTimezone: vi.fn().mockResolvedValue('America/New_York'),
        findUserIdsByDiscordIds: vi.fn().mockResolvedValue(new Map([['111', 'u-111']])),
      },
      userService: {
        getOrCreateUser: vi.fn().mockResolvedValue({ userId: 'internal-1' }),
      },
    });
    const assembler = new ContextAssembler(deps);

    const core = await assembler.assembleCore(
      makeJobContext({ rawAssemblyInputs: envelope }),
      PERSONALITY,
      undefined
    );

    // Surfaces re-derived from the schema-valid envelope + faithful doubles.
    expect(core.userTimezone).toBe('America/New_York');
    expect(core.messageContent).toBe('hello from the wire');
    expect(core.activePersonaId).toBe('persona-1');
    // The extended-context message merged into the assembled history.
    expect(core.history.some(m => m.content === 'earlier message')).toBe(true);
    // The guild map survived re-keying (shared resolver remaps discord:* keys).
    expect(core.participantGuildInfo).toBeDefined();
    expect(Object.keys(core.participantGuildInfo ?? {})).toHaveLength(1);
  });

  it('assembles from a MINIMAL schema-valid envelope (content only)', async () => {
    // The leanest legal envelope: only rawMessageContent. The schema accepts it;
    // the consumer must too (history comes from DB alone, no extended context).
    const envelope = rawAssemblyInputsSchema.parse({ rawMessageContent: 'just text' });
    const core = await new ContextAssembler(makeDeps()).assembleCore(
      makeJobContext({ rawAssemblyInputs: envelope }),
      PERSONALITY,
      undefined
    );
    expect(core.messageContent).toBe('just text');
    expect(core.history).toEqual([]);
    expect(core.participantGuildInfo).toBeUndefined();
    expect(core.referencedMessages).toBeUndefined();
  });
});

describe('ContextAssembler — extended-context personality-name remap', () => {
  beforeEach(() => vi.clearAllMocks());

  function extCtx(messages: unknown[]): JobContext {
    return makeJobContext({
      rawAssemblyInputs: {
        rawMessageContent: 'hello',
        rawExtendedContextMessages: messages,
      },
    } as Partial<JobContext>);
  }

  it('remaps assistant attribution to the personality name via personalityId', async () => {
    const deps = makeDeps({
      dataSource: {
        getPersonalityNamesByIds: vi
          .fn()
          .mockResolvedValue(new Map([['pers-fallen', 'Fallen Emily']])),
      },
    });
    const ctx = extCtx([
      {
        role: MessageRole.Assistant,
        content: 'hi from the other one',
        personalityName: 'Emily', // webhook display name (shared, ambiguous)
        personalityId: 'pers-fallen',
        discordMessageId: ['d-1'],
      },
    ]);

    const core = await new ContextAssembler(deps).assembleCore(ctx, PERSONALITY, undefined);

    const msg = core.history.find(m => (m.discordMessageId ?? []).includes('d-1'));
    expect(msg?.personalityName).toBe('Fallen Emily');
    expect(deps.dataSource.getPersonalityNamesByIds).toHaveBeenCalledWith(['pers-fallen']);
  });

  it('keeps display-name attribution when the id is unresolved (registry miss)', async () => {
    const deps = makeDeps({
      dataSource: { getPersonalityNamesByIds: vi.fn().mockResolvedValue(new Map()) },
    });
    const ctx = extCtx([
      {
        role: MessageRole.Assistant,
        content: 'hi',
        personalityName: 'Emily',
        // no personalityId → registry miss; nothing to resolve
        discordMessageId: ['d-2'],
      },
    ]);

    const core = await new ContextAssembler(deps).assembleCore(ctx, PERSONALITY, undefined);

    const msg = core.history.find(m => (m.discordMessageId ?? []).includes('d-2'));
    expect(msg?.personalityName).toBe('Emily');
    expect(deps.dataSource.getPersonalityNamesByIds).not.toHaveBeenCalled();
  });

  it('remaps resolvable ids, leaves unresolvable ones and user messages untouched', async () => {
    // Mixed batch in one call: a resolvable assistant id, an unresolvable one
    // (deleted/evicted personality), and a user message. Exercises the loop's
    // skip-non-assistant path and the no-match keep-display-name path together.
    const deps = makeDeps({
      dataSource: {
        getPersonalityNamesByIds: vi
          .fn()
          .mockResolvedValue(new Map([['pers-known', 'Fallen Emily']])),
      },
    });
    const ctx = extCtx([
      {
        role: MessageRole.Assistant,
        content: 'resolvable',
        personalityName: 'Emily',
        personalityId: 'pers-known',
        discordMessageId: ['d-known'],
      },
      {
        role: MessageRole.Assistant,
        content: 'unresolvable',
        personalityName: 'Emily',
        personalityId: 'pers-gone', // not in the returned map
        discordMessageId: ['d-gone'],
      },
      {
        role: MessageRole.User,
        content: 'a human message',
        personaName: 'Lila',
        discordMessageId: ['d-user'],
      },
    ]);

    const core = await new ContextAssembler(deps).assembleCore(ctx, PERSONALITY, undefined);

    const known = core.history.find(m => (m.discordMessageId ?? []).includes('d-known'));
    const gone = core.history.find(m => (m.discordMessageId ?? []).includes('d-gone'));
    const user = core.history.find(m => (m.discordMessageId ?? []).includes('d-user'));
    expect(known?.personalityName).toBe('Fallen Emily'); // resolved → personality name
    expect(gone?.personalityName).toBe('Emily'); // unresolved → keeps display name
    expect(user?.personaName).toBe('Lila'); // user untouched
    // Both assistant ids are queried; the user message contributes none.
    expect(deps.dataSource.getPersonalityNamesByIds).toHaveBeenCalledWith([
      'pers-known',
      'pers-gone',
    ]);
  });

  it('does not remap user messages', async () => {
    const deps = makeDeps({
      dataSource: {
        getPersonalityNamesByIds: vi
          .fn()
          .mockResolvedValue(new Map([['pers-x', 'ShouldNotApply']])),
      },
    });
    const ctx = extCtx([
      {
        role: MessageRole.User,
        content: 'a human message',
        personaName: 'Lila',
        personalityId: 'pers-x', // present but role=user → must be ignored
        discordMessageId: ['d-3'],
      },
    ]);

    const core = await new ContextAssembler(deps).assembleCore(ctx, PERSONALITY, undefined);

    const msg = core.history.find(m => (m.discordMessageId ?? []).includes('d-3'));
    expect(msg?.personaName).toBe('Lila');
    expect(deps.dataSource.getPersonalityNamesByIds).not.toHaveBeenCalled();
  });
});

describe('ContextAssembler — relay-echo identity recovery', () => {
  beforeEach(() => vi.clearAllMocks());

  function extCtx(messages: unknown[]): JobContext {
    return makeJobContext({
      rawAssemblyInputs: {
        rawMessageContent: 'hello',
        rawExtendedContextMessages: messages,
      },
    } as Partial<JobContext>);
  }

  it('recovers the human behind a relay-echo (empty personaId) from the persisted row', async () => {
    const deps = makeDeps({
      dataSource: {
        getUserIdentitiesByDiscordIds: vi.fn().mockResolvedValue(
          new Map([
            [
              'd-relay',
              {
                personaId: 'persona-uuid',
                personaName: 'Lila',
                discordUsername: 'lbds137',
                turnMode: null,
              },
            ],
          ])
        ),
      },
    });
    const ctx = extCtx([
      {
        role: MessageRole.User,
        content: 'poke',
        personaName: 'Lila', // recovered from the **Lila:** prefix bot-side
        personaId: '', // bot-authored → resolver stripped it
        discordUsername: 'Rotzot · bot', // the bot's webhook name
        discordMessageId: ['d-relay'],
      },
    ]);

    const core = await new ContextAssembler(deps).assembleCore(ctx, PERSONALITY, undefined);

    // Integration: the recovery runs through assembleCore AFTER persona
    // resolution (the detailed branch cases are unit-tested in
    // relayEchoRecovery.test.ts).
    const msg = core.history.find(m => (m.discordMessageId ?? []).includes('d-relay'));
    expect(msg?.personaId).toBe('persona-uuid');
    expect(msg?.personaName).toBe('Lila');
    expect(msg?.discordUsername).toBe('lbds137'); // unified with the human's direct messages
    expect(deps.dataSource.getUserIdentitiesByDiscordIds).toHaveBeenCalledWith(['d-relay']);
  });
});

describe('ContextAssembler — extended-context voice transcript re-resolution', () => {
  beforeEach(() => vi.clearAllMocks());

  const voiceRef = {
    url: 'https://cdn/v.ogg',
    originalUrl: 'https://cdn/v.ogg',
    contentType: 'audio/ogg',
    isVoiceMessage: true,
    sourceDiscordMessageId: 'd-voice',
  };

  // An extended-context voice message (id d-voice) shipped with its voice ref;
  // `shipped` sets the transcript the bot already resolved (a cache HIT), absent
  // = the aged-out case the worker re-resolves.
  function voiceJobContext(shipped?: string[]): JobContext {
    return makeJobContext({
      rawAssemblyInputs: {
        rawMessageContent: 'hello',
        rawExtendedContextMessages: [
          {
            role: MessageRole.User,
            content: '[voice message]',
            discordMessageId: ['d-voice'],
            ...(shipped !== undefined ? { messageMetadata: { voiceTranscripts: shipped } } : {}),
          },
        ],
        rawExtendedContextVoiceMessages: [voiceRef],
      },
    });
  }

  function transcriptsOf(core: { history: ConversationMessage[] }): string[] | undefined {
    const msg = core.history.find(m => (m.discordMessageId ?? []).includes('d-voice'));
    return msg?.messageMetadata?.voiceTranscripts;
  }

  it('passes the transcript through from the DB row content without calling STT', async () => {
    const deps = makeDeps({
      dataSource: {
        getMessageByDiscordId: vi.fn().mockResolvedValue({ content: 'db transcript' }),
      },
    });
    const stt = vi.fn().mockResolvedValue('stt transcript');
    const core = await new ContextAssembler(deps).assembleCore(
      voiceJobContext(),
      PERSONALITY,
      undefined,
      {
        reTranscribeVoiceViaStt: stt,
      }
    );
    expect(transcriptsOf(core)).toEqual(['db transcript']);
    expect(stt).not.toHaveBeenCalled();
  });

  it('falls back to STT when the message is not in the DB', async () => {
    const deps = makeDeps({
      dataSource: { getMessageByDiscordId: vi.fn().mockResolvedValue(null) },
    });
    const stt = vi.fn().mockResolvedValue('stt transcript');
    const core = await new ContextAssembler(deps).assembleCore(
      voiceJobContext(),
      PERSONALITY,
      undefined,
      {
        reTranscribeVoiceViaStt: stt,
      }
    );
    expect(transcriptsOf(core)).toEqual(['stt transcript']);
    expect(stt).toHaveBeenCalledOnce();
  });

  it('leaves a message that already shipped a transcript untouched (no DB/STT lookup)', async () => {
    const getMessageByDiscordId = vi.fn().mockResolvedValue({ content: 'db transcript' });
    const deps = makeDeps({ dataSource: { getMessageByDiscordId } });
    const stt = vi.fn();
    const core = await new ContextAssembler(deps).assembleCore(
      voiceJobContext(['already here']),
      PERSONALITY,
      undefined,
      { reTranscribeVoiceViaStt: stt }
    );
    expect(transcriptsOf(core)).toEqual(['already here']);
    expect(getMessageByDiscordId).not.toHaveBeenCalled();
    expect(stt).not.toHaveBeenCalled();
  });

  it("skips the bot's own (assistant) voice output — no DB/STT lookup, no transcript", async () => {
    // The bot's voice output is TTS of its message text, so re-resolving a
    // transcript would be a wasted STT call and the chat-log renderer drops
    // assistant transcripts anyway. The skip must fire even though the message
    // is present in history (i.e. it's the assistant-role guard, not the
    // missing-target guard, that short-circuits).
    const getMessageByDiscordId = vi.fn().mockResolvedValue({ content: 'db transcript' });
    const deps = makeDeps({ dataSource: { getMessageByDiscordId } });
    const stt = vi.fn().mockResolvedValue('stt transcript');
    const ctx = makeJobContext({
      rawAssemblyInputs: {
        rawMessageContent: 'hello',
        rawExtendedContextMessages: [
          {
            role: MessageRole.Assistant,
            content: 'bot spoken reply',
            discordMessageId: ['d-voice'],
          },
        ],
        rawExtendedContextVoiceMessages: [voiceRef],
      },
    });

    const core = await new ContextAssembler(deps).assembleCore(ctx, PERSONALITY, undefined, {
      reTranscribeVoiceViaStt: stt,
    });

    const botMsg = core.history.find(m => (m.discordMessageId ?? []).includes('d-voice'));
    expect(botMsg?.role).toBe(MessageRole.Assistant);
    expect(botMsg?.messageMetadata?.voiceTranscripts).toBeUndefined();
    expect(getMessageByDiscordId).not.toHaveBeenCalled();
    expect(stt).not.toHaveBeenCalled();
  });

  it('degrades gracefully (no transcript) when both DB and STT miss', async () => {
    const deps = makeDeps({
      dataSource: { getMessageByDiscordId: vi.fn().mockResolvedValue(null) },
    });
    const stt = vi.fn().mockResolvedValue(null);
    const core = await new ContextAssembler(deps).assembleCore(
      voiceJobContext(),
      PERSONALITY,
      undefined,
      {
        reTranscribeVoiceViaStt: stt,
      }
    );
    expect(transcriptsOf(core)).toBeUndefined();
  });

  it('isolates a single ref failure — a throwing DB lookup degrades that ref, not the batch', async () => {
    // One ref's DB lookup throws (e.g. a connection error); the other resolves.
    // The throwing ref must degrade to no-transcript while the sibling still
    // gets its transcript — a single failure must NOT reject the Promise.all and
    // abort context assembly for the whole job.
    const okRef = { ...voiceRef, sourceDiscordMessageId: 'd-ok' };
    const throwRef = { ...voiceRef, sourceDiscordMessageId: 'd-throw' };
    const deps = makeDeps({
      dataSource: {
        getMessageByDiscordId: vi.fn(async (id: string) => {
          if (id === 'd-throw') {
            throw new Error('DB connection error');
          }
          return { content: 'db transcript ok' };
        }),
      },
    });
    const ctx = makeJobContext({
      rawAssemblyInputs: {
        rawMessageContent: 'hello',
        rawExtendedContextMessages: [
          { role: MessageRole.User, content: '[voice message]', discordMessageId: ['d-ok'] },
          { role: MessageRole.User, content: '[voice message]', discordMessageId: ['d-throw'] },
        ],
        rawExtendedContextVoiceMessages: [okRef, throwRef],
      },
    });

    const core = await new ContextAssembler(deps).assembleCore(ctx, PERSONALITY, undefined, {
      reTranscribeVoiceViaStt: vi.fn().mockResolvedValue(null),
    });

    // assembleCore resolved (no throw); sibling resolved, failed ref left transcript-less.
    const okMsg = core.history.find(m => (m.discordMessageId ?? []).includes('d-ok'));
    const throwMsg = core.history.find(m => (m.discordMessageId ?? []).includes('d-throw'));
    expect(okMsg?.messageMetadata?.voiceTranscripts).toEqual(['db transcript ok']);
    expect(throwMsg?.messageMetadata?.voiceTranscripts).toBeUndefined();
  });

  it('caps re-resolution to the newest refs when the count exceeds the cap', async () => {
    const N = 12; // > EXTENDED_CONTEXT_VOICE_REDERIVE_CAP (10)
    const ids = Array.from({ length: N }, (_, i) => `d-voice-${i}`); // collector order: oldest-first
    const deps = makeDeps({
      dataSource: {
        getMessageByDiscordId: vi.fn(async (id: string) => ({ content: `db-${id}` })),
      },
    });
    const core = await new ContextAssembler(deps).assembleCore(
      makeJobContext({
        rawAssemblyInputs: {
          rawMessageContent: 'hello',
          rawExtendedContextMessages: ids.map(id => ({
            role: MessageRole.User,
            content: '[voice message]',
            discordMessageId: [id],
          })),
          rawExtendedContextVoiceMessages: ids.map(id => ({
            ...voiceRef,
            sourceDiscordMessageId: id,
          })),
        },
      }),
      PERSONALITY,
      undefined,
      { reTranscribeVoiceViaStt: vi.fn() }
    );
    const transcriptFor = (id: string): string[] | undefined =>
      core.history.find(m => (m.discordMessageId ?? []).includes(id))?.messageMetadata
        ?.voiceTranscripts;
    // The two OLDEST refs are dropped by the cap...
    expect(transcriptFor('d-voice-0')).toBeUndefined();
    expect(transcriptFor('d-voice-1')).toBeUndefined();
    // ...the newest 10 are re-resolved.
    expect(transcriptFor('d-voice-2')).toEqual(['db-d-voice-2']);
    expect(transcriptFor('d-voice-11')).toEqual(['db-d-voice-11']);
  });

  it('skips a voice ref with no sourceDiscordMessageId (no DB/STT lookup)', async () => {
    const getMessageByDiscordId = vi.fn();
    const deps = makeDeps({ dataSource: { getMessageByDiscordId } });
    const stt = vi.fn();
    await new ContextAssembler(deps).assembleCore(
      makeJobContext({
        rawAssemblyInputs: {
          rawMessageContent: 'hello',
          rawExtendedContextMessages: [
            { role: MessageRole.User, content: 'x', discordMessageId: ['d1'] },
          ],
          rawExtendedContextVoiceMessages: [
            { url: 'https://cdn/v.ogg', contentType: 'audio/ogg', isVoiceMessage: true }, // no sourceDiscordMessageId
          ],
        },
      }),
      PERSONALITY,
      undefined,
      { reTranscribeVoiceViaStt: stt }
    );
    expect(getMessageByDiscordId).not.toHaveBeenCalled();
    expect(stt).not.toHaveBeenCalled();
  });
});

describe('ContextAssembler guild-info write-through', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const SERVER = '123456789012345678';

  function extendedContextEnvelope(): Partial<JobContext> {
    return {
      serverId: SERVER,
      rawAssemblyInputs: {
        rawMessageContent: 'hello',
        rawExtendedContextMessages: [
          {
            id: 'd-ext',
            role: MessageRole.User,
            content: 'extended message',
            createdAt: '2026-06-02T00:00:00.000Z',
            personaId: 'discord:555',
            discordMessageId: ['d-ext'],
          },
        ],
        rawExtendedContextUsers: [
          { discordId: '555', username: 'extuser', displayName: 'Ext User' },
        ],
        rawParticipantGuildInfo: {
          'discord:555': { roles: ['Admin'], displayColor: '#FF00FF' },
        },
        rawActiveGuildMemberInfo: { roles: ['Mod'], joinedAt: '2024-01-01T00:00:00.000Z' },
      },
    } as Partial<JobContext>;
  }

  function depsWithRecorder(): {
    deps: ContextAssemblerDeps;
    record: ReturnType<typeof vi.fn>;
  } {
    const record = vi.fn().mockResolvedValue(undefined);
    const deps = makeDeps({
      guildInfoRecorder: { record },
      dataSource: {
        findUserIdsByDiscordIds: vi.fn().mockResolvedValue(new Map([['555', 'internal-555']])),
      },
      userService: {
        getOrCreateUser: vi.fn().mockResolvedValue({ userId: 'internal-1' }),
      },
      personaResolver: {
        resolve: vi
          .fn()
          .mockResolvedValue({ config: { personaId: 'persona-555', preferredName: 'Ext' } }),
      },
    });
    return { deps, record };
  }

  it('does not record extended-context participants who are only in the window', async () => {
    const { deps, record } = depsWithRecorder();

    await new ContextAssembler(deps).assembleCore(
      makeJobContext(extendedContextEnvelope()),
      PERSONALITY,
      undefined
    );

    // Being in the window is not enough to get a guild-info write: user 555
    // (who has an account) appears only in the window, so nothing is recorded
    // for them. The active speaker is recorded in the same call, which shows
    // the recorder ran and the absence is specific to the window participant.
    const recorded = record.mock.calls.flatMap(call => call[1] as { userId: string }[]);
    expect(recorded.map(o => o.userId)).toContain('internal-1');
    expect(recorded.map(o => o.userId)).not.toContain('internal-555');
  });

  it('records the triggering message author too — the one always-available source', async () => {
    const { deps, record } = depsWithRecorder();

    await new ContextAssembler(deps).assembleCore(
      makeJobContext(extendedContextEnvelope()),
      PERSONALITY,
      undefined
    );

    expect(record).toHaveBeenCalledWith(SERVER, [
      { userId: 'internal-1', info: { roles: ['Mod'], joinedAt: '2024-01-01T00:00:00.000Z' } },
    ]);
  });

  it('survives a rejecting recorder — the write is dispatched, not depended on', async () => {
    // The dispatched form swallows failures by design, so this pins the thing
    // the `.catch()` exists for: a recorder that rejects must not surface as a
    // job failure, and must not take the assembled context with it. Without
    // the catch this is an unhandled rejection rather than a passing test.
    const { deps } = depsWithRecorder();
    (deps.guildInfoRecorder as { record: ReturnType<typeof vi.fn> }).record = vi
      .fn()
      .mockRejectedValue(new Error('connection refused'));

    const core = await new ContextAssembler(deps).assembleCore(
      makeJobContext(extendedContextEnvelope()),
      PERSONALITY,
      undefined
    );

    expect(core.participantGuildInfo).toBeDefined();
    await Promise.resolve();
  });

  it('writes nothing at all in a DM, where there is no guild', async () => {
    const { deps, record } = depsWithRecorder();
    const envelope = extendedContextEnvelope();

    await new ContextAssembler(deps).assembleCore(
      makeJobContext({ ...envelope, serverId: undefined }),
      PERSONALITY,
      undefined
    );

    expect(record).not.toHaveBeenCalled();
  });
});

/**
 * The seam between the two halves of channel history: the personality-scoped
 * DB read and the UNSCOPED live-channel read (extended context, fetched
 * bot-side from Discord). Each half is unit-tested elsewhere with the other
 * absent, which is precisely why a sibling personality's replies could survive
 * isolation — the shared merger dedups by Discord message id and applies no
 * personality predicate. These cases run both halves together, with only the
 * data source mocked.
 */
describe('ContextAssembler — history isolation vs extended context (seam)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const GUILD = '123456789012345678';

  /** A row the ACTIVE personality wrote — what a scoped DB read returns. */
  const ownDbRow = {
    id: 'db-own',
    role: MessageRole.Assistant,
    content: 'my own earlier reply',
    createdAt: new Date('2026-06-01T00:00:00Z'),
    personalityId: 'pers-1',
    discordMessageId: ['d-own'],
  };

  /**
   * A SIBLING personality's reply as it arrives from the live channel read.
   * Its Discord id appears in no scoped DB row, so the merger cannot dedup it
   * away — it is appended unless the merge is skipped.
   */
  function siblingExtendedContext(): NonNullable<JobContext['rawAssemblyInputs']> {
    return {
      rawMessageContent: 'hello',
      rawExtendedContextMessages: [
        {
          id: 'd-sibling',
          role: MessageRole.Assistant,
          content: 'a different character speaking',
          createdAt: '2026-06-02T00:00:00.000Z',
          personalityId: 'pers-sibling',
          personalityName: 'Sibling',
          discordMessageId: ['d-sibling'],
        },
      ],
    } as NonNullable<JobContext['rawAssemblyInputs']>;
  }

  function depsWithOwnRow(): ContextAssemblerDeps {
    return makeDeps({
      dataSource: { getChannelHistoryWindow: mockHistoryWindow([ownDbRow]) },
    });
  }

  it('DM + isolation: a sibling personality reaches neither the DB read nor the merge', async () => {
    const deps = depsWithOwnRow();

    const core = await new ContextAssembler(deps).assembleCore(
      makeJobContext({ serverId: undefined, rawAssemblyInputs: siblingExtendedContext() }),
      PERSONALITY,
      { shareHistoryAcrossPersonalities: 'never' } as ResolvedConfigOverrides
    );

    // The DB half is scoped...
    expect(deps.dataSource.getChannelHistoryWindow).toHaveBeenCalledWith(
      expect.objectContaining({ personalityId: 'pers-1' })
    );
    // ...and the live-channel half is dropped, so the sibling is nowhere in
    // the assembled history.
    expect(core.history.map(m => m.id)).toEqual(['db-own']);
  });

  it('guild + isolation: the sibling STILL flows through extended context', async () => {
    const deps = depsWithOwnRow();

    const core = await new ContextAssembler(deps).assembleCore(
      makeJobContext({ serverId: GUILD, rawAssemblyInputs: siblingExtendedContext() }),
      PERSONALITY,
      { shareHistoryAcrossPersonalities: 'never' } as ResolvedConfigOverrides
    );

    // Deliberate asymmetry, not an oversight: in a guild the sibling's reply is
    // already visible in the room to everyone present, so the live-channel read
    // is left alone. Only the DB half is scoped.
    expect(deps.dataSource.getChannelHistoryWindow).toHaveBeenCalledWith(
      expect.objectContaining({ personalityId: 'pers-1' })
    );
    expect(core.history.map(m => m.id)).toEqual(['db-own', 'd-sibling']);
  });

  it("DM + 'always': extended context flows normally and the DB read is unscoped", async () => {
    const deps = depsWithOwnRow();

    const core = await new ContextAssembler(deps).assembleCore(
      makeJobContext({ serverId: undefined, rawAssemblyInputs: siblingExtendedContext() }),
      PERSONALITY,
      { shareHistoryAcrossPersonalities: 'always' } as ResolvedConfigOverrides
    );

    expect(deps.dataSource.getChannelHistoryWindow).toHaveBeenCalledWith(
      expect.objectContaining({ personalityId: undefined })
    );
    expect(core.history.map(m => m.id)).toEqual(['db-own', 'd-sibling']);
  });

  it('the skip path leaves extended-context users unprovisioned', async () => {
    const deps = depsWithOwnRow();

    await new ContextAssembler(deps).assembleCore(
      makeJobContext({
        serverId: undefined,
        rawAssemblyInputs: {
          ...siblingExtendedContext(),
          rawExtendedContextUsers: [
            { discordId: '555', username: 'extuser', displayName: 'Ext User' },
          ],
        },
      }),
      PERSONALITY,
      { shareHistoryAcrossPersonalities: 'never' } as ResolvedConfigOverrides
    );

    // Dropping the messages also drops the account lookup that would attribute them.
    expect(deps.dataSource.findUserIdsByDiscordIds).not.toHaveBeenCalled();
  });

  it('the skip path preserves the ABSENT vs EMPTY participant-guild-map distinction', async () => {
    const absent = await new ContextAssembler(depsWithOwnRow()).assembleCore(
      makeJobContext({ serverId: undefined, rawAssemblyInputs: siblingExtendedContext() }),
      PERSONALITY,
      { shareHistoryAcrossPersonalities: 'never' } as ResolvedConfigOverrides
    );
    const empty = await new ContextAssembler(depsWithOwnRow()).assembleCore(
      makeJobContext({
        serverId: undefined,
        rawAssemblyInputs: { ...siblingExtendedContext(), rawParticipantGuildInfo: {} },
      }),
      PERSONALITY,
      { shareHistoryAcrossPersonalities: 'never' } as ResolvedConfigOverrides
    );

    // The ContextStep adopt-guard reads this distinction, so the skip must not
    // collapse "the fetch never ran" into "the fetch observed nothing".
    expect(absent.participantGuildInfo).toBeUndefined();
    expect(empty.participantGuildInfo).toEqual({});
  });
});

/**
 * A member join arrives as an extended-context user-role row whose author is
 * deliberately left out of the extended-context user list (a join alone creates
 * no account), so its `discord:<id>` placeholder has nothing to resolve to.
 */
describe('ContextAssembler — member join lines in extended context', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const JOIN = {
    id: 'd-join',
    role: MessageRole.User,
    content: '[Jason joined the server]',
    createdAt: '2026-06-02T00:00:00.000Z',
    personaId: 'discord:555',
    personaName: 'Jason',
    discordMessageId: ['d-join'],
  };

  type Raw = NonNullable<JobContext['rawAssemblyInputs']>;

  function assemble(
    deps: ContextAssemblerDeps,
    raw: Partial<Raw>,
    partial: Partial<JobContext> = {}
  ) {
    return new ContextAssembler(deps).assembleCore(
      makeJobContext({
        ...partial,
        rawAssemblyInputs: { rawMessageContent: 'hello', ...raw } as Raw,
      }),
      PERSONALITY,
      undefined
    );
  }

  function render(history: ConversationMessage[]): string {
    return formatConversationHistoryAsXml(
      history.map(m => ({ ...m, createdAt: m.createdAt.toISOString() })),
      PERSONALITY.name
    );
  }

  it('strips the placeholder when a join is the only message, without provisioning anyone', async () => {
    const deps = makeDeps();

    const core = await assemble(deps, { rawExtendedContextMessages: [JOIN] });
    const prompt = render(core.history);

    expect(prompt).toContain('[Jason joined the server]');
    expect(prompt).not.toContain('discord:');
    expect(core.history[0]?.personaId).toBe('');
    expect(deps.dataSource.findUserIdsByDiscordIds).not.toHaveBeenCalled();
  });

  it('resolves a human speaker and strips the join beside them', async () => {
    const deps = makeDeps({
      dataSource: {
        findUserIdsByDiscordIds: vi.fn().mockResolvedValue(new Map([['777', 'internal-777']])),
      },
      userService: {
        getOrCreateUser: vi.fn().mockResolvedValue({ userId: 'internal-1' }),
      },
      personaResolver: {
        resolve: vi
          .fn()
          .mockResolvedValue({ config: { personaId: 'persona-777', preferredName: 'Ana' } }),
      },
    });

    const core = await assemble(deps, {
      rawExtendedContextMessages: [
        JOIN,
        {
          id: 'd-human',
          role: MessageRole.User,
          content: 'welcome!',
          createdAt: '2026-06-02T00:01:00.000Z',
          personaId: 'discord:777',
          discordMessageId: ['d-human'],
        },
      ],
      rawExtendedContextUsers: [{ discordId: '777', username: 'ana', displayName: 'Ana' }],
    });

    expect(core.history.find(m => m.id === 'd-human')?.personaId).toBe('persona-777');
    expect(core.history.find(m => m.id === 'd-join')?.personaId).toBe('');
    expect(render(core.history)).not.toContain('discord:');
  });

  it("strips the placeholder when the only user-role message is another bot's", async () => {
    const deps = makeDeps();

    const core = await assemble(deps, {
      rawExtendedContextMessages: [
        {
          id: 'd-bot',
          role: MessageRole.User,
          content: 'beep',
          createdAt: '2026-06-02T00:00:00.000Z',
          personaId: 'discord:888',
          personaName: 'OtherBot',
          discordMessageId: ['d-bot'],
        },
      ],
    });

    expect(core.history[0]?.personaId).toBe('');
    expect(render(core.history)).not.toContain('discord:');
  });

  it('records no guild info when there is nobody to provision', async () => {
    const record = vi.fn().mockResolvedValue(undefined);
    const deps = makeDeps({ guildInfoRecorder: { record } });

    await assemble(
      deps,
      {
        rawExtendedContextMessages: [JOIN],
        rawParticipantGuildInfo: { 'discord:555': { roles: ['Admin'] } },
      },
      { serverId: '123456789012345678' }
    );

    expect(record).not.toHaveBeenCalled();
  });

  it('creates no account row for the joiner when a reply quotes their join', async () => {
    const deps = makeDeps();

    const core = await assemble(deps, {
      rawReferencedMessages: [
        {
          referenceNumber: 1,
          discordMessageId: 'd-join',
          discordUserId: '555',
          authorUsername: 'jason',
          authorDisplayName: 'Jason',
          content: '[Jason joined the server]',
          embeds: '',
          timestamp: '2026-06-02T00:00:00.000Z',
          locationContext: '',
        },
      ],
    });

    expect(core.referencedMessages?.[0]?.content).toBe('[Jason joined the server]');
    expect(deps.dataSource.findUserIdsByDiscordIds).not.toHaveBeenCalled();
    expect(deps.userService.getOrCreateUser).not.toHaveBeenCalledWith(
      '555',
      expect.anything(),
      expect.anything(),
      expect.anything()
    );
  });
});
