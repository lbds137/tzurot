/**
 * Worker half of the member-join chain.
 *
 * Reads the envelope fixture that bot-client's
 * `MemberJoinContract.producer.test.ts` produces from the real channel fetcher,
 * then runs the real assembler and history renderer over it.
 */

import { describe, it, expect, vi } from 'vitest';
import { loadContractFixture } from '@tzurot/test-utils';
import { type JobContext } from '@tzurot/common-types/types/jobs';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { rawAssemblyInputsSchema } from '@tzurot/common-types/types/schemas/rawEnvelope';
import { formatConversationHistoryAsXml } from '../../jobs/utils/conversationUtils.js';
import { ContextAssembler, type ContextAssemblerDeps } from './ContextAssembler.js';

const PERSONALITY = { id: 'pers-1', name: 'Lila' } as LoadedPersonality;

const deps = {
  dataSource: {
    getChannelHistoryWindow: vi.fn().mockResolvedValue({
      messages: [],
      meta: {
        inScopeCount: 0,
        evicted: 0,
        take: 0,
        chunk: 0,
        headRowId: null,
        degraded: false,
      },
    }),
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
  },
  userService: {
    getOrCreateUser: vi.fn().mockResolvedValue({ userId: 'internal-1' }),
  },
  personaResolver: {
    resolve: vi.fn().mockResolvedValue({ source: 'user-default', config: {} }),
    resolveForMemory: vi.fn().mockResolvedValue(null),
  },
} as unknown as ContextAssemblerDeps;

describe('a member join, from fetched envelope to prompt', () => {
  it('puts the join line in the prompt', async () => {
    const jobContext: JobContext = {
      kind: 'envelope',
      userId: 'user-1',
      userName: 'Contract User',
      channelId: 'test-channel-987',
      serverId: 'test-guild-654',
      rawAssemblyInputs: rawAssemblyInputsSchema.parse(
        loadContractFixture('raw-assembly-inputs/member-join.json')
      ),
    };

    const core = await new ContextAssembler(deps).assembleCore(jobContext, PERSONALITY, undefined);
    const prompt = formatConversationHistoryAsXml(
      core.history.map(m => ({ ...m, createdAt: m.createdAt.toISOString() })),
      PERSONALITY.name
    );

    expect(prompt).toContain('[Jason joined the server]');
    expect(prompt).not.toContain('discord:');
  });
});
