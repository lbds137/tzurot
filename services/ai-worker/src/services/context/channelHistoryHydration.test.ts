import { describe, it, expect, vi } from 'vitest';
import { MessageRole } from '@tzurot/common-types/constants/message';
import { type ResolvedConfigOverrides } from '@tzurot/common-types/schemas/api/configOverrides';
import { type ConversationMessage } from '@tzurot/common-types/types/conversationMessage';
import { type JobContext } from '@tzurot/common-types/types/jobs';
import { type StoredReferencedMessage } from '@tzurot/common-types/types/schemas/message';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { hydrateChannelHistory } from './channelHistoryHydration.js';
import type { ContextDataSource } from './types.js';

const PERSONALITY = { id: 'pers-1', name: 'Lila' } as LoadedPersonality;

function makeJobContext(partial: Partial<JobContext> = {}): JobContext {
  return {
    userId: 'user-1',
    userName: 'user',
    channelId: 'chan-1',
    ...partial,
  } as JobContext;
}

function mockDataSource(): ContextDataSource {
  return {
    getChannelHistoryWindow: vi.fn().mockResolvedValue({
      messages: [],
      meta: { inScopeCount: 0, evicted: 0, take: 0, chunk: 0, headRowId: null, degraded: false },
    }),
  } as unknown as ContextDataSource;
}

describe('hydrateChannelHistory', () => {
  it('derives cap from configOverrides.maxMessages, clamped to MAX_EXTENDED_CONTEXT', async () => {
    const dataSource = mockDataSource();
    const { cap } = await hydrateChannelHistory({
      dataSource,
      jobContext: makeJobContext(),
      personality: PERSONALITY,
      configOverrides: { maxMessages: 30 } as ResolvedConfigOverrides,
      channelId: 'chan-1',
      contextEpoch: undefined,
    });
    expect(cap).toBe(30);
  });

  it('forwards excludeDiscordMessageId from jobContext.triggerMessageId', async () => {
    const dataSource = mockDataSource();
    await hydrateChannelHistory({
      dataSource,
      jobContext: makeJobContext({ triggerMessageId: 'd-trigger' }),
      personality: PERSONALITY,
      configOverrides: undefined,
      channelId: 'chan-1',
      contextEpoch: undefined,
    });
    expect(dataSource.getChannelHistoryWindow).toHaveBeenCalledWith(
      expect.objectContaining({ excludeDiscordMessageId: 'd-trigger' })
    );
  });

  it('passes the reroll row and historyBefore into the window, alongside the trigger exclusion', async () => {
    const dataSource = mockDataSource();
    await hydrateChannelHistory({
      dataSource,
      jobContext: makeJobContext({
        triggerMessageId: 'd-trigger',
        reroll: {
          rowId: 'old-row',
          attemptId: 'attempt-1',
          payerUserId: 'operator-999',
          historyBefore: '2026-01-01T00:00:00.000Z',
        },
      }),
      personality: PERSONALITY,
      configOverrides: undefined,
      channelId: 'chan-1',
      contextEpoch: undefined,
    });
    expect(dataSource.getChannelHistoryWindow).toHaveBeenCalledWith(
      expect.objectContaining({
        excludeDiscordMessageId: 'd-trigger',
        excludeRowIds: ['old-row'],
        createdBefore: new Date('2026-01-01T00:00:00.000Z'),
      })
    );
  });

  it('leaves the reroll exclusions unset for an ordinary job', async () => {
    const dataSource = mockDataSource();
    await hydrateChannelHistory({
      dataSource,
      jobContext: makeJobContext({ triggerMessageId: 'd-trigger' }),
      personality: PERSONALITY,
      configOverrides: undefined,
      channelId: 'chan-1',
      contextEpoch: undefined,
    });
    expect(dataSource.getChannelHistoryWindow).toHaveBeenCalledWith(
      expect.objectContaining({ excludeRowIds: undefined, createdBefore: undefined })
    );
  });

  describe('history-scoping (shareHistoryAcrossPersonalities × DM/guild)', () => {
    // `expectIsolatedDm` is NOT a restatement of `expectPersonalityId`: the DB
    // read is scoped in guilds too, while the flag that drops the live-channel
    // extended-context read is DM-only. The two 'dms-only'/'never' guild rows
    // are where they diverge.
    const cases: Array<{
      mode: ResolvedConfigOverrides['shareHistoryAcrossPersonalities'] | undefined;
      serverId: string | undefined;
      expectPersonalityId: string | undefined;
      expectIsolatedDm: boolean;
    }> = [
      {
        mode: undefined,
        serverId: undefined,
        expectPersonalityId: undefined,
        expectIsolatedDm: false,
      }, // default 'always'
      {
        mode: 'always',
        serverId: undefined,
        expectPersonalityId: undefined,
        expectIsolatedDm: false,
      },
      {
        mode: 'always',
        serverId: 'guild-1',
        expectPersonalityId: undefined,
        expectIsolatedDm: false,
      },
      {
        mode: 'guilds-only',
        serverId: undefined,
        expectPersonalityId: 'pers-1',
        expectIsolatedDm: true,
      }, // DM -> scoped
      {
        mode: 'guilds-only',
        serverId: 'guild-1',
        expectPersonalityId: undefined,
        expectIsolatedDm: false,
      },
      {
        mode: 'dms-only',
        serverId: undefined,
        expectPersonalityId: undefined,
        expectIsolatedDm: false,
      },
      {
        mode: 'dms-only',
        serverId: 'guild-1',
        expectPersonalityId: 'pers-1',
        expectIsolatedDm: false,
      },
      { mode: 'never', serverId: undefined, expectPersonalityId: 'pers-1', expectIsolatedDm: true },
      {
        mode: 'never',
        serverId: 'guild-1',
        expectPersonalityId: 'pers-1',
        expectIsolatedDm: false,
      },
    ];

    it.each(cases)(
      'mode=$mode serverId=$serverId -> personalityId=$expectPersonalityId isolatedDm=$expectIsolatedDm',
      async ({ mode, serverId, expectPersonalityId, expectIsolatedDm }) => {
        const dataSource = mockDataSource();
        const { isolatedDm } = await hydrateChannelHistory({
          dataSource,
          jobContext: makeJobContext({ serverId }),
          personality: PERSONALITY,
          configOverrides:
            mode === undefined
              ? undefined
              : ({ shareHistoryAcrossPersonalities: mode } as ResolvedConfigOverrides),
          channelId: 'chan-1',
          contextEpoch: undefined,
        });
        expect(dataSource.getChannelHistoryWindow).toHaveBeenCalledWith(
          expect.objectContaining({ personalityId: expectPersonalityId })
        );
        expect(isolatedDm).toBe(expectIsolatedDm);
      }
    );
  });

  describe('channel-scoped stored references', () => {
    const sameChannelRef: StoredReferencedMessage = {
      discordMessageId: 'ref-same',
      sourceChannelId: 'chan-1',
      authorUsername: 'alice',
      authorDisplayName: 'Alice',
      content: 'same channel quote',
      timestamp: '2026-06-01T12:00:00.000Z',
      locationContext: '',
    };
    const otherChannelRef: StoredReferencedMessage = {
      discordMessageId: 'ref-other',
      sourceChannelId: 'chan-2',
      authorUsername: 'bob',
      authorDisplayName: 'Bob',
      content: 'other channel quote',
      timestamp: '2026-06-01T12:00:00.000Z',
      locationContext: '',
    };
    const untaggedRef: StoredReferencedMessage = {
      discordMessageId: 'ref-untagged',
      authorUsername: 'carol',
      authorDisplayName: 'Carol',
      content: 'legacy quote',
      timestamp: '2026-06-01T12:00:00.000Z',
      locationContext: '',
    };

    function makeHistoryRow(overrides: Partial<ConversationMessage> = {}): ConversationMessage {
      return {
        id: 'row-1',
        role: MessageRole.User,
        content: 'hello',
        createdAt: new Date('2026-06-01T12:00:00.000Z'),
        personaId: 'persona-1',
        discordMessageId: ['d-1'],
        channelId: 'chan-1',
        guildId: 'guild-1',
        ...overrides,
      };
    }

    it('in guild channels, keeps same-channel refs, drops cross-channel/untagged refs, and preserves other metadata', async () => {
      const mixedRow = makeHistoryRow({
        id: 'row-mixed',
        messageMetadata: {
          referencedMessages: [sameChannelRef, otherChannelRef, untaggedRef],
          embedsXml: ['<embed/>'],
        },
      });
      const droppedAllRow = makeHistoryRow({
        id: 'row-drop-all',
        messageMetadata: {
          referencedMessages: [otherChannelRef, untaggedRef],
          voiceTranscripts: ['spoken line'],
          incognito: true,
        },
      });
      const dataSource = {
        getChannelHistoryWindow: vi.fn().mockResolvedValue({
          messages: [mixedRow, droppedAllRow],
          meta: {
            inScopeCount: 2,
            evicted: 0,
            take: 2,
            chunk: 0,
            headRowId: 'row-mixed',
            degraded: false,
          },
        }),
      } as unknown as ContextDataSource;

      const { dbHistory } = await hydrateChannelHistory({
        dataSource,
        jobContext: makeJobContext({ serverId: 'guild-1' }),
        personality: PERSONALITY,
        configOverrides: undefined,
        channelId: 'chan-1',
        contextEpoch: undefined,
      });

      expect(dbHistory[0].messageMetadata).toEqual({
        referencedMessages: [sameChannelRef],
        embedsXml: ['<embed/>'],
      });
      expect(dbHistory[1].messageMetadata).toEqual({
        voiceTranscripts: ['spoken line'],
        incognito: true,
      });
      expect(dbHistory[1].messageMetadata).not.toHaveProperty('referencedMessages');
    });

    it('in DM channels, retains all stored referencedMessages including cross-channel and untagged refs', async () => {
      const dmRow = makeHistoryRow({
        id: 'row-dm',
        channelId: 'dm-1',
        guildId: null,
        messageMetadata: {
          referencedMessages: [sameChannelRef, otherChannelRef, untaggedRef],
        },
      });
      const dataSource = {
        getChannelHistoryWindow: vi.fn().mockResolvedValue({
          messages: [dmRow],
          meta: {
            inScopeCount: 1,
            evicted: 0,
            take: 1,
            chunk: 0,
            headRowId: 'row-dm',
            degraded: false,
          },
        }),
      } as unknown as ContextDataSource;

      const { dbHistory } = await hydrateChannelHistory({
        dataSource,
        jobContext: makeJobContext({ serverId: undefined, channelId: 'dm-1' }),
        personality: PERSONALITY,
        configOverrides: undefined,
        channelId: 'dm-1',
        contextEpoch: undefined,
      });

      expect(dbHistory[0].messageMetadata?.referencedMessages).toEqual([
        sameChannelRef,
        otherChannelRef,
        untaggedRef,
      ]);
    });
  });

  describe('denylist BLOCK filter', () => {
    function rowFor(id: string, personaId: string): ConversationMessage {
      return {
        id,
        role: MessageRole.User,
        content: `content-${id}`,
        createdAt: new Date('2026-01-01T00:00:00Z'),
        personaId,
        personaName: 'p',
        channelId: 'chan-1',
        guildId: 'guild-1',
        discordMessageId: [`dm-${id}`],
      } as ConversationMessage;
    }

    function dataSourceWith(rows: ConversationMessage[]): ContextDataSource {
      return {
        getChannelHistoryWindow: vi.fn().mockResolvedValue({
          messages: rows,
          meta: {
            inScopeCount: rows.length,
            evicted: 0,
            take: rows.length,
            chunk: 0,
            headRowId: null,
            degraded: false,
          },
        }),
        getPersonaIdsOwnedByDiscordIds: vi.fn().mockResolvedValue(['persona-denied']),
      } as unknown as ContextDataSource;
    }

    it('drops rows of a denied persona and forwards the envelope ids to the persona lookup', async () => {
      const dataSource = dataSourceWith([
        rowFor('keep', 'persona-ok'),
        rowFor('drop', 'persona-denied'),
      ]);

      const { dbHistory, deniedScope } = await hydrateChannelHistory({
        dataSource,
        jobContext: makeJobContext({
          rawAssemblyInputs: { rawBlockDeniedDiscordIds: ['discord-denied'] },
        } as unknown as Partial<JobContext>),
        personality: PERSONALITY,
        configOverrides: undefined,
        channelId: 'chan-1',
        contextEpoch: undefined,
      });

      expect(dataSource.getPersonaIdsOwnedByDiscordIds).toHaveBeenCalledWith(['discord-denied']);
      expect(dbHistory.map(m => m.id)).toEqual(['keep']);
      expect(deniedScope).toBeDefined();
      // Only the dropped row's ids ride the scope; the kept row's do not.
      expect([...(deniedScope?.deniedMessageIds ?? [])]).toEqual(['dm-drop']);
    });

    it('filters nothing and runs no lookup when the envelope carries no denied ids', async () => {
      const dataSource = dataSourceWith([rowFor('a', 'persona-denied')]);

      const { dbHistory, deniedScope } = await hydrateChannelHistory({
        dataSource,
        jobContext: makeJobContext(),
        personality: PERSONALITY,
        configOverrides: undefined,
        channelId: 'chan-1',
        contextEpoch: undefined,
      });

      expect(dataSource.getPersonaIdsOwnedByDiscordIds).not.toHaveBeenCalled();
      expect(dbHistory.map(m => m.id)).toEqual(['a']);
      expect(deniedScope).toBeUndefined();
    });
  });
});
