/**
 * Producer half of the member-join chain.
 *
 * Runs the REAL channel fetcher over a fake Discord channel holding a join,
 * then the real envelope builder, and compares the envelope with a committed
 * fixture. ai-worker's `memberJoinPrompt.test.ts` feeds that same fixture to
 * the real assembler and renderer. `--update` regenerates it.
 */

import { describe, it, expect, vi } from 'vitest';
import { Collection, MessageType, type Message } from 'discord.js';
import { contractFixtureFile, stableFixtureJson } from '@tzurot/test-utils';

vi.mock('../../processors/VoiceMessageProcessor.js', () => ({
  VoiceMessageProcessor: { getVoiceTranscript: vi.fn(() => undefined) },
}));
vi.mock('../CrossChannelHistoryFetcher.js', () => ({
  buildKnownChannelEnvironments: vi.fn(() => ({})),
}));

import { DiscordChannelFetcher } from '../DiscordChannelFetcher.js';
import type { FetchableChannel } from '../channelFetcher/types.js';
import { buildRawAssemblyInputs, captureRawExtendedContext } from './RawEnvelopeBuilder.js';

const join = {
  id: '400000000000000001',
  content: '',
  type: MessageType.UserJoin,
  author: { id: '555', username: 'jason_h', globalName: 'Jason', bot: false },
  member: null,
  guild: { id: 'test-guild-654' },
  createdAt: new Date('2026-06-01T09:00:00Z'),
  createdTimestamp: Date.parse('2026-06-01T09:00:00Z'),
  attachments: new Collection(),
  reference: null,
  reactions: { cache: new Collection() },
  stickers: new Collection(),
  poll: null,
  embeds: [],
} as unknown as Message;

const channel = {
  id: 'test-channel-987',
  messages: { fetch: vi.fn().mockResolvedValue(new Collection([[join.id, join]])) },
} as unknown as FetchableChannel;

describe('member join raw envelope', () => {
  it('matches the committed fixture', async () => {
    const fetched = await new DiscordChannelFetcher().fetchRecentMessages(channel, {
      botUserId: 'bot123',
    });
    const trigger = {
      client: {},
      content: 'say hello to the newcomer',
      mentions: { users: new Map() },
    } as unknown as Message;

    const envelope = buildRawAssemblyInputs(trigger, captureRawExtendedContext(fetched), {
      rawAuthorDisplayName: 'Contract User',
    });

    await expect(stableFixtureJson(envelope)).toMatchFileSnapshot(
      contractFixtureFile('raw-assembly-inputs/member-join.json')
    );
  });
});
